import { describe, expect, it } from "vitest";
import { SetlogAuthError, SetlogHttpError } from "../lib/setlog/client";
import { createReactionSync, type ReactionSyncDeps } from "./reactions";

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
