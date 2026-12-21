import { describe, expect, it } from "vitest";
import { SetlogAuthError, SetlogHttpError } from "../lib/setlog/client";
import { DmBlockedError } from "./posting";
import {
  createIncomingReactionHandler,
  createReactionSync,
  type ReactionSyncDeps,
} from "./reactions";
import { openState } from "./state";

function setup(over: Partial<ReactionSyncDeps> = {}) {
  const calls: { action: string; p: { conversationId: string; messageId: string; text: string } }[] = [];
  const notices: string[] = [];
  const table: Record<string, { messageId: string; conversationId: string }> = {
    "d-clip": { messageId: "m-clip", conversationId: "conv-collection" },
  };
  const sync = createReactionSync({
    lookup: (id) => table[id],
    addReaction: async (p) => {
      calls.push({ action: "add", p });
    },
    removeReaction: async (p) => {
      calls.push({ action: "remove", p });
    },
    notify: async (t) => {
      notices.push(t);
    },
    isHalted: () => false,
    isActive: () => true,
    ...over,
  });
  return { sync, calls, notices };
}

describe("createReactionSync（DM専用）", () => {
  it("素早い追加→解除の並行呼び出しでも順序が入れ替わらず直列実行される（DS-Low-4）", async () => {
    const order: string[] = [];
    const { sync } = setup({
      addReaction: async () => {
        order.push("add-start");
        await new Promise((r) => setTimeout(r, 20));
        order.push("add-end");
      },
      removeReaction: async () => {
        order.push("remove-start");
        order.push("remove-end");
      },
    });
    await Promise.all([sync("d-clip", "😂", "add"), sync("d-clip", "😂", "remove")]);
    expect(order).toEqual(["add-start", "add-end", "remove-start", "remove-end"]);
  });

  it("非アクティブ時・自分の発言・操作案内は無視し、DB 照合失敗時は onFatalDbError を呼ぶ", async () => {
    let fatalCalled = false;
    const s = setup({
      lookup: () => {
        throw new Error("SQLITE_CORRUPT");
      },
      onFatalDbError: () => {
        fatalCalled = true;
      },
    });
    await s.sync("d-clip", "😂", "add");
    expect(fatalCalled).toBe(true);
    expect(s.calls).toEqual([]);

    const inactive = setup({ isActive: () => false });
    await inactive.sync("d-clip", "😂", "add");
    expect(inactive.calls).toEqual([]);
  });

  it("失敗時は自動再送せず通知する", async () => {
    let n = 0;
    const s = setup({
      addReaction: async () => {
        n++;
        throw new SetlogHttpError(500, "/chat/message/addReaction", "body");
      },
      removeReaction: async () => {
        throw new SetlogAuthError();
      },
    });
    await s.sync("d-clip", "❤️", "add");
    await s.sync("d-clip", "❤️", "remove");
    expect(n).toBe(1);
    expect(s.notices).toEqual([
      "Could not add the reaction ❤️ on setlog (HTTP 500).",
      "Could not remove the reaction ❤️ on setlog (setlog token has expired).",
    ]);
  });
});

describe("createIncomingReactionHandler（setlog → Discord DM Components V2 リアクション表示）", () => {
  it("ユーザー問わず付与者名を解決して Components V2 表示を更新し、解除時は残存者のみ表示・全解除時は空配列を渡す", async () => {
    const store = openState(":memory:");
    const b = store.activateBinding(
      {
        botId: "bot-1",
        ownerUserId: "owner-1",
        setlogAccountId: "u-me",
        conversationId: "conv-clip",
        chatConversationId: "conv-chat",
      },
      "dm-1",
      1000,
    );
    store.recordProcessed({
      messageId: "m-friend",
      conversationId: "conv-clip",
      kind: "clip",
      timestamp: 1100,
      result: "posted",
      discordMessageId: "d-friend",
      dmChannelId: "dm-1",
      bindingId: b.bindingId,
      setlogAccountId: "u-me",
    });
    store.claimSendExecution({
      discordMessageId: "d-mine",
      bindingId: b.bindingId,
      ownerUserId: "owner-1",
      dmChannelId: "dm-1",
      conversationId: "conv-chat",
      parts: ["text"],
    });
    store.markPartPending("d-mine", 0);
    store.recordPartSucceeded({
      discordMessageId: "d-mine",
      partIndex: 0,
      setlogMessageId: "m-mine",
      conversationId: "conv-chat",
      dmChannelId: "dm-1",
      bindingId: b.bindingId,
    });

    const updates: { discordMessageId: string; reactions: { emoji: string; names: string[] }[]; accentColor?: number }[] = [];
    const profiles: Record<string, { name: string; color?: number }> = {
      "u-friend-1": { name: "はる", color: 0x65ea7b },
      "u-friend-2": { name: "たろう", color: 0x3366ff },
    };

    const handle = createIncomingReactionHandler({
      myUserId: "u-me",
      conversationIds: ["conv-clip", "conv-chat"],
      lookupDiscordMessage: (id, convId) =>
        store.lookupDiscordMessage(id, { bindingId: b.bindingId, dmChannelId: "dm-1", conversationId: convId }),
      recordReaction: (messageId, emoji, reactorKey) =>
        store.recordIncomingReaction({ bindingId: b.bindingId, messageId, emoji, reactorKey }),
      removeReaction: (messageId, emoji, reactorKey) =>
        store.removeIncomingReaction({ bindingId: b.bindingId, messageId, emoji, reactorKey }),
      listReactions: (messageId) => store.listIncomingReactions(b.bindingId, messageId),
      profile: async (id) => profiles[id],
      updateDmReactions: async (p) => {
        updates.push({ discordMessageId: p.discordMessageId, reactions: p.reactions, accentColor: p.accentColor });
      },
      isActive: () => true,
    });

    // ユーザー1（はる）と自分（u-me）が同じ 😂 を付ける
    await handle({ action: "add", messageId: "m-mine", emoji: "😂", userId: "u-friend-1" });
    await handle({ action: "add", messageId: "m-mine", emoji: "😂", userId: "u-me" });
    // はるだけ外す → 自分だけ残る
    await handle({ action: "remove", messageId: "m-mine", emoji: "😂", userId: "u-friend-1" });
    // 自分も外す → 空配列
    await handle({ action: "remove", messageId: "m-mine", emoji: "😂", userId: "u-me" });
    // 友達のクリップ投稿へのリアクション
    await handle({ action: "add", conversationId: "conv-clip", messageId: "m-friend", emoji: "🔥", userId: "u-friend-2" });
    // 対象外会話・未知メッセージは無視
    await handle({ action: "add", conversationId: "other-conv", messageId: "m-friend", emoji: "🔥", userId: "u-friend-2" });
    await handle({ action: "add", conversationId: "conv-chat", messageId: "unknown-msg", emoji: "🔥", userId: "u-friend-2" });

    expect(updates).toEqual([
      { discordMessageId: "d-mine", reactions: [{ emoji: "😂", names: ["はる"] }], accentColor: 0x65ea7b },
      { discordMessageId: "d-mine", reactions: [{ emoji: "😂", names: ["はる", "自分"] }], accentColor: 0x65ea7b },
      { discordMessageId: "d-mine", reactions: [{ emoji: "😂", names: ["自分"] }], accentColor: undefined },
      { discordMessageId: "d-mine", reactions: [], accentColor: undefined },
      { discordMessageId: "d-friend", reactions: [{ emoji: "🔥", names: ["たろう"] }], accentColor: 0x3366ff },
    ]);
    store.close();
  });

  it("DmBlockedError（50007 / 50278）発生時は onDmBlocked を呼ぶ", async () => {
    const blocked: number[] = [];
    const handle = createIncomingReactionHandler({
      myUserId: "u-me",
      conversationIds: ["conv-1"],
      lookupDiscordMessage: () => ({ status: "current", discordMessageId: "d-1", conversationId: "conv-1" }),
      recordReaction: () => 1,
      removeReaction: () => 0,
      listReactions: () => [{ emoji: "👍", reactorKey: "u-1", updatedAt: 1 }],
      profile: async () => ({ name: "はる" }),
      updateDmReactions: async () => {
        throw new DmBlockedError(50007);
      },
      isActive: () => true,
      onDmBlocked: (code) => blocked.push(code),
    });
    await handle({ action: "add", conversationId: "conv-1", messageId: "m-1", emoji: "👍", userId: "u-1" });
    expect(blocked).toEqual([50007]);
  });
});
