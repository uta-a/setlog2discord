/**
 * setlog からの受信と DM からの送信・リアクション同期を 1 本のセッションとして組み立てる（Discord DM 専用設計 §3・§4・§5）。
 */
import { SetlogAuthError, SetlogClient, SetlogSchemaError } from "../lib/setlog/client";
import { fetchMedia, type Keyring } from "../lib/setlog/media";
import { createMp3Converter } from "./audio";
import { createBackfillGate } from "./backfill-gate";
import { createClipHandler } from "./clips";
import type { BotConfig } from "./config";
import { createJpegConverter } from "./image";
import { createIngest } from "./ingest";
import { log, safeErrorSummary } from "./log";
import { createMemberDirectory } from "./members";
import type { PostEmbed } from "./posting";
import { createIncomingReactionHandler, createReactionSync, type ReactionSync, type UpdateDmReactions } from "./reactions";
import { createSender, executeSend, type ExecuteSendResult, type OutgoingPart } from "./sender";
import { startSetlogSocket, type FatalReason, type SetlogSocket } from "./setlog-socket";
import type { BindingScope, DiscordMessageLookup, StateStore } from "./state";
import type { Notifier } from "./status";
import { createTextHandler } from "./texts";

export type Receiver = {
  readonly bindingId: string;
  readonly dmChannelId: string;
  stopImmediate(): void;
  stop(): Promise<void>;
  isHalted(): boolean;
  reconnect(): "reconnecting" | "not-connected" | "halted";
  send(parts: OutgoingPart[], discordMessageId: string, replyToDiscordId?: string): Promise<ExecuteSendResult>;
  react: ReactionSync;
};

const FATAL_TEXT: Record<FatalReason, string> = {
  auth: "setlog のトークンが失効しました。受信を停止しました。メール OTP で再ログインしてから Bot を再起動してください。",
  locked: "setlog の接続が 4403 で閉じられました（アカウントロックの可能性があります）。受信を停止しました。アプリで状態を確認してください。",
};

export type StartReceiverOptions = {
  store: StateStore;
  binding: BindingScope & { ownerUserId: string };
  isActive: () => boolean;
  onDmBlocked: (code: 50007 | 50278) => void;
  /** DB の致命的読み書き失敗を通知する。deferExit=true のときは最終 DM 通知後に終了する（H-02）。 */
  onFatalDbError?: (context: string, error: unknown, opts?: { deferExit?: boolean }) => void;
  onRecovered?: () => void;
  startedAt: number;
  keyring: Keyring;
  post: PostEmbed;
  /** setlog からのリアクションを Discord DM の Components V2 カードへ反映する。 */
  updateDmReactions?: UpdateDmReactions;
  migrationSince?: number;
  legacyOwnerAccountId?: string;
  retryIntervalMs?: number;
  backfillIntervalMs?: number;
};

export function startReceiver(config: BotConfig, notify: Notifier, opts: StartReceiverOptions): Receiver {
  const { store, binding } = opts;
  const setlog = new SetlogClient({ apiKey: config.setlog.apiKey, token: config.setlog.token });
  const members = createMemberDirectory(
    async () => (await setlog.getCollections()).flatMap((c) => c.participants),
    (path) => fetchMedia(path, { maxBytes: 5 * 1024 * 1024 }),
  );
  const sessionAbort = new AbortController();
  const inFlightOps = new Set<Promise<unknown>>();
  let stopped = false;
  let halted = false;
  let dbHalted = false;

  // halted も有効性判定に含め、致命的停止後にキュー済みメッセージが DM 投稿へ進むのを防ぐ（M-R2）
  const isSessionActive = () => !stopped && !halted && !dbHalted && !sessionAbort.signal.aborted && opts.isActive();

  function trackOp<T>(p: Promise<T>): Promise<T> {
    inFlightOps.add(p);
    void p.finally(() => inFlightOps.delete(p));
    return p;
  }

  function handleFatalDb(context: string, error: unknown, o?: { deferExit?: boolean }): void {
    dbHalted = true;
    stopImmediate();
    opts.onFatalDbError?.(context, error, o);
  }

  function safeLookupParent(setlogMessageId: string, conversationId: string): DiscordMessageLookup {
    try {
      return store.lookupDiscordMessage(setlogMessageId, { ...binding, conversationId });
    } catch (e) {
      handleFatalDb("lookupParent", e);
      return { status: "none" };
    }
  }

  const clipHandler = createClipHandler({
    keyring: opts.keyring,
    myUserId: config.setlog.userId,
    fetchMedia: (path) => fetchMedia(path),
    toMp3: createMp3Converter(),
    toJpeg: createJpegConverter(),
    post: opts.post,
    lookupParent: safeLookupParent,
    profile: (id) => members.profile(id),
    avatar: (path) => members.avatar(path),
    notify,
    isActive: isSessionActive,
    onDmBlocked: opts.onDmBlocked,
  });
  const textHandler = createTextHandler({
    keyring: opts.keyring,
    myUserId: config.setlog.userId,
    post: opts.post,
    lookupParent: safeLookupParent,
    profile: (id) => members.profile(id),
    avatar: (path) => members.avatar(path),
    notify,
    isActive: isSessionActive,
    onDmBlocked: opts.onDmBlocked,
  });
  const sender = createSender({
    keyring: opts.keyring,
    myUserId: config.setlog.userId,
    getParticipantKeys: (conv, o) => setlog.getParticipantKeys(conv, o),
    getMyKey: async (o) => {
      const u = await setlog.getProfile(o);
      return { kid: u.kid, publicKey: u.publicKey };
    },
    sendTextMessage: (p) => setlog.sendTextMessage(p),
    getUploadUrl: (o) => setlog.getUploadUrl(undefined, o),
    uploadMedia: (url, cipher, o) => setlog.uploadMedia(url, cipher, o),
    sendMediaMessage: (p) => setlog.sendMediaMessage(p),
    deferBeforeSendToTransport: true,
  });
  const incomingReaction = opts.updateDmReactions
    ? createIncomingReactionHandler({
        myUserId: config.setlog.userId,
        conversationIds: [config.group.conversationId, config.group.chatConversationId],
        lookupDiscordMessage: (id, convId) => store.lookupDiscordMessage(id, { ...binding, conversationId: convId }),
        recordReaction: (messageId, emoji, reactorKey) =>
          store.recordIncomingReaction({ bindingId: binding.bindingId, messageId, emoji, reactorKey }),
        removeReaction: (messageId, emoji, reactorKey) =>
          store.removeIncomingReaction({ bindingId: binding.bindingId, messageId, emoji, reactorKey }),
        listReactions: (messageId) => store.listIncomingReactions(binding.bindingId, messageId),
        profile: (id) => members.profile(id),
        updateDmReactions: opts.updateDmReactions,
        isActive: isSessionActive,
        onDmBlocked: opts.onDmBlocked,
        onFatalDbError: (e) => handleFatalDb("incomingReaction", e),
      })
    : undefined;

  const ingest = createIngest({
    store,
    myUserId: config.setlog.userId,
    ignoredSenderIds: config.ignoredSenderIds,
    groups: config.groups,
    handler: (m) => (m.kind === "text" ? textHandler(m) : clipHandler(m)),
    onReaction: incomingReaction,
    notify,
    fetchMessages: (conv, o) => setlog.getConversationMessages(conv, { ...o, signal: sessionAbort.signal }),
    startedAt: opts.startedAt,
    dmChannelId: binding.dmChannelId,
    bindingId: binding.bindingId,
    isActive: isSessionActive,
    onFatalDbError: (e) => handleFatalDb("ingest", e),
    migrationSince: opts.migrationSince,
    legacyOwnerAccountId: opts.legacyOwnerAccountId,
  });

  let socket: SetlogSocket | null = null;
  const reactInner = createReactionSync({
    lookup: (id) => store.postedMessageOf(id, binding),
    addReaction: (p) => setlog.addReaction({ ...p, signal: sessionAbort.signal }),
    removeReaction: (p) => setlog.removeReaction({ ...p, signal: sessionAbort.signal }),
    notify,
    isHalted: () => halted || dbHalted,
    isActive: isSessionActive,
    onFatalDbError: (e) => handleFatalDb("reaction", e),
  });
  const react: ReactionSync = (discordMessageId, emoji, action) => trackOp(reactInner(discordMessageId, emoji, action));

  const retryTimer = setInterval(() => {
    if (isSessionActive() && (clipHandler.hasPending() || textHandler.hasPending())) {
      log.info("取りこぼしたメッセージを拾い直すため補完する");
      void backfill();
    }
  }, opts.retryIntervalMs ?? 5 * 60_000);

  function halt(reason: FatalReason): void {
    if (halted) return;
    halted = true;
    clearInterval(retryTimer);
    if (!sessionAbort.signal.aborted) sessionAbort.abort();
    socket?.stop();
    socket = null;
    void notify(FATAL_TEXT[reason], { dedupeKey: `fatal:${reason}` });
  }

  const gate = createBackfillGate({ intervalMs: opts.backfillIntervalMs ?? 10 * 60_000 });

  function backfill(): Promise<void> {
    if (!isSessionActive()) return Promise.resolve();
    gate.markBackfilled();
    return trackOp(
      ingest.backfill().catch((e) => {
        if (e instanceof SetlogAuthError) {
          log.error("REST 補完：トークン失効");
          halt("auth");
          return;
        }
        if (sessionAbort.signal.aborted || !isSessionActive()) return;
        if (e instanceof SetlogSchemaError) {
          log.warn(`REST 補完：形が想定と違う（${e.endpoint}）`);
          void notify("Possible API change (shape of REST messages response). Could not fetch missed messages.", {
            dedupeKey: `rest-schema:${e.endpoint}`,
          });
        } else {
          log.warn(`REST 補完に失敗: ${safeErrorSummary(e)}`);
        }
      }),
    );
  }

  function stopImmediate(): void {
    if (stopped) return;
    stopped = true;
    clearInterval(retryTimer);
    if (!sessionAbort.signal.aborted) sessionAbort.abort();
    socket?.stop();
    socket = null;
  }

  socket = startSetlogSocket(
    { token: config.setlog.token },
    {
      onOpen: (info) => {
        if (isSessionActive() && gate.shouldBackfill(info)) void backfill();
      },
      onFrame: (text) => {
        if (isSessionActive()) ingest.onFrame(text);
      },
      onFatal: halt,
      onDownTooLong: () =>
        void notify("setlog WebSocket の切断が 5 分以上続いています。再接続を試みています。", {
          dedupeKey: "ws-down",
        }),
      onRecovered: () => {
        void notify("setlog WebSocket に再接続しました。", {
          dedupeKey: "ws-recovered",
        });
        opts.onRecovered?.();
      },
    },
  );

  return {
    bindingId: binding.bindingId,
    dmChannelId: binding.dmChannelId,
    isHalted: () => halted || dbHalted,
    send(parts, discordMessageId, replyToDiscordId) {
      if (halted) return Promise.resolve({ kind: "rejected", notice: "未送信：受信が停止しているため送信できません" });
      if (dbHalted) {
        return Promise.resolve({
          kind: "rejected",
          notice: "未送信：状態ストアの記録不全により送信を停止しています。再起動して確認してください",
        });
      }
      return trackOp(
        executeSend({
          store,
          sender,
          bindingId: binding.bindingId,
          ownerUserId: binding.ownerUserId,
          dmChannelId: binding.dmChannelId,
          conversationId: config.group.chatConversationId,
          discordMessageId,
          parts,
          replyToDiscordId,
          signal: sessionAbort.signal,
          isBindingActive: () => isSessionActive(),
          // 送信起因の DB 障害は本人へ最終通知を返してから安全終了させる（H-02）
          onDbWriteFailure: (err) => handleFatalDb("send", err, { deferExit: true }),
        }),
      );
    },
    react,
    reconnect() {
      if (!isSessionActive() || !socket) return "halted";
      return socket.reconnectNow() ? "reconnecting" : "not-connected";
    },
    stopImmediate,
    async stop() {
      stopImmediate();
      await Promise.allSettled([...inFlightOps, ingest.idle()]);
    },
  };
}
