import { describe, expect, it } from "vitest";
import { SetlogAuthError, SetlogClient, SetlogHttpError, SetlogSchemaError } from "../lib/setlog/client";
import { decryptMedia, decryptText, unwrapContentKey } from "../lib/setlog/crypto";
import { keypair } from "../lib/setlog/test-helpers";
import {
  MAX_MEDIA_BYTES,
  SendError,
  createSender,
  executeSend,
  formatSendSummary,
  resolveParent,
  validateOutgoingParts,
  type OutgoingPart,
  type SenderDeps,
} from "./sender";
import { openState, type BindingIdentity } from "./state";

const identity: BindingIdentity = {
  botId: "bot-1",
  ownerUserId: "owner-1",
  setlogAccountId: "u-me",
  conversationId: "conv-clip",
  chatConversationId: "conv-chat",
};

function setup(over: Partial<SenderDeps> = {}) {
  const me = keypair();
  const friend = keypair();
  const sent: Parameters<SenderDeps["sendTextMessage"]>[0][] = [];
  const sentMedia: Parameters<SenderDeps["sendMediaMessage"]>[0][] = [];
  const uploads: { url: string; cipher: Buffer }[] = [];
  let keyCalls = 0;
  let t = 0;
  const participants = [{ userId: "u-friend", publicKey: friend.pubB64, kid: "kid-friend" }];
  const sender = createSender({
    keyring: new Map([["kid-me", me.priv]]),
    myUserId: "u-me",
    getParticipantKeys: async () => {
      keyCalls++;
      return participants;
    },
    getMyKey: async () => ({ kid: "kid-me", publicKey: me.pubB64 }),
    sendTextMessage: async (p) => {
      sent.push(p);
      return p.messageId;
    },
    getUploadUrl: async () => ({ uploadUrl: "https://bucket/put?sig", region: "ap-northeast-2", key: "ap/uploads/u-me/1-x" }),
    uploadMedia: async (url, cipher) => {
      uploads.push({ url, cipher });
    },
    sendMediaMessage: async (p) => {
      sentMedia.push(p);
      return p.messageId;
    },
    now: () => t,
    ...over,
  });
  return { sender, sent, sentMedia, uploads, me, friend, participants, keyCalls: () => keyCalls, tick: (ms: number) => (t += ms) };
}

const jpeg = Buffer.from("ffd8ffe0-fake-jpeg", "utf-8");
const media = (name: string, over: Partial<Extract<OutgoingPart, { kind: "media" }>> = {}): OutgoingPart => ({
  kind: "media",
  name,
  mimeType: "image/jpeg",
  size: jpeg.length,
  url: "https://cdn.discordapp.com/attachments/1/2/a.jpg",
  load: async () => jpeg,
  ...over,
});

describe("createSender & SetlogClient（C-02・C-04）", () => {
  it("HTTP 200 でも success: false や空 messageId は成功扱いせず SetlogSchemaError にする（C-04）", async () => {
    const client = new SetlogClient({
      apiKey: "k",
      token: "t",
      minIntervalMs: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: false, messageId: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await expect(
      client.sendTextMessage({
        conversationId: "conv-1",
        messageId: "m-1",
        envelope: { v: 1, alg: "chacha20-poly1305", aadB64: "YQ==", combinedB64: "Yg==" },
        keys: [],
      }),
    ).rejects.toThrow(SetlogSchemaError);
  });

  it("SetlogClient のレート制限待ち中に AbortSignal が発火すると HTTP POST を 0 回で中断する（C-02）", async () => {
    let fetchCount = 0;
    const client = new SetlogClient({
      apiKey: "k",
      token: "t",
      minIntervalMs: 200,
      fetchImpl: async () => {
        fetchCount++;
        return new Response(JSON.stringify({ success: true, messageId: "m-ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const base = {
      conversationId: "conv-1",
      messageId: "m-1",
      envelope: { v: 1 as const, alg: "chacha20-poly1305" as const, aadB64: "YQ==", combinedB64: "Yg==" },
      keys: [],
    };
    await client.sendTextMessage(base);
    expect(fetchCount).toBe(1);

    const ac = new AbortController();
    const p2 = client.sendTextMessage({ ...base, messageId: "m-2", signal: ac.signal });
    ac.abort();
    await expect(p2).rejects.toThrow();
    expect(fetchCount).toBe(1);
  });

  it("テキストとメディアを暗号化して送り、友達も自分も復号できる", async () => {
    const { sender, sent, sentMedia, uploads, me, friend } = setup();
    const t = await sender.send("conv-chat", "  今どこ？ ", { parentId: "m-p" });
    expect(sent[0].parentId).toBe("m-p");
    const msg = { conversationId: "conv-chat", messageId: t.messageId, senderId: "u-me", keys: sent[0].keys, envelope: sent[0].envelope };
    expect(decryptText(msg, friend.priv, "u-friend")).toBe("今どこ？");
    expect(decryptText(msg, me.priv, "u-me")).toBe("今どこ？");

    const m = await sender.sendMedia("conv-chat", { data: jpeg, mimeType: "IMAGE/JPEG", width: 720, height: 1280 });
    const p = sentMedia[0];
    for (const [uid, priv] of [["u-friend", friend.priv], ["u-me", me.priv]] as const) {
      const ck = unwrapContentKey(p.keys.find((k) => k.uid === uid)!, priv, "conv-chat", "u-me");
      expect(decryptMedia(ck, uploads[0].cipher, "conv-chat", m.messageId, "u-me", [p.mimeType]).equals(jpeg)).toBe(true);
    }
  });
});

describe("validateOutgoingParts / resolveParent（§2・§4 / R5）", () => {
  it("本文と非対応添付が混在する場合は本文を含め全体を事前拒否する", () => {
    expect(() =>
      validateOutgoingParts([{ kind: "text", text: "こんにちは" }, media("bad.gif", { mimeType: "image/gif" })]),
    ).toThrow(SendError);
    expect(() =>
      validateOutgoingParts([{ kind: "text", text: "こんにちは" }, media("huge.mp4", { mimeType: "video/mp4", size: MAX_MEDIA_BYTES + 1 })]),
    ).toThrow(SendError);
  });

  it("チャット以外の会話（クリップ側）や未登録メッセージへの返信は拒否する", () => {
    const lookup = (id: string) =>
      id === "d-chat"
        ? { messageId: "m-chat", conversationId: "conv-chat" }
        : id === "d-clip"
          ? { messageId: "m-clip", conversationId: "conv-clip" }
          : undefined;
    expect(resolveParent(lookup, "d-chat", "conv-chat")).toBe("m-chat");
    expect(() => resolveParent(lookup, "d-clip", "conv-chat")).toThrow(SendError);
    expect(() => resolveParent(lookup, "d-unknown", "conv-chat")).toThrow(SendError);
  });
});

describe("executeSend（§4 / R1・R3・R5）", () => {
  function openBound() {
    const store = openState(":memory:");
    const binding = store.activateBinding(identity, "dm-1", 1000);
    store.recordProcessed({
      messageId: "m-friend",
      conversationId: "conv-chat",
      kind: "text",
      timestamp: 1500,
      result: "posted",
      discordMessageId: "d-friend",
      dmChannelId: "dm-1",
      bindingId: binding.bindingId,
      setlogAccountId: "u-me",
    });
    return { store, binding };
  }

  it("添付取得中に休止・abort された場合、アップロードも POST も 0 回で skipped になる（C-02）", async () => {
    const { store, binding } = openBound();
    const s = setup();
    let active = true;
    const ac = new AbortController();
    const res = await executeSend({
      store,
      sender: s.sender,
      bindingId: binding.bindingId,
      ownerUserId: identity.ownerUserId,
      dmChannelId: "dm-1",
      conversationId: "conv-chat",
      discordMessageId: "d-pause-during-dl",
      parts: [
        media("a.jpg", {
          load: async () => {
            active = false;
            ac.abort();
            return jpeg;
          },
        }),
      ],
      signal: ac.signal,
      isBindingActive: () => active,
    });
    expect(s.uploads).toEqual([]);
    expect(s.sentMedia).toEqual([]);
    expect(res.kind).toBe("incomplete");
    expect(store.getSendExecution("d-pause-during-dl")?.parts.map((p) => p.status)).toEqual(["skipped"]);

    // SetlogClient キュー・レート制限待ち中に Abort された場合は markPartPending すら走らず skipped（unknown にならない。M-04 / M-R1）
    let active2 = true;
    const ac2 = new AbortController();
    let httpPosts = 0;
    const realClient = new SetlogClient({
      apiKey: "k",
      token: "t",
      minIntervalMs: 300,
      fetchImpl: async () => {
        httpPosts++;
        return new Response(JSON.stringify({ success: true, messageId: "m-sent" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    // 1 回目のリクエストでレート制限タイマーを発生させる
    await realClient.sendTextMessage({
      conversationId: "conv-chat",
      messageId: "m-warmup",
      envelope: { v: 1, alg: "chacha20-poly1305", aadB64: "YQ==", combinedB64: "Yg==" },
      keys: [],
    });
    expect(httpPosts).toBe(1);

    const sQueued = setup({
      deferBeforeSendToTransport: true,
      sendTextMessage: (p) => realClient.sendTextMessage(p),
    });
    const pQueued = executeSend({
      store,
      sender: sQueued.sender,
      bindingId: binding.bindingId,
      ownerUserId: identity.ownerUserId,
      dmChannelId: "dm-1",
      conversationId: "conv-chat",
      discordMessageId: "d-queue-abort",
      parts: [{ kind: "text", text: "キュー待ち中断" }],
      signal: ac2.signal,
      isBindingActive: () => active2,
    });
    // キュー待ち直後に休止・中断
    setTimeout(() => {
      active2 = false;
      ac2.abort();
    }, 10);
    const rQueued = await pQueued;
    expect(httpPosts).toBe(1); // 追加 POST は 0 回
    expect(rQueued.kind).toBe("incomplete");
    expect(store.getSendExecution("d-queue-abort")?.parts.map((p) => p.status)).toEqual(["skipped"]);
    store.close();
  });

  it("markPartPending の DB 失敗時は POST を 0 回で止め、unknown ではなく db_failure として安全停止する（H-03）", async () => {
    const { store, binding } = openBound();
    const s = setup();
    let dbHalted = false;
    const flakyStore = {
      ...store,
      markPartPending: () => {
        throw new Error("SQLITE_READONLY");
      },
    };
    const res = await executeSend({
      store: flakyStore,
      sender: s.sender,
      bindingId: binding.bindingId,
      ownerUserId: identity.ownerUserId,
      dmChannelId: "dm-1",
      conversationId: "conv-chat",
      discordMessageId: "d-pending-fail",
      parts: [{ kind: "text", text: "送らないで" }],
      isBindingActive: () => true,
      onDbWriteFailure: () => {
        dbHalted = true;
      },
    });
    expect(s.sent).toHaveLength(0);
    expect(dbHalted).toBe(true);
    expect(res.kind).toBe("db_failure");
    expect(store.getSendExecution("d-pending-fail")?.parts[0].status).toBe("queued");
    store.close();
  });

  it("送信成功後の DB 保存が 2 回失敗して 3 回目で復旧した場合、setlog 送信は 1 回だけで完了する（R1）", async () => {
    const { store, binding } = openBound();
    const s = setup();
    let attempts = 0;
    const flakyStore = {
      ...store,
      recordPartSucceeded: (req: Parameters<typeof store.recordPartSucceeded>[0]) => {
        attempts++;
        if (attempts <= 2) throw new Error("SQLITE_BUSY");
        store.recordPartSucceeded(req);
      },
    };
    const res = await executeSend({
      store: flakyStore,
      sender: s.sender,
      bindingId: binding.bindingId,
      ownerUserId: identity.ownerUserId,
      dmChannelId: "dm-1",
      conversationId: "conv-chat",
      discordMessageId: "d-db-recover",
      parts: [{ kind: "text", text: "リトライ復旧" }],
      isBindingActive: () => true,
      dbRetryDelaysMs: [1, 1, 1],
    });
    expect(res).toEqual({ kind: "completed", notice: null });
    expect(s.sent).toHaveLength(1);
    expect(attempts).toBe(3);
    store.close();
  });

  it("resolveParent の DB 例外は入力不正ではなく db_failure として安全停止する（H-02）", async () => {
    const { store, binding } = openBound();
    const s = setup();
    let dbHalted = false;
    const brokenStore = {
      ...store,
      setlogMessageOf: () => {
        throw new Error("SQLITE_IOERR");
      },
    };
    const res = await executeSend({
      store: brokenStore,
      sender: s.sender,
      bindingId: binding.bindingId,
      ownerUserId: identity.ownerUserId,
      dmChannelId: "dm-1",
      conversationId: "conv-chat",
      discordMessageId: "d-parent-db-err",
      parts: [{ kind: "text", text: "返信" }],
      replyToDiscordId: "d-friend",
      isBindingActive: () => true,
      onDbWriteFailure: () => {
        dbHalted = true;
      },
    });
    expect(res.kind).toBe("db_failure");
    expect(dbHalted).toBe(true);
    expect(s.sent).toHaveLength(0);
    store.close();
  });

  it("同時処理・再配信・部分失敗（本文拒否→親引継ぎ／応答喪失→後続中止）を仕様どおりに処理する（R1）", async () => {
    const { store, binding } = openBound();
    // 1. 同時重複
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s1 = setup({
      sendTextMessage: async (p) => {
        await gate;
        s1.sent.push(p);
        return p.messageId;
      },
    });
    const base = {
      store,
      sender: s1.sender,
      bindingId: binding.bindingId,
      ownerUserId: identity.ownerUserId,
      dmChannelId: "dm-1",
      conversationId: "conv-chat",
      discordMessageId: "d-dup",
      parts: [{ kind: "text" as const, text: "重複" }],
      replyToDiscordId: "d-friend",
      isBindingActive: () => true,
    };
    const p1 = executeSend(base);
    const p2 = executeSend(base);
    release();
    expect(await Promise.all([p1, p2])).toEqual([{ kind: "completed", notice: null }, { kind: "duplicate" }]);
    expect(s1.sent).toHaveLength(1);

    // 2. 本文 400 拒否 → 画像へ parentId 引継ぎ
    const s2 = setup({
      sendTextMessage: async () => {
        throw new SetlogHttpError(400, "/chat/conv-chat/message", "bad");
      },
    });
    const r2 = await executeSend({
      ...base,
      sender: s2.sender,
      discordMessageId: "d-p1",
      parts: [{ kind: "text", text: "本文" }, media("a.jpg")],
    });
    expect(r2.kind).toBe("incomplete");
    expect(s2.sentMedia[0].parentId).toBe("m-friend");

    // 3. 本文成功 → 画像1応答喪失 → 画像2中止
    const s3 = setup({
      sendMediaMessage: async () => {
        throw new SetlogHttpError(504, "/chat/conv-chat/message", "timeout");
      },
    });
    const r3 = await executeSend({
      ...base,
      sender: s3.sender,
      discordMessageId: "d-p3",
      parts: [{ kind: "text", text: "本文" }, media("1.jpg"), media("2.jpg")],
    });
    expect(r3.kind).toBe("incomplete");
    expect(formatSendSummary(store.getSendExecution("d-p3")!.parts)).toBe("本文は送信済み／画像1は結果不明／画像2は未送信");
    store.close();
  });

  it("SetlogAuthError（401）は確定失敗、SetlogSchemaError（success:false）は結果不明として後続中止する（C-04）", async () => {
    const { store, binding } = openBound();
    const sSchema = setup({
      sendTextMessage: async () => {
        throw new SetlogSchemaError("/chat/conv-chat/message", []);
      },
    });
    const r = await executeSend({
      store,
      sender: sSchema.sender,
      bindingId: binding.bindingId,
      ownerUserId: identity.ownerUserId,
      dmChannelId: "dm-1",
      conversationId: "conv-chat",
      discordMessageId: "d-schema",
      parts: [{ kind: "text", text: "本文" }, media("1.jpg")],
      isBindingActive: () => true,
    });
    expect(r.kind).toBe("incomplete");
    expect(store.getSendExecution("d-schema")?.parts.map((p) => p.status)).toEqual(["unknown", "skipped"]);
    expect(sSchema.sentMedia).toHaveLength(0);

    const sAuth = setup({
      getParticipantKeys: async () => {
        throw new SetlogAuthError();
      },
    });
    const rAuth = await executeSend({
      store,
      sender: sAuth.sender,
      bindingId: binding.bindingId,
      ownerUserId: identity.ownerUserId,
      dmChannelId: "dm-1",
      conversationId: "conv-chat",
      discordMessageId: "d-auth",
      parts: [{ kind: "text", text: "秘密本文" }],
      isBindingActive: () => true,
    });
    expect(rAuth.kind).toBe("incomplete");
    if (rAuth.kind === "incomplete") expect(rAuth.notice).not.toContain("秘密本文");
    store.close();
  });
});
