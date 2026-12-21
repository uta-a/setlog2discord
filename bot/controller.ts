/**
 * DM 専用 Bot のライフサイクル制御（Discord DM 専用設計 §2・§3・§4・§5）。
 *
 * - 起動時：接続識別子の照合・中断送信のリカバリ・実 setlog アカウント照合・本人 DM 再検証・自動復帰
 * - 短期通信障害による起動検証失敗はバックオフ付きで自動再試行（/start・休止・停止時にキャンセル）
 * - triggerDmBlocked(code)：同期的に新規操作・receiver を即停止し、非同期で休止状態を永続化（デッドロックなし）
 * - DB 読み書きの致命的失敗（pauseBinding / activateBinding / 記録不全等）は onFatalDbError で全経路を安全停止
 * - 休止の DB 保存に失敗しても安全側フォールバックマーカーを書き、再起動で誤復帰させない
 */
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import type { ChannelType } from "discord.js";
import type { BotConfig } from "./config";
import {
  canUseDmCommand,
  classifyDmReaction,
  classifyIncomingDmMessage,
  dmDeliveryBlockedCode,
  type IncomingDmMessageInput,
} from "./guard";
import { createSerialQueue } from "./lock";
import { log, safeErrorSummary } from "./log";
import { DmSendAbortedError } from "./posting";
import type { ReactionAction } from "./reactions";
import type { Receiver } from "./receiver";
import { formatSendSummary, type OutgoingPart } from "./sender";
import type { BindingIdentity, DmBinding, StateStore } from "./state";

export type VerifyOwnerDmResult =
  | { ok: true; dmChannelId: string }
  | { ok: false; kind: "blocked"; code: 50007 | 50278 }
  | { ok: false; kind: "mismatch"; reason: string }
  | { ok: false; kind: "transient"; reason: string };

export type VerifySetlogAccountResult =
  | { ok: true; userId: string }
  | { ok: false; kind: "auth"; reason: string }
  | { ok: false; kind: "transient"; reason: string };

export type DmCommandContext = {
  userId: string;
  guildId: string | null;
  channelId: string | null;
  channelType: ChannelType | null;
  recipientId: string | null;
};

export type DmReactionInput = {
  guildId: string | null;
  channelId: string;
  channelType: ChannelType | null;
  recipientId: string | null;
  userId: string;
  isBot?: boolean;
  emojiId: string | null;
  emojiName: string | null;
  messageId: string;
};

export type DmControllerDeps = {
  config: BotConfig;
  botId: string;
  store: StateStore;
  verifyOwnerDm: (dmChannelId: string, ownerUserId: string) => Promise<VerifyOwnerDmResult>;
  /** setlog トークンの実アカウント ID を GET /user/profile で照合する（C-03）。 */
  verifySetlogAccount: () => Promise<VerifySetlogAccountResult>;
  /** 通常の Bot DM 投稿（Interaction 応答・フォローアップではなくチャンネルへの通常送信）。 */
  sendNormalDm: (dmChannelId: string, content: string, opts?: { isAllowed?: () => boolean }) => Promise<void>;
  /** 本人の DM 発言に対する失敗・結果通知の返信。 */
  replyToDmMessage: (
    dmChannelId: string,
    messageId: string,
    content: string,
    opts?: { isAllowed?: () => boolean },
  ) => Promise<void>;
  createReceiver: (params: {
    binding: DmBinding & { dmChannelId: string };
    isActive: () => boolean;
    onDmBlocked: (code: 50007 | 50278) => void;
    onFatalDbError: (context: string, error: unknown, opts?: { deferExit?: boolean }) => void;
    onRecovered: () => void;
    startedAt: number;
  }) => Receiver;
  /** DB の致命的障害時にプロセス全体を安全停止させるフック。 */
  onFatalDbError?: (context: string, error: unknown) => void;
  /** pauseBinding 失敗時の DB 外フェイルセーフマーカーパス（任意）。 */
  pauseMarkerPath?: string;
  /** 起動時の一時障害再試行間隔（ms）。既定 [5000, 10000, 20000, 60000]。 */
  startupRetryDelaysMs?: number[];
  now?: () => number;
};

export type CommandReply = {
  allowed: boolean;
  content: string;
};

export type DmController = {
  activeDmChannelId(): string | null;
  currentBinding(): DmBinding | null;
  isDbHalted(): boolean;
  startup(): Promise<void>;
  handleStartCommand(ctx: DmCommandContext): Promise<CommandReply>;
  handleReconnectCommand(ctx: DmCommandContext): Promise<CommandReply>;
  handleDmMessage(input: IncomingDmMessageInput & { messageId: string; parts: OutgoingPart[] }): Promise<void>;
  handleDmReaction(input: DmReactionInput, action: ReactionAction): Promise<void>;
  /** 同期的にゲートを閉じて receiver を即時停止し、非同期で休止永続化を行う（ハンドラ内から呼んでもデッドロックしない）。 */
  triggerDmBlocked(code: 50007 | 50278): void;
  pauseOnDmBlocked(code: 50007 | 50278): Promise<void>;
  shutdown(): Promise<void>;
};

export function buildWelcomeText(groupName: string, resumedFromPause: boolean): string {
  const head = resumedFromPause
    ? `「${groupName}」との送受信を再開しました`
    : `「${groupName}」との送受信を開始しました`;
  const lines = [
    head,
    "ここに送ったテキスト・画像・動画は確認なしでグループに届きます",
    "投稿への返信とリアクションもすぐに反映されます",
  ];
  if (resumedFromPause) {
    lines.push("※休止中に送られた DM は setlog に送信されていません");
  }
  return lines.join("\n");
}

export function createDmController(deps: DmControllerDeps): DmController {
  const now = deps.now ?? Date.now;
  const retryDelays = deps.startupRetryDelaysMs ?? [5_000, 10_000, 20_000, 60_000];
  const serial = createSerialQueue();
  const identity: BindingIdentity = {
    botId: deps.botId,
    ownerUserId: deps.config.ownerUserId,
    setlogAccountId: deps.config.setlog.userId,
    conversationId: deps.config.group.conversationId,
    chatConversationId: deps.config.group.chatConversationId,
  };

  let binding: DmBinding | null = null;
  let receiver: Receiver | null = null;
  /** 休止で切り離した旧 receiver の drain Promise（次回 /start・shutdown の前に待機する。H-03）。 */
  let drainingReceiver: Promise<void> | null = null;
  /** controller 側で進行中の結果返信・通知済み記録を追跡し、次回 /start のフラッシュ競合を防ぐ（High-02）。 */
  const inFlightReplies = new Set<Promise<void>>();
  let activeBindingId: string | null = null;
  let sessionGeneration = 0;
  let shutDown = false;
  let dbHalted = false;
  let pendingFatalExit: { context: string; error: unknown; timer: NodeJS.Timeout } | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let retryAttempt = 0;

  function cancelStartupRetry(): void {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retryAttempt = 0;
  }

  function writePauseMarker(code: 50007 | 50278): void {
    if (!deps.pauseMarkerPath) return;
    try {
      writeFileSync(deps.pauseMarkerPath, `discord_${code}\n`, { mode: 0o600 });
    } catch {
      // best effort
    }
  }

  function clearPauseMarker(): void {
    if (!deps.pauseMarkerPath) return;
    try {
      if (existsSync(deps.pauseMarkerPath)) unlinkSync(deps.pauseMarkerPath);
    } catch {
      // best effort
    }
  }

  function hasPauseMarker(): boolean {
    return Boolean(deps.pauseMarkerPath && existsSync(deps.pauseMarkerPath));
  }

  function flushFatalExit(): void {
    if (!pendingFatalExit) return;
    const { context, error, timer } = pendingFatalExit;
    pendingFatalExit = null;
    clearTimeout(timer);
    deps.onFatalDbError?.(context, error);
  }

  function tripFatalDb(context: string, error: unknown, opts?: { deferExit?: boolean }): void {
    if (dbHalted) return;
    dbHalted = true;
    activeBindingId = null;
    sessionGeneration++;
    cancelStartupRetry();
    receiver?.stopImmediate();
    log.error(`致命的な状態ストア障害（${context}）のため全操作を停止します: ${safeErrorSummary(error)}`);
    if (opts?.deferExit) {
      // 送信元への最終通知（db_failure.notice）完了を待ってから終了する（最大 3 秒フォールバック。H-02）
      const timer = setTimeout(() => flushFatalExit(), 3_000);
      pendingFatalExit = { context, error, timer };
      return;
    }
    deps.onFatalDbError?.(context, error);
  }

  async function drainDetachedReceiver(): Promise<void> {
    const p = drainingReceiver;
    drainingReceiver = null;
    if (p) await p;
    if (inFlightReplies.size > 0) {
      await Promise.allSettled([...inFlightReplies]);
    }
  }

  async function stopReceiverDrain(): Promise<void> {
    activeBindingId = null;
    sessionGeneration++;
    await drainDetachedReceiver();
    const current = receiver;
    receiver = null;
    if (current) {
      await current.stop().catch((e) => log.error(`受信の停止に失敗: ${safeErrorSummary(e)}`));
    }
  }

  /**
   * 休止への遷移。
   * 同期ゲートと receiver.stopImmediate() で即遮断し、旧 receiver の drain Promise を保持する（H-03）。
   * pauseInternal 自身は drain を await しないため C-01 の循環待ちは起きない。
   */
  async function pauseInternal(code: 50007 | 50278): Promise<void> {
    activeBindingId = null;
    sessionGeneration++;
    cancelStartupRetry();
    const current = receiver;
    receiver = null;
    if (current) {
      current.stopImmediate();
      const prevDrain = drainingReceiver;
      drainingReceiver = Promise.allSettled([
        prevDrain ?? Promise.resolve(),
        current.stop().catch((e) => log.error(`休止時の旧受信 drain に失敗: ${safeErrorSummary(e)}`)),
      ]).then(() => undefined);
    }

    const reason = `discord_${code}`;
    try {
      binding = deps.store.pauseBinding(reason, now());
    } catch (e) {
      writePauseMarker(code);
      tripFatalDb("pauseBinding", e);
      return;
    }
    log.warn(`DM 送信不可（code=${code}）のため休止状態へ遷移しました。/start で再開するまで送受信を停止します`);
  }

  async function verifyAccountMatch(): Promise<
    { ok: true } | { ok: false; kind: "mismatch" | "auth" | "transient"; reason: string }
  > {
    const acct = await deps.verifySetlogAccount();
    if (!acct.ok) {
      return { ok: false, kind: acct.kind, reason: acct.reason };
    }
    if (acct.userId !== identity.setlogAccountId) {
      return {
        ok: false,
        kind: "mismatch",
        reason: "SETLOG_TOKEN の認証アカウントが SETLOG_USER_ID と一致しません",
      };
    }
    return { ok: true };
  }

  async function flushPendingSendNotifications(
    b: DmBinding & { dmChannelId: string },
    gen: number,
  ): Promise<boolean> {
    let pending;
    try {
      pending = deps.store.pendingSendNotifications({
        bindingId: b.bindingId,
        ownerUserId: b.ownerUserId,
        dmChannelId: b.dmChannelId,
      });
    } catch (e) {
      tripFatalDb("pendingSendNotifications", e);
      return false;
    }

    for (const exec of pending) {
      const canDeliver = () => !shutDown && !dbHalted && sessionGeneration === gen && activeBindingId === b.bindingId;
      if (!canDeliver()) return false;
      const summary = formatSendSummary(exec.parts);
      const text = `前回の未通知の送信結果：${summary}（重複防止のため自動再送していません）`;
      try {
        // 元の Discord メッセージへの返信として届け、失敗すれば通常 DM にフォールバックする（M-05）
        await deps.replyToDmMessage(b.dmChannelId, exec.discordMessageId, text, { isAllowed: canDeliver });
      } catch (e) {
        if (e instanceof DmSendAbortedError || !canDeliver()) return false;
        const blocked = dmDeliveryBlockedCode(e);
        if (blocked !== null) {
          await pauseInternal(blocked);
          return false;
        }
        try {
          await deps.sendNormalDm(b.dmChannelId, text, { isAllowed: canDeliver });
        } catch (e2) {
          if (e2 instanceof DmSendAbortedError || !canDeliver()) return false;
          const blocked2 = dmDeliveryBlockedCode(e2);
          if (blocked2 !== null) {
            await pauseInternal(blocked2);
            return false;
          }
          log.warn(`未通知送信結果の配信に失敗: ${safeErrorSummary(e2)}`);
          return false;
        }
      }
      try {
        deps.store.markExecutionNotified(exec.discordMessageId, now());
      } catch (e) {
        tripFatalDb("markExecutionNotified", e);
        return false;
      }
    }
    return true;
  }

  function startReceiverFor(b: DmBinding & { dmChannelId: string }, startedAt: number): number {
    const gen = ++sessionGeneration;
    activeBindingId = b.bindingId;
    receiver = deps.createReceiver({
      binding: b,
      isActive: () =>
        !shutDown &&
        !dbHalted &&
        sessionGeneration === gen &&
        activeBindingId === b.bindingId &&
        binding?.status === "active",
      onDmBlocked: (code) => {
        if (sessionGeneration !== gen) return;
        controller.triggerDmBlocked(code);
      },
      onFatalDbError: (ctx, err, o) => tripFatalDb(ctx, err, o),
      onRecovered: () => {
        if (sessionGeneration !== gen || activeBindingId !== b.bindingId) return;
        void serial.run(async () => {
          if (sessionGeneration !== gen || activeBindingId !== b.bindingId || !binding?.dmChannelId) return;
          await flushPendingSendNotifications(binding as DmBinding & { dmChannelId: string }, gen);
        });
      },
      startedAt,
    });
    return gen;
  }

  async function tryAutoResume(): Promise<void> {
    if (shutDown || dbHalted || !binding || binding.status !== "active") return;
    if (!binding.dmChannelId) {
      binding = deps.store.invalidateBinding(identity, now());
      log.warn("保存済み DM チャンネル ID が欠落しているため unbound に戻しました");
      return;
    }

    // 1. 実 setlog アカウントの一致確認（C-03）
    const acct = await verifyAccountMatch();
    if (!acct.ok) {
      if (acct.kind === "mismatch") {
        binding = deps.store.invalidateBinding(identity, now());
        log.error(`起動時 setlog アカウント不一致のため接続を無効化しました: ${acct.reason}`);
        return;
      }
      if (acct.kind === "auth") {
        log.error("setlog トークンが失効しているため自動復帰を見送ります。再ログイン後に再起動してください");
        return;
      }
      scheduleStartupRetry(`setlog アカウント確認の一時失敗 (${acct.reason})`);
      return;
    }

    // 2. 本人 DM の再検証
    const verified = await deps.verifyOwnerDm(binding.dmChannelId, identity.ownerUserId);
    if (!verified.ok) {
      if (verified.kind === "blocked") {
        await pauseInternal(verified.code);
        return;
      }
      if (verified.kind === "mismatch") {
        binding = deps.store.invalidateBinding(identity, now());
        log.warn(`本人 DM の再検証に失敗（不一致: ${verified.reason}）。unbound に戻しました`);
        return;
      }
      scheduleStartupRetry(`本人 DM 再検証の一時失敗 (${verified.reason})`);
      return;
    }

    cancelStartupRetry();
    const activeBinding = { ...binding, dmChannelId: verified.dmChannelId };
    binding = activeBinding;
    const gen = startReceiverFor(activeBinding, activeBinding.activatedAt ?? now());
    log.info(`前回接続を自動復帰しました（グループ: ${deps.config.group.name}）`);
    await flushPendingSendNotifications(activeBinding, gen);
  }

  function scheduleStartupRetry(reason: string): void {
    if (shutDown || dbHalted || retryTimer) return;
    const delay = retryDelays[Math.min(retryAttempt, retryDelays.length - 1)];
    retryAttempt++;
    log.warn(`${reason}。${Math.round(delay / 1000)} 秒後に接続検証を再試行します`);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void serial.run(() => tryAutoResume());
    }, delay);
  }

  const controller: DmController = {
    activeDmChannelId() {
      if (shutDown || dbHalted || !binding || binding.status !== "active" || !binding.dmChannelId) return null;
      if (activeBindingId !== binding.bindingId) return null;
      return binding.dmChannelId;
    },

    currentBinding: () => binding,
    isDbHalted: () => dbHalted,

    async startup() {
      await serial.run(async () => {
        if (shutDown || dbHalted) return;
        const recovered = deps.store.recoverInterruptedSends(now());
        if (recovered > 0) log.warn(`中断された送信実行を ${recovered} 件リカバリしました`);

        const { binding: reconciled, changed } = deps.store.reconcileBinding(identity, now());
        binding = reconciled;

        // 前回 pauseBinding の DB 保存失敗時に書いた安全マーカーが残っていれば休止へ強制遷移（H-01）
        if (hasPauseMarker()) {
          binding = deps.store.pauseBinding("discord_pause_marker", now());
          clearPauseMarker();
          log.warn("前回休止記録不全の安全マーカーを検出したため、休止状態（paused）で待機します");
          return;
        }

        if (changed) {
          log.info("設定または接続識別子の変更を検知したため、未開始（unbound）で待機します。本人の DM で /start を実行してください");
          return;
        }
        if (reconciled.status === "unbound") {
          log.info("未開始（unbound）で待機します。本人の DM で /start を実行してください");
          return;
        }
        if (reconciled.status === "paused") {
          log.warn(`休止状態（paused: ${reconciled.pauseReason ?? "unknown"}）を維持します。本人の DM で /start を実行するまで再開しません`);
          return;
        }

        await tryAutoResume();
      });
    },

    async handleStartCommand(ctx) {
      if (!canUseDmCommand(ctx, identity.ownerUserId)) {
        return { allowed: false, content: "このコマンドは本人の 1 対 1 DM でのみ使用できます。" };
      }
      return serial.run(async () => {
        if (shutDown || dbHalted) return { allowed: true, content: "Bot は停止中または障害停止中です。" };
        cancelStartupRetry();
        const dmChannelId = ctx.channelId!;

        // 既に同じ DM で有効かつ非停止の受信が稼働中なら二重起動しない（halted 時は再検証・再開を許す。DS-High-8）
        if (
          binding?.status === "active" &&
          binding.dmChannelId === dmChannelId &&
          receiver &&
          !receiver.isHalted() &&
          activeBindingId === binding.bindingId
        ) {
          return {
            allowed: true,
            content: `「${deps.config.group.name}」との送受信はすでに開始しています。`,
          };
        }

        // 1. 実 setlog アカウントの照合（C-03）
        const acct = await verifyAccountMatch();
        if (!acct.ok) {
          if (acct.kind === "mismatch") {
            try {
              binding = deps.store.invalidateBinding(identity, now());
            } catch (e) {
              tripFatalDb("invalidateBinding", e);
            }
            return {
              allowed: true,
              content: "setlog の認証アカウントが設定（SETLOG_USER_ID）と一致しないため開始できません。",
            };
          }
          if (acct.kind === "auth") {
            return {
              allowed: true,
              content: "setlog のトークンが失効しているため開始できません。再ログイン後に再起動してください。",
            };
          }
          return {
            allowed: true,
            content: "setlog アカウントを確認できませんでした。しばらくしてから再度 `/start` を実行してください。",
          };
        }

        // 2. 本人 DM の検証
        const verified = await deps.verifyOwnerDm(dmChannelId, identity.ownerUserId);
        if (!verified.ok) {
          if (verified.kind === "blocked") {
            await pauseInternal(verified.code);
            return { allowed: true, content: `DM を送信できないため休止しました（code=${verified.code}）。` };
          }
          return { allowed: true, content: "本人との 1 対 1 DM を確認できませんでした。" };
        }

        // 実際に有効化後の休止から復帰する場合だけ「再開＋休止中未送信案内」にする（DS-Low-3）
        const resumedFromPause = binding?.pauseNoticePending === true;
        const welcome = buildWelcomeText(deps.config.group.name, resumedFromPause);

        // 3. 通常の Bot DM 投稿が届いたことを確認してから有効化を記録する（§3）
        const canSendWelcome = () => !shutDown && !dbHalted;
        try {
          await deps.sendNormalDm(dmChannelId, welcome, { isAllowed: canSendWelcome });
        } catch (e) {
          if (e instanceof DmSendAbortedError || !canSendWelcome()) {
            return { allowed: true, content: "Bot の停止または障害のため開始を中止しました。" };
          }
          const blocked = dmDeliveryBlockedCode(e);
          if (blocked !== null) {
            await pauseInternal(blocked);
            return {
              allowed: true,
              content: `通常の DM 投稿に失敗したため開始できませんでした（code=${blocked}）。設定を確認して再度 /start を実行してください。`,
            };
          }
          log.warn(`/start 時の通常 DM 投稿に失敗: ${safeErrorSummary(e)}`);
          return { allowed: true, content: "通常の DM 投稿に失敗しました。しばらくしてから再度 /start を実行してください。" };
        }

        await stopReceiverDrain();

        let activated: DmBinding & { dmChannelId: string };
        const activatedAt = now();
        try {
          activated = deps.store.activateBinding(identity, dmChannelId, activatedAt) as DmBinding & { dmChannelId: string };
          clearPauseMarker();
        } catch (e) {
          tripFatalDb("activateBinding", e);
          return {
            allowed: true,
            content: "状態ストアへの有効化記録に失敗したため安全停止しました。ログを確認して再起動してください。",
          };
        }

        binding = activated;
        const gen = startReceiverFor(activated, activatedAt);
        log.info(`/start により送受信を有効化しました（グループ: ${deps.config.group.name}）`);

        await flushPendingSendNotifications(activated, gen);

        // 未通知配信中に 50007/50278 や DB 障害が起きた場合は成功扱いしない（M-04）
        if (dbHalted) {
          return {
            allowed: true,
            content: "状態ストア障害により停止しました。ログを確認して再起動してください。",
          };
        }
        if (binding?.status !== "active" || activeBindingId !== activated.bindingId) {
          return {
            allowed: true,
            content: "開始直後の DM 配信に失敗したため休止状態へ遷移しました。設定を確認して再度 `/start` を実行してください。",
          };
        }

        return {
          allowed: true,
          content: resumedFromPause ? "送受信を再開しました。" : "送受信を開始しました。",
        };
      });
    },

    async handleReconnectCommand(ctx) {
      if (!canUseDmCommand(ctx, identity.ownerUserId)) {
        return { allowed: false, content: "このコマンドは本人の 1 対 1 DM でのみ使用できます。" };
      }
      return serial.run(async () => {
        if (shutDown || dbHalted) {
          return { allowed: true, content: "Bot は停止中または障害停止中です。" };
        }
        if (!binding || binding.status === "unbound") {
          return { allowed: true, content: "未開始のため再接続できません。`/start` で開始してください。" };
        }
        if (binding.status === "paused") {
          return {
            allowed: true,
            content: "DM 送信不可により休止中です。`/reconnect` では休止を解除できません。`/start` で再開してください。",
          };
        }
        if (binding.dmChannelId !== ctx.channelId) {
          return { allowed: true, content: "現在の接続先 DM と一致しないため再接続できません。`/start` で開始してください。" };
        }
        if (!receiver || activeBindingId !== binding.bindingId) {
          return { allowed: true, content: "現在受信が稼働していません。`/start` で再確認してください。" };
        }
        const r = receiver.reconnect();
        const text = {
          reconnecting: "setlog への再接続を開始しました。接続完了後に取りこぼしがあれば補完します。",
          "not-connected": "setlog に未接続です（自動で再試行しています）。",
          halted: "受信が停止しています（トークン失効やアカウント状態を確認してください）。",
        }[r];
        log.info(`/reconnect: ${r}`);
        return { allowed: true, content: text };
      });
    },

    async handleDmMessage(input) {
      if (shutDown || dbHalted) return;
      const current = binding;
      const decision = classifyIncomingDmMessage(input, identity.ownerUserId, current);
      if (decision.action === "ignore" || decision.action === "ignore_paused") {
        return;
      }

      const safeReply = async (content: string, isAllowed: () => boolean, expectedGen?: number): Promise<boolean> => {
        if (!isAllowed()) return false;
        try {
          await deps.replyToDmMessage(input.channelId, input.messageId, content, { isAllowed });
          return true;
        } catch (e) {
          if (e instanceof DmSendAbortedError) return false;
          const blocked = dmDeliveryBlockedCode(e);
          if (blocked !== null) {
            if (expectedGen === undefined || sessionGeneration === expectedGen) {
              controller.triggerDmBlocked(blocked);
            }
            return false;
          }
          log.warn(`DM 返信に失敗: ${safeErrorSummary(e)}`);
          return false;
        }
      };

      const canReplyUnbound = () => !shutDown && !dbHalted && binding?.status !== "paused";

      if (decision.action === "reject_unbound") {
        await safeReply("未送信：`/start` で開始してください", canReplyUnbound);
        return;
      }

      if (decision.action === "reject_invalid") {
        await safeReply(`未送信：${decision.reason}`, canReplyUnbound);
        return;
      }

      const gen = sessionGeneration;
      const activeReceiver = receiver;
      if (!activeReceiver || !current || activeBindingId !== current.bindingId || activeReceiver.bindingId !== current.bindingId) {
        await safeReply("未送信：現在送受信が有効ではありません。`/start` で開始してください", canReplyUnbound);
        return;
      }

      const res = await activeReceiver.send(input.parts, input.messageId, decision.replyToDiscordId);
      if (res.kind === "completed" || res.kind === "duplicate") {
        return;
      }

      // 致命的 DB 障害時は本人へ最終通知を届けてから遅延終了を確定させる（H-02）
      if (res.kind === "db_failure") {
        const canSendFatalNotice = () => !shutDown && binding?.status !== "paused";
        await safeReply(res.notice, canSendFatalNotice);
        flushFatalExit();
        return;
      }

      // 送信結果の返信と通知済み記録を inFlightReplies で追跡し、次回 /start のフラッシュ競合を防ぐ（High-02）
      const canDeliverResult = () =>
        !shutDown &&
        !dbHalted &&
        sessionGeneration === gen &&
        activeBindingId === current.bindingId &&
        binding?.status === "active";

      const notifyTask = (async () => {
        if (!canDeliverResult()) return;
        const delivered = await safeReply(res.notice, canDeliverResult, gen);
        if (delivered && res.kind === "incomplete") {
          try {
            deps.store.markExecutionNotified(input.messageId, now());
          } catch (e) {
            tripFatalDb("markExecutionNotified", e);
          }
        }
      })();
      inFlightReplies.add(notifyTask);
      try {
        await notifyTask;
      } finally {
        inFlightReplies.delete(notifyTask);
      }
    },

    async handleDmReaction(input, action) {
      if (shutDown || dbHalted) return;
      const current = binding;
      const emoji = classifyDmReaction(input, identity.ownerUserId, current);
      if (!emoji) return;
      const activeReceiver = receiver;
      if (!activeReceiver || !current || activeBindingId !== current.bindingId || activeReceiver.bindingId !== current.bindingId) {
        return;
      }
      await activeReceiver.react(input.messageId, emoji, action);
    },

    triggerDmBlocked(code) {
      // 同期的に即遮断＆ receiver 停止（デッドロックなし。C-01）
      activeBindingId = null;
      sessionGeneration++;
      cancelStartupRetry();
      receiver?.stopImmediate();
      void serial.run(async () => {
        if (binding?.status === "paused" && receiver === null) return;
        await pauseInternal(code);
      });
    },

    async pauseOnDmBlocked(code) {
      activeBindingId = null;
      sessionGeneration++;
      cancelStartupRetry();
      receiver?.stopImmediate();
      await serial.run(async () => {
        if (binding?.status === "paused" && receiver === null) return;
        await pauseInternal(code);
      });
    },

    async shutdown() {
      shutDown = true;
      cancelStartupRetry();
      activeBindingId = null;
      sessionGeneration++;
      receiver?.stopImmediate();
      await serial.run(async () => {
        await stopReceiverDrain();
      });
    },
  };

  return controller;
}
