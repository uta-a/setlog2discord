import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, MessageReferenceType, MessageType } from "discord.js";
import { describe, expect, it } from "vitest";
import { keypair, makeEncryptedText } from "../lib/setlog/test-helpers";
import type { BotConfig } from "./config";
import { createDmController, type DmControllerDeps, type VerifyOwnerDmResult } from "./controller";
import { createIngest } from "./ingest";
import { DmBlockedError, DmSendAbortedError } from "./posting";
import type { Receiver } from "./receiver";
import type { ExecuteSendResult, OutgoingPart } from "./sender";
import { openState, type StateStore } from "./state";
import { createTextHandler } from "./texts";

const OWNER = "100000000000000002";
const DM_CH = "200000000000000001";

function makeConfig(over: Partial<BotConfig["group"]> = {}): BotConfig {
  const group = {
    name: "いつものメンバー",
    conversationId: "conv-clip",
    chatConversationId: "conv-chat",
    ...over,
  };
  return {
    ownerUserId: OWNER,
    groups: [group],
    group,
    ignoredSenderIds: [],
    discordToken: "tok",
    setlog: { token: "st", userId: "u-me", apiKey: "ak" },
  };
}

function makeHarness(
  opts: {
    store?: StateStore;
    config?: BotConfig;
    verifyOwnerDm?: DmControllerDeps["verifyOwnerDm"];
    verifySetlogAccount?: DmControllerDeps["verifySetlogAccount"];
    sendNormalDm?: DmControllerDeps["sendNormalDm"];
    replyToDmMessage?: DmControllerDeps["replyToDmMessage"];
    sendResult?: ExecuteSendResult;
    receiverHalted?: () => boolean;
    pauseMarkerPath?: string;
    onFatalDbError?: (ctx: string, err: unknown) => void;
    startupRetryDelaysMs?: number[];
  } = {},
) {
  const store = opts.store ?? openState(":memory:");
  const config = opts.config ?? makeConfig();
  const normalDms: { channelId: string; content: string }[] = [];
  const replies: { channelId: string; messageId: string; content: string }[] = [];
  const sends: { parts: OutgoingPart[]; messageId: string; replyTo?: string }[] = [];
  let receiverStarts = 0;
  let receiverStops = 0;
  let reconnectCalls = 0;
  let activeTime = 10_000;

  const controller = createDmController({
    config,
    botId: "bot-1",
    store,
    now: () => activeTime,
    pauseMarkerPath: opts.pauseMarkerPath,
    onFatalDbError: opts.onFatalDbError,
    startupRetryDelaysMs: opts.startupRetryDelaysMs ?? [10, 20],
    verifyOwnerDm:
      opts.verifyOwnerDm ??
      (async (dmChannelId): Promise<VerifyOwnerDmResult> => ({ ok: true, dmChannelId })),
    verifySetlogAccount: opts.verifySetlogAccount ?? (async () => ({ ok: true, userId: config.setlog.userId })),
    sendNormalDm:
      opts.sendNormalDm ??
      (async (channelId, content) => {
        normalDms.push({ channelId, content });
      }),
    replyToDmMessage:
      opts.replyToDmMessage ??
      (async (channelId, messageId, content) => {
        replies.push({ channelId, messageId, content });
      }),
    createReceiver: ({ binding }) => {
      receiverStarts++;
      const r: Receiver = {
        bindingId: binding.bindingId,
        dmChannelId: binding.dmChannelId,
        isHalted: () => opts.receiverHalted?.() ?? false,
        stopImmediate() {
          receiverStops++;
        },
        async stop() {
          receiverStops++;
        },
        reconnect() {
          reconnectCalls++;
          return "reconnecting";
        },
        async send(parts, messageId, replyTo) {
          sends.push({ parts, messageId, replyTo });
          return opts.sendResult ?? { kind: "completed", notice: null };
        },
        async react() {},
      };
      return r;
    },
  });

  const ownerCmdCtx = {
    userId: OWNER,
    guildId: null,
    channelId: DM_CH,
    channelType: ChannelType.DM,
    recipientId: OWNER,
  };

  return {
    store,
    controller,
    normalDms,
    replies,
    sends,
    ownerCmdCtx,
    stats: () => ({ receiverStarts, receiverStops, reconnectCalls }),
  };
}

describe("DmController（§2・§3・§4 / C-01・C-03・H-01・M-01〜M-06・R3）", () => {
  it("【統合テスト C-01】実 ingest + textHandler が DmBlockedError(50007) を返してもデッドロックせず休止・/start・shutdown が完了する", async () => {
    const store = openState(":memory:");
    const config = makeConfig({ chatConversationId: "conv-1" });
    const me = keypair();
    let allowPost = false;
    let activeIngest: ReturnType<typeof createIngest> | null = null;

    const controller = createDmController({
      config,
      botId: "bot-1",
      store,
      verifyOwnerDm: async (dmChannelId) => ({ ok: true, dmChannelId }),
      verifySetlogAccount: async () => ({ ok: true, userId: "u-me" }),
      sendNormalDm: async () => {},
      replyToDmMessage: async () => {},
      createReceiver: ({ binding, isActive, onDmBlocked, onFatalDbError }) => {
        let stopped = false;
        const textHandler = createTextHandler({
          keyring: new Map([["kid-me", me.priv]]),
          myUserId: "u-me",
          post: async () => {
            if (!allowPost) throw new DmBlockedError(50007);
            return "d-ok";
          },
          lookupParent: (id, convId) => store.lookupDiscordMessage(id, { ...binding, conversationId: convId }),
          profile: async () => ({ name: "はる" }),
          notify: async () => {},
          isActive: () => !stopped && isActive(),
          onDmBlocked,
        });
        const ingest = createIngest({
          store,
          myUserId: "u-me",
          groups: config.groups,
          dmChannelId: binding.dmChannelId,
          bindingId: binding.bindingId,
          handler: textHandler,
          notify: async () => {},
          fetchMessages: async () => [],
          startedAt: 1000,
          isActive: () => !stopped && isActive(),
          onFatalDbError: (e) => onFatalDbError("ingest", e),
        });
        activeIngest = ingest;
        return {
          bindingId: binding.bindingId,
          dmChannelId: binding.dmChannelId,
          isHalted: () => false,
          stopImmediate() {
            stopped = true;
          },
          async stop() {
            stopped = true;
            await ingest.idle();
          },
          reconnect: () => "reconnecting",
          send: async () => ({ kind: "completed", notice: null }),
          react: async () => {},
        };
      },
    });

    await controller.startup();
    await controller.handleStartCommand({
      userId: OWNER,
      guildId: null,
      channelId: DM_CH,
      channelType: ChannelType.DM,
      recipientId: OWNER,
    });

    const enc = makeEncryptedText(me, "やっほー");
    activeIngest!.onFrame(JSON.stringify({ action: "newMessage", data: enc }));
    await activeIngest!.idle();

    // 休止へ遷移している（デッドロックせずここまで到達！）
    // /start が serial queue で詰まらず実行でき、shutdown も即完了する
    allowPost = true;
    const resumed = await controller.handleStartCommand({
      userId: OWNER,
      guildId: null,
      channelId: DM_CH,
      channelType: ChannelType.DM,
      recipientId: OWNER,
    });
    expect(resumed.content).toContain("再開しました");
    expect(store.isProcessed(enc.messageId)).toBe(false); // 50007 の投稿は配信済みにしていない
    await controller.shutdown();
    store.close();
  });

  it("認証済み setlog アカウントが SETLOG_USER_ID と不一致なら自動復帰も /start も拒否し接続を無効化する（C-03）", async () => {
    const store = openState(":memory:");
    store.activateBinding(
      {
        botId: "bot-1",
        ownerUserId: OWNER,
        setlogAccountId: "u-me",
        conversationId: "conv-clip",
        chatConversationId: "conv-chat",
      },
      DM_CH,
      1000,
    );
    const h = makeHarness({
      store,
      verifySetlogAccount: async () => ({ ok: true, userId: "u-different-account" }),
    });
    await h.controller.startup();
    expect(h.controller.currentBinding()?.status).toBe("unbound");
    expect(h.stats().receiverStarts).toBe(0);

    const startRes = await h.controller.handleStartCommand(h.ownerCmdCtx);
    expect(startRes.content).toContain("一致しない");
    expect(h.stats().receiverStarts).toBe(0);
    store.close();
  });

  it("pauseBinding の DB 保存失敗時は外部安全マーカーを書き致命停止し、再起動後も自動復帰しない（H-01）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pause-marker-"));
    try {
      const dbPath = join(dir, "state.sqlite");
      const markerPath = `${dbPath}.paused`;
      const s1 = openState(dbPath);
      const fatalEvents: string[] = [];
      const h1 = makeHarness({
        store: {
          ...s1,
          pauseBinding: () => {
            throw new Error("SQLITE_FULL");
          },
        },
        pauseMarkerPath: markerPath,
        onFatalDbError: (ctx) => fatalEvents.push(ctx),
      });
      await h1.controller.startup();
      await h1.controller.handleStartCommand(h1.ownerCmdCtx);
      await h1.controller.pauseOnDmBlocked(50007);
      expect(fatalEvents).toEqual(["pauseBinding"]);
      expect(h1.controller.isDbHalted()).toBe(true);
      s1.close();

      // 再起動：SQLite は active のままでも安全マーカーにより paused になり自動復帰しない
      const s2 = openState(dbPath);
      const h2 = makeHarness({ store: s2, pauseMarkerPath: markerPath });
      await h2.controller.startup();
      expect(h2.controller.currentBinding()?.status).toBe("paused");
      expect(h2.stats().receiverStarts).toBe(0);
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("起動時の一時障害はバックオフ再試行で自動復帰する（M-01）", async () => {
    const store = openState(":memory:");
    store.activateBinding(
      {
        botId: "bot-1",
        ownerUserId: OWNER,
        setlogAccountId: "u-me",
        conversationId: "conv-clip",
        chatConversationId: "conv-chat",
      },
      DM_CH,
      1000,
    );
    let calls = 0;
    const h = makeHarness({
      store,
      startupRetryDelaysMs: [15],
      verifyOwnerDm: async (dmChannelId) => {
        calls++;
        if (calls === 1) return { ok: false, kind: "transient", reason: "timeout" };
        return { ok: true, dmChannelId };
      },
    });
    await h.controller.startup();
    expect(h.stats().receiverStarts).toBe(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(2);
    expect(h.stats().receiverStarts).toBe(1);
    await h.controller.shutdown();
    store.close();
  });

  it("未通知結果の配信は元メッセージへの返信で行い、初回 /start の 50007 失敗後の開始では再開扱いにしない（M-04・M-05・DS-Low-3）", async () => {
    const store = openState(":memory:");
    let failFirst = true;
    const h = makeHarness({
      store,
      sendNormalDm: async (channelId, content) => {
        if (failFirst) {
          failFirst = false;
          throw Object.assign(new Error("blocked"), { code: 50007 });
        }
        h.normalDms.push({ channelId, content });
      },
    });
    await h.controller.startup();
    // 初回 /start が 50007 で失敗
    await h.controller.handleStartCommand(h.ownerCmdCtx);
    expect(h.controller.currentBinding()?.status).toBe("paused");
    expect(h.controller.currentBinding()?.pauseNoticePending).toBe(false);

    // 次の /start は一度も有効化されていなかったため「開始しました」となる
    const r = await h.controller.handleStartCommand(h.ownerCmdCtx);
    expect(r.content).toContain("開始しました");
    expect(h.normalDms[0].content).toContain("開始しました");
    expect(h.normalDms[0].content).not.toContain("休止中に送られた");

    // 未通知結果を積んで再起動 → 元メッセージへの返信（replyToDmMessage）で配信される
    const b = h.controller.currentBinding()!;
    store.claimSendExecution({
      discordMessageId: "d-lost",
      bindingId: b.bindingId,
      ownerUserId: OWNER,
      dmChannelId: DM_CH,
      conversationId: "conv-chat",
      parts: ["text"],
    });
    store.markPartPending("d-lost", 0);

    const h2 = makeHarness({ store });
    await h2.controller.startup();
    expect(h2.replies).toHaveLength(1);
    expect(h2.replies[0].messageId).toBe("d-lost");
    expect(h2.replies[0].content).toContain("本文は結果不明");
    store.close();
  });

  it("/reconnect は再接続開始を返し、halted な receiver は /start で再作成できる（M-03・DS-High-8）", async () => {
    let halted = false;
    const h = makeHarness({ receiverHalted: () => halted });
    await h.controller.startup();
    await h.controller.handleStartCommand(h.ownerCmdCtx);
    const rec = await h.controller.handleReconnectCommand(h.ownerCmdCtx);
    expect(rec.content).toContain("再接続を開始しました");

    halted = true;
    const restarted = await h.controller.handleStartCommand(h.ownerCmdCtx);
    expect(restarted.content).toContain("開始しました");
    expect(h.stats().receiverStarts).toBe(2);

    // 転送は拒否
    await h.controller.handleDmMessage({
      messageId: "d-fwd",
      guildId: null,
      channelId: DM_CH,
      channelType: ChannelType.DM,
      recipientId: OWNER,
      authorId: OWNER,
      isBot: false,
      isWebhook: false,
      isSystem: false,
      isInteraction: false,
      messageType: MessageType.Default,
      referenceType: MessageReferenceType.Forward,
      hasMessageSnapshots: true,
      createdTimestamp: 20_000,
      parts: [],
    });
    expect(h.replies[0].content).toContain("転送");
    // 致命的 DB 障害発生時：本人へ最終通知（db_failure）を届けてから onFatalDbError を発火する（H-02）
    const order: string[] = [];
    let sendFatalCb!: (ctx: string, err: unknown, opts?: { deferExit?: boolean }) => void;
    const storeDb = openState(":memory:");
    const cDb = createDmController({
      config: makeConfig(),
      botId: "bot-1",
      store: storeDb,
      verifyOwnerDm: async (dmChannelId) => ({ ok: true, dmChannelId }),
      verifySetlogAccount: async () => ({ ok: true, userId: "u-me" }),
      sendNormalDm: async () => {},
      replyToDmMessage: async (_ch, _id, content) => {
        order.push(`reply:${content}`);
      },
      onFatalDbError: (ctx) => {
        order.push(`fatal:${ctx}`);
      },
      createReceiver: ({ binding, onFatalDbError }) => {
        sendFatalCb = onFatalDbError;
        return {
          bindingId: binding.bindingId,
          dmChannelId: binding.dmChannelId,
          isHalted: () => false,
          stopImmediate() {},
          async stop() {},
          reconnect: () => "reconnecting",
          async send() {
            sendFatalCb("send", new Error("SQLITE_FULL"), { deferExit: true });
            return { kind: "db_failure", notice: "記録不全のため送信を停止しました" };
          },
          async react() {},
        };
      },
    });
    await cDb.startup();
    await cDb.handleStartCommand(h.ownerCmdCtx);
    await cDb.handleDmMessage({
      messageId: "d-dbfail",
      guildId: null,
      channelId: DM_CH,
      channelType: ChannelType.DM,
      recipientId: OWNER,
      authorId: OWNER,
      isBot: false,
      isWebhook: false,
      isSystem: false,
      isInteraction: false,
      messageType: MessageType.Default,
      createdTimestamp: Date.now() + 1000,
      parts: [{ kind: "text", text: "テスト" }],
    });
    expect(order).toEqual(["reply:記録不全のため送信を停止しました", "fatal:send"]);
    storeDb.close();

    // High-02 回帰テスト：結果返信待機中に休止 → /start で drain 完了後にフラッシュされ、結果通知が合計 1 回だけ＆中止時は notified=false 維持
    const storeRace = openState(":memory:");
    let releaseSlowFetch!: () => void;
    const slowFetch = new Promise<void>((r) => (releaseSlowFetch = r));
    let actualSends = 0;
    let firstReply = true;
    const cRace = createDmController({
      config: makeConfig(),
      botId: "bot-1",
      store: storeRace,
      verifyOwnerDm: async (dmChannelId) => ({ ok: true, dmChannelId }),
      verifySetlogAccount: async () => ({ ok: true, userId: "u-me" }),
      sendNormalDm: async (_ch, _content, o) => {
        if (o?.isAllowed && !o.isAllowed()) throw new DmSendAbortedError();
      },
      replyToDmMessage: async (_ch, _id, _content, o) => {
        if (firstReply) {
          firstReply = false;
          // channels.fetch 待機中に休止が起きる状況を再現
          await slowFetch;
          if (o?.isAllowed && !o.isAllowed()) throw new DmSendAbortedError();
        }
        actualSends++;
      },
      createReceiver: ({ binding }) => ({
        bindingId: binding.bindingId,
        dmChannelId: binding.dmChannelId,
        isHalted: () => false,
        stopImmediate() {},
        async stop() {},
        reconnect: () => "reconnecting",
        async send() {
          storeRace.claimSendExecution({
            discordMessageId: "d-race",
            bindingId: binding.bindingId,
            ownerUserId: OWNER,
            dmChannelId: DM_CH,
            conversationId: "conv-chat",
            parts: ["text"],
          });
          storeRace.markPartPending("d-race", 0);
          storeRace.markPartOutcome("d-race", 0, "unknown", "response_lost");
          storeRace.finalizeSendExecution("d-race", "unknown", false);
          return { kind: "incomplete", status: "unknown", notice: "本文は結果不明" };
        },
        async react() {},
      }),
    });
    await cRace.startup();
    await cRace.handleStartCommand(h.ownerCmdCtx);
    const msgPromise = cRace.handleDmMessage({
      messageId: "d-race",
      guildId: null,
      channelId: DM_CH,
      channelType: ChannelType.DM,
      recipientId: OWNER,
      authorId: OWNER,
      isBot: false,
      isWebhook: false,
      isSystem: false,
      isInteraction: false,
      messageType: MessageType.Default,
      createdTimestamp: Date.now() + 1000,
      parts: [{ kind: "text", text: "テスト" }],
    });
    // 返信の fetch 待機中に休止が発生
    await new Promise((r) => setTimeout(r, 10));
    await cRace.pauseOnDmBlocked(50007);
    // /start は旧返信の drain を待ってからフラッシュする
    const startPromise = cRace.handleStartCommand(h.ownerCmdCtx);
    await new Promise((r) => setTimeout(r, 10));
    releaseSlowFetch();
    await Promise.all([msgPromise, startPromise]);
    // 旧セッションの返信は DmSendAbortedError で中止され（ch.send 0 回、notified=false 維持）、再開後のフラッシュで 1 回だけ通知される
    expect(actualSends).toBe(1);
    expect(storeRace.getSendExecution("d-race")?.notified).toBe(true);
    storeRace.close();

    h.store.close();
  });
});
