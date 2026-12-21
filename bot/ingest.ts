/**
 * setlog から届いたメッセージの取り込みと移行・補完（Discord DM 専用設計 §3・§5）。
 *
 * - 移行対象判定（prepareConversationMigration）は WS 購読・watchStart 記録の前に 1 回だけ確定する
 * - 旧版 DB の未帰属履歴は legacyOwnerAccountId === myUserId の明示証明があるときのみ継承する（H-04）
 * - 補完開始時にクリップ側・テキスト側それぞれの固定取得下限を個別に SQLite へ永続化する（H-05）
 * - StateStore の全読み書き例外を onFatalDbError へ接続して安全側へ停止する（H-06）
 * - ページ境界整合性（beforeTimestamp 超過・同一時刻満杯・無進捗）を検証し、途中ページ失敗（401 含む）でも取得済み新着を保持する（M-02・M-03）
 */
import { SetlogAuthError } from "../lib/setlog/client";
import { messageKind, parseFrame, parseMessageHead, type MessageHead, type ReactionEvent } from "../lib/setlog/realtime";
import type { GroupConfig } from "./config";
import { log, safeErrorSummary } from "./log";
import type { MessageKind, ProcessResult, StateStore } from "./state";
import type { Notifier } from "./status";

export type IncomingKind = MessageKind | "photo" | "audio";
export type IncomingMessage = { kind: IncomingKind; group: GroupConfig; message: MessageHead };

export type HandlerResult = { result: ProcessResult; discordMessageId?: string } | undefined;
export type MessageHandler = (m: IncomingMessage) => Promise<HandlerResult>;

export type IngestOptions = {
  store: StateStore;
  myUserId: string;
  ignoredSenderIds?: readonly string[];
  groups: GroupConfig[];
  handler: MessageHandler;
  /** setlog の newReaction / reactionRemoved を受け取ったときのハンドラ（任意）。 */
  onReaction?: (r: ReactionEvent) => Promise<void>;
  notify: Notifier;
  fetchMessages: (conversationId: string, opts: { limit: number; beforeTimestamp: number }) => Promise<unknown[]>;
  startedAt: number;
  dmChannelId?: string;
  bindingId?: string;
  isActive?: () => boolean;
  onFatalDbError?: (error: unknown) => void;
  migrationSince?: number;
  /** 旧版 DB の所有アカウントを明示証明する ID（一致時のみ未帰属旧履歴を継承する。H-04）。 */
  legacyOwnerAccountId?: string;
  maxBackfillPages?: number;
  now?: () => number;
};

export type Ingest = {
  onFrame(text: string): void;
  backfill(): Promise<void>;
  idle(): Promise<void>;
};

export const BACKFILL_LIMIT = 40;
const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PAGES = 50;

export const short = (id: string) => id.slice(0, 8);

export function createIngest(opts: IngestOptions): Ingest {
  const now = opts.now ?? Date.now;
  const isActive = opts.isActive ?? (() => true);
  const maxPages = opts.maxBackfillPages ?? DEFAULT_MAX_PAGES;
  const byConversation = new Map<string, GroupConfig>();
  for (const g of opts.groups) {
    byConversation.set(g.conversationId, g);
    byConversation.set(g.chatConversationId, g);
  }

  const ignored = new Set(opts.ignoredSenderIds ?? []);
  const queues = new Map<string, Promise<void>>();
  const notifiedSchema = new Set<string>();
  const notifiedIncomplete = new Set<string>();
  let migrationPrepared = false;
  let activeBackfill: Promise<void> | null = null;
  let backfillQueued = false;

  function dbOp<T>(label: string, fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      log.error(`${label} の DB 操作に失敗: ${safeErrorSummary(e)}`);
      opts.onFatalDbError?.(e);
      throw e;
    }
  }

  function ensureMigrationPrepared(): void {
    if (migrationPrepared || !isActive()) return;
    const at = now();
    dbOp("移行状態の初期化", () => {
      for (const conv of byConversation.keys()) {
        opts.store.prepareConversationMigration(
          conv,
          opts.myUserId,
          { migrationSince: opts.migrationSince, legacyOwnerAccountId: opts.legacyOwnerAccountId },
          at,
        );
      }
    });
    migrationPrepared = true;
  }

  function schemaProblem(where: string, detail: string): void {
    log.warn(`setlog の形が想定と違う（${where}）: ${detail}`);
    if (notifiedSchema.has(where)) return;
    notifiedSchema.add(where);
    void opts.notify(`Possible API change (${where}): ${detail}`, { dedupeKey: `schema:${where}` });
  }

  function warnIncomplete(conv: string, reason: string): void {
    log.warn(`REST 補完が未完了（conv=${short(conv)}）: ${reason}`);
    if (notifiedIncomplete.has(conv)) return;
    notifiedIncomplete.add(conv);
    void opts.notify(`setlog の補完が完了しませんでした（${reason}）。一部の新着を取りこぼしている可能性があります。`, {
      dedupeKey: `backfill-incomplete:${conv}`,
    });
  }

  async function handleOne(m: IncomingMessage): Promise<boolean> {
    if (!isActive()) return false;
    const id = m.message.messageId;
    let alreadyProcessed: boolean;
    try {
      alreadyProcessed = dbOp("処理済み判定", () => opts.store.isProcessed(id, opts.myUserId));
    } catch {
      return false;
    }
    if (alreadyProcessed) return true;

    let r: HandlerResult;
    try {
      r = await opts.handler(m);
    } catch (e) {
      log.error(`処理に失敗（${m.kind} msg=${short(id)}）: ${safeErrorSummary(e)}`);
      return false;
    }
    if (!r) return false;

    try {
      dbOp("処理結果記録", () =>
        opts.store.recordProcessed({
          messageId: id,
          conversationId: m.message.conversationId,
          kind: m.kind === "text" ? "text" : "clip",
          timestamp: m.message.timestamp,
          result: r.result,
          discordMessageId: r.discordMessageId,
          dmChannelId: opts.dmChannelId,
          bindingId: opts.bindingId,
          setlogAccountId: opts.myUserId,
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  function enqueue(message: MessageHead, source: "ws" | "rest"): Promise<boolean> {
    if (!isActive()) return Promise.resolve(false);
    const group = byConversation.get(message.conversationId);
    if (!group) return Promise.resolve(true);
    if (message.senderId === opts.myUserId || ignored.has(message.senderId)) return Promise.resolve(true);
    const kind = messageKind(message);
    if (kind === "other") {
      log.info(`未対応の種類を無視（${source} msg=${short(message.messageId)}）`);
      return Promise.resolve(true);
    }
    const conv = message.conversationId;
    const prev = queues.get(conv) ?? Promise.resolve();
    const run = prev.then(() => handleOne({ kind, group, message }));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    queues.set(conv, tail);
    void tail.finally(() => {
      if (queues.get(conv) === tail) queues.delete(conv);
    });
    return run;
  }

  function enqueueReaction(reaction: ReactionEvent): void {
    if (!isActive() || !opts.onReaction) return;
    if (reaction.conversationId && !byConversation.has(reaction.conversationId)) return;
    const queueKey = reaction.conversationId ?? "__reaction__";
    const handler = opts.onReaction;
    const prev = queues.get(queueKey) ?? Promise.resolve();
    const tail = prev.then(async () => {
      if (!isActive()) return;
      try {
        await handler(reaction);
      } catch (e) {
        log.error(`リアクション処理に失敗（msg=${short(reaction.messageId)}）: ${safeErrorSummary(e)}`);
      }
    });
    queues.set(queueKey, tail);
    void tail.finally(() => {
      if (queues.get(queueKey) === tail) queues.delete(queueKey);
    });
  }

  function computeBounds(conv: string): { clipBound: number; textBound: number; targetLowerBound: number } {
    return dbOp("補完下限の算出", () => {
      const st = opts.store.getBackfillState(conv, opts.myUserId);
      const cursor = opts.store.getCursor(conv, opts.myUserId);
      let watchStart = opts.store.watchStart(conv, opts.myUserId);
      if (watchStart === null) {
        const firsts = [
          opts.store.firstProcessedTimestamp(conv, "clip", opts.myUserId),
          opts.store.firstProcessedTimestamp(conv, "text", opts.myUserId),
        ];
        watchStart = Math.min(opts.startedAt, ...firsts.filter((t): t is number => t !== null));
        opts.store.ensureWatchStart(conv, watchStart, opts.myUserId);
      }

      const baseClipBound = Math.max(cursor === null ? opts.startedAt : cursor - LOOKBACK_MS, watchStart);
      const firstText = opts.store.firstProcessedTimestamp(conv, "text", opts.myUserId);
      const baseTextBound = Math.max(baseClipBound, firstText ?? opts.startedAt);

      // 種別ごとに独立した未完了下限＋移行開始点を適用する（H-05）
      const clipCandidates = [baseClipBound];
      const textCandidates = [baseTextBound];
      if (st?.migrationStatus === "pending" && st.migrationSince !== null) {
        clipCandidates.push(st.migrationSince);
        textCandidates.push(st.migrationSince);
      }
      if (st?.incompleteClipSince !== null && st?.incompleteClipSince !== undefined) {
        clipCandidates.push(st.incompleteClipSince);
      }
      if (st?.incompleteTextSince !== null && st?.incompleteTextSince !== undefined) {
        textCandidates.push(st.incompleteTextSince);
      }

      const clipBound = Math.min(...clipCandidates);
      const textBound = Math.min(...textCandidates);
      return { clipBound, textBound, targetLowerBound: Math.min(clipBound, textBound) };
    });
  }

  async function backfillConversation(conv: string): Promise<void> {
    if (!isActive()) return;
    let clipBound: number;
    let textBound: number;
    let targetLowerBound: number;
    try {
      ensureMigrationPrepared();
      ({ clipBound, textBound, targetLowerBound } = computeBounds(conv));
      dbOp("補完開始状態の記録", () =>
        opts.store.setBackfillIncomplete(conv, opts.myUserId, { clipSince: clipBound, textSince: textBound }, now()),
      );
    } catch {
      return;
    }

    const seenIds = new Set<string>();
    const collected: MessageHead[] = [];
    let beforeTimestamp = now();
    let prevMinTs: number | null = null;
    let reachedLowerBound = false;
    let incompleteReason: string | null = null;
    let hadSchemaIssue = false;
    let fatalAuthError: SetlogAuthError | null = null;

    for (let page = 0; page < maxPages; page++) {
      if (!isActive()) return;

      let raw: unknown[];
      try {
        raw = await opts.fetchMessages(conv, { limit: BACKFILL_LIMIT, beforeTimestamp });
      } catch (e) {
        if (e instanceof SetlogAuthError) {
          fatalAuthError = e;
          break;
        }
        incompleteReason = `メッセージ取得に失敗しました (${safeErrorSummary(e)})`;
        break;
      }

      if (raw.length === 0) {
        // 2 ページ目以降で包含境界（beforeTimestamp = prevMinTs）なのに空配列が返るのは境界不整合（M-02）
        if (page > 0 && prevMinTs !== null) {
          incompleteReason = "ページ境界の再取得が空になり、取得範囲の連続性を確認できませんでした";
          break;
        }
        reachedLowerBound = true;
        break;
      }

      let validCount = 0;
      let newCount = 0;
      let minTs = Number.POSITIVE_INFINITY;
      let maxTs = Number.NEGATIVE_INFINITY;
      let violatedUpperBound = false;

      for (const item of raw) {
        const p = parseMessageHead(item);
        if (!p.success) {
          hadSchemaIssue = true;
          schemaProblem("REST messages", p.error.issues.map((i) => i.path.join(".") || "(root)").join(", "));
          continue;
        }
        const m = p.data;
        if (m.conversationId !== conv) {
          hadSchemaIssue = true;
          schemaProblem("REST messages", "unexpected conversationId");
          continue;
        }
        validCount++;
        if (m.timestamp < minTs) minTs = m.timestamp;
        if (m.timestamp > maxTs) maxTs = m.timestamp;
        if (page > 0 && m.timestamp > beforeTimestamp) violatedUpperBound = true;

        if (seenIds.has(m.messageId)) continue;
        seenIds.add(m.messageId);
        newCount++;

        const bound = messageKind(m) === "text" ? textBound : clipBound;
        if (m.timestamp >= bound) collected.push(m);
      }

      if (validCount === 0) {
        incompleteReason = "メッセージ形式の検証失敗によりページ境界を確定できません";
        break;
      }
      if (violatedUpperBound) {
        incompleteReason = "要求した上限時刻より新しい投稿が返され、ページ境界を確認できませんでした";
        break;
      }

      if (minTs < targetLowerBound) {
        reachedLowerBound = true;
        break;
      }

      if (raw.length < BACKFILL_LIMIT) {
        reachedLowerBound = true;
        break;
      }

      if (minTs === maxTs) {
        incompleteReason = "同一時刻の投稿がページ上限に達したため境界を確定できません";
        break;
      }
      if (page > 0 && newCount === 0) {
        incompleteReason = "追加取得で新しい投稿が得られず進捗がありません";
        break;
      }
      if (prevMinTs !== null && minTs >= prevMinTs) {
        incompleteReason = "取得ページが過去方向へ進みませんでした";
        break;
      }
      if (minTs >= beforeTimestamp) {
        incompleteReason = "ページ境界が過去方向へ進みませんでした";
        break;
      }

      prevMinTs = minTs;
      beforeTimestamp = minTs;
    }

    // 途中ページで SetlogAuthError を含むエラーが起きても、取得済みの新着は取り込みキューへ流す（M-03）
    collected.sort((a, b) => a.timestamp - b.timestamp || a.messageId.localeCompare(b.messageId));
    const results = await Promise.all(collected.map((m) => enqueue(m, "rest")));
    const allSettled = results.every(Boolean);

    if (fatalAuthError) {
      throw fatalAuthError;
    }

    if (!reachedLowerBound && incompleteReason === null) {
      incompleteReason = `最大ページ数（${maxPages} ページ）に達しても下限に届きませんでした`;
    }
    if (hadSchemaIssue && incompleteReason === null) {
      incompleteReason = "一部のメッセージ形式が想定と一致しなかったため完全性を保証できません";
    }

    if (incompleteReason !== null) {
      warnIncomplete(conv, incompleteReason);
    }

    if (reachedLowerBound && !hadSchemaIssue && incompleteReason === null && allSettled && isActive()) {
      try {
        dbOp("補完完了記録", () =>
          opts.store.completeBackfill(conv, opts.myUserId, { clipSince: clipBound, textSince: textBound }, now()),
        );
        notifiedIncomplete.delete(conv);
      } catch {
        // onFatalDbError already notified
      }
    }
  }

  async function runBackfillOnce(): Promise<void> {
    if (!isActive()) return;
    try {
      ensureMigrationPrepared();
    } catch {
      return;
    }
    const conversations = [...byConversation.keys()];
    for (const conv of conversations) {
      if (!isActive()) return;
      await backfillConversation(conv);
    }
  }

  return {
    onFrame(text) {
      if (!isActive()) return;
      try {
        ensureMigrationPrepared();
      } catch {
        return;
      }
      const f = parseFrame(text);
      if (f.kind === "invalid") {
        schemaProblem(`WebSocket ${f.action ?? "(unknown action)"}`, f.detail);
        return;
      }
      if (f.kind === "reaction") {
        enqueueReaction(f.reaction);
        return;
      }
      if (f.kind === "other") {
        log.info(`setlog WebSocket：${f.action} は無視`);
        return;
      }
      void enqueue(f.message, "ws");
    },

    async backfill() {
      if (!isActive()) return;
      if (activeBackfill) {
        backfillQueued = true;
        return activeBackfill;
      }
      const loop = (async () => {
        do {
          backfillQueued = false;
          await runBackfillOnce();
        } while (backfillQueued && isActive());
      })();
      activeBackfill = loop;
      try {
        await loop;
      } finally {
        if (activeBackfill === loop) activeBackfill = null;
      }
    },

    async idle() {
      if (activeBackfill) {
        await activeBackfill.catch(() => {});
      }
      while (queues.size > 0) await Promise.all([...queues.values()]);
    },
  };
}
