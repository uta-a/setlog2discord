import { describe, expect, it } from "vitest";
import { SetlogClient, SetlogSchemaError } from "../lib/setlog/client";
import type { GroupConfig } from "./config";
import { BACKFILL_LIMIT, createIngest, type IncomingMessage, type IngestOptions } from "./ingest";
import { openState } from "./state";

const group: GroupConfig = {
  name: "いつものメンバー",
  conversationId: "conv-1",
  chatConversationId: "conv-1",
};

const START = 1_000_000_000_000;
const HOUR = 60 * 60 * 1000;

function msg(id: string, over: Record<string, unknown> = {}) {
  return {
    messageId: id,
    conversationId: "conv-1",
    senderId: "u-friend",
    contentType: "text/plain",
    type: "chat",
    timestamp: START + 1000,
    ...over,
  };
}
const frame = (data: unknown) => JSON.stringify({ action: "newMessage", data });

function setup(over: Partial<IngestOptions> = {}) {
  const store = openState(":memory:");
  const seen: IncomingMessage[] = [];
  const notes: string[] = [];
  const rest: unknown[] = [];
  const ingest = createIngest({
    store,
    myUserId: "u-me",
    groups: [group],
    dmChannelId: "dm-1",
    bindingId: "bind-1",
    handler: async (m) => {
      seen.push(m);
      return { result: "posted", discordMessageId: `d-${m.message.messageId}` };
    },
    notify: async (t) => {
      notes.push(t);
    },
    fetchMessages: async () => rest,
    startedAt: START,
    now: () => START + 10 * HOUR,
    ...over,
  });
  return { store, seen, notes, rest, ingest };
}

describe("移行と補完（§5 / R2・H-06〜H-10・M-08〜M-10）", () => {
  it("未有効時（isActive=false）は処理せずカーソルも監視開始も進めない", async () => {
    const { ingest, seen, rest, store } = setup({ isActive: () => false });
    rest.push(msg("m-rest", { timestamp: START + 2000 }));
    ingest.onFrame(frame(msg("m-ws", { timestamp: START + 1000 })));
    await ingest.backfill();
    await ingest.idle();
    expect(seen).toEqual([]);
    expect(store.getCursor("conv-1", "u-me")).toBeNull();
    expect(store.watchStart("conv-1", "u-me")).toBeNull();
  });

  it("新規会話では WS 先行後や 2 回目以降の補完でも BOT_MIGRATION_SINCE が遡及適用されない（H-06 / DS-Crit-3）", async () => {
    const store = openState(":memory:");
    const migrationSince = START - 10 * HOUR;
    const { ingest, seen, rest } = setup({
      store,
      startedAt: START,
      migrationSince,
    });
    // WS が初回 backfill より先に 1 件処理
    ingest.onFrame(frame(msg("ws-first", { timestamp: START + 500 })));
    await ingest.idle();
    expect(store.getBackfillState("conv-1", "u-me")?.migrationStatus).toBe("not_applicable");

    rest.push(msg("ancient-msg", { timestamp: START - 5 * HOUR }), msg("new-msg", { timestamp: START + 1000 }));
    await ingest.backfill();
    await ingest.backfill(); // 2 回目でも適用されない
    await ingest.idle();
    expect(seen.map((m) => m.message.messageId)).toEqual(["ws-first", "new-msg"]);
  });

  it("移行完了後の再補完や再起動で同じ BOT_MIGRATION_SINCE が再適用されない（H-07）", async () => {
    const store = openState(":memory:");
    const migrationSince = START - 2 * HOUR;
    store.ensureWatchStart("conv-1", START - 48 * HOUR);
    store.recordProcessed({
      messageId: "old-clip",
      conversationId: "conv-1",
      kind: "clip",
      timestamp: START - 3 * HOUR,
      result: "posted",
      discordMessageId: "d-old",
    });

    const first = setup({ store, startedAt: START, migrationSince, legacyOwnerAccountId: "u-me" });
    first.rest.push(msg("during-mig", { timestamp: migrationSince + 500 }));
    await first.ingest.backfill();
    await first.ingest.idle();
    expect(first.seen.map((m) => m.message.messageId)).toEqual(["during-mig"]);
    expect(store.getBackfillState("conv-1", "u-me")?.migrationStatus).toBe("completed");

    // 同じ BOT_MIGRATION_SINCE を持ったまま再起動・再補完しても completed のまま再取得しない
    const second = setup({
      store,
      startedAt: START + 48 * HOUR,
      now: () => START + 48 * HOUR,
      migrationSince,
      legacyOwnerAccountId: "u-me",
    });
    second.rest.push(msg("old-again", { timestamp: migrationSince + 100 }));
    await second.ingest.backfill();
    await second.ingest.idle();
    expect(second.seen).toEqual([]);
    expect(store.getBackfillState("conv-1", "u-me")?.migrationStatus).toBe("completed");
  });

  it("実測 API（beforeTimestamp <=）で 40 件超・ページ境界同時刻タイを漏れなく補完する（M-09）", async () => {
    const store = openState(":memory:");
    const migrationSince = START - 100_000;
    store.ensureWatchStart("conv-1", migrationSince - 100_000);

    const all: Record<string, unknown>[] = [];
    for (let i = 0; i < 65; i++) {
      const tsOffset = i === 40 ? 39 : i; // 境界で同時刻タイ
      const timestamp = START + 50_000 - tsOffset * 2_000;
      all.push(msg(`m-${String(i).padStart(2, "0")}`, { timestamp }));
    }
    const fetchCalls: number[] = [];
    const { ingest, seen, notes } = setup({
      store,
      startedAt: START,
      migrationSince,
      legacyOwnerAccountId: "u-me",
      now: () => START + 100_000,
      fetchMessages: async (_conv, o) => {
        fetchCalls.push(o.beforeTimestamp);
        // 実測どおり包含（<= beforeTimestamp）で返す
        return all.filter((m) => (m.timestamp as number) <= o.beforeTimestamp).slice(0, o.limit);
      },
    });
    await ingest.backfill();
    await ingest.idle();

    expect(fetchCalls.length).toBeGreaterThanOrEqual(2);
    expect(notes).toEqual([]);
    expect(seen.map((m) => m.message.messageId)).toContain("m-39");
    expect(seen.map((m) => m.message.messageId)).toContain("m-40");
    expect(store.getBackfillState("conv-1", "u-me")?.incompleteClipSince).toBeNull();
    expect(store.getBackfillState("conv-1", "u-me")?.incompleteTextSince).toBeNull();
  });

  it("途中ページ取得失敗でもページ 1 の新着は処理しつつ未完了を記録して DM 警告する（M-08 / DS-High-6）", async () => {
    const store = openState(":memory:");
    const migrationSince = START - 100_000;
    store.ensureWatchStart("conv-1", migrationSince);

    const page1 = Array.from({ length: BACKFILL_LIMIT }, (_, i) =>
      msg(`p1-${i}`, { timestamp: START + 50_000 - i * 1000 }),
    );
    let call = 0;
    const { ingest, seen, notes } = setup({
      store,
      startedAt: START,
      migrationSince,
      legacyOwnerAccountId: "u-me",
      now: () => START + 60_000,
      fetchMessages: async () => {
        call++;
        if (call === 1) return page1;
        throw new Error("HTTP 503");
      },
    });
    await ingest.backfill();
    await ingest.idle();

    expect(seen).toHaveLength(BACKFILL_LIMIT);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/補完が完了しませんでした/);
    expect(store.getBackfillState("conv-1", "u-me")?.incompleteClipSince).toBe(migrationSince);
    expect(store.getBackfillState("conv-1", "u-me")?.incompleteTextSince).toBe(migrationSince);
  });

  it("補完再試行でクリップ下限（24時間前）がテキスト下限（移行開始点）を侵食しない（H-05）", async () => {
    const store = openState(":memory:");
    const clipCursor = START - 1 * HOUR;
    const migrationSince = START - 2 * HOUR;
    store.ensureWatchStart("conv-1", START - 48 * HOUR);
    store.recordProcessed({
      messageId: "c0",
      conversationId: "conv-1",
      kind: "clip",
      timestamp: clipCursor,
      result: "posted",
    });

    // 1 回目は失敗させる → incompleteClipSince = clipCursor - 24h, incompleteTextSince = migrationSince
    let shouldFail = true;
    const { ingest, seen } = setup({
      store,
      startedAt: START,
      migrationSince,
      legacyOwnerAccountId: "u-me",
      fetchMessages: async () => {
        if (shouldFail) throw new Error("HTTP 503");
        return [
          msg("old-text-10h", { timestamp: START - 10 * HOUR }),
          msg("old-clip-10h", { timestamp: START - 10 * HOUR, contentType: "video/mp4", type: "collection" }),
          msg("mig-text", { timestamp: migrationSince + 500 }),
        ];
      },
    });
    await ingest.backfill();
    const st = store.getBackfillState("conv-1", "u-me")!;
    expect(st.incompleteClipSince).toBe(clipCursor - 24 * HOUR);
    expect(st.incompleteTextSince).toBe(migrationSince);

    // 2 回目成功：10 時間前のクリップは流すが、10 時間前のテキストは移行対象外なので流さない
    shouldFail = false;
    await ingest.backfill();
    await ingest.idle();
    expect(seen.map((m) => m.message.messageId)).toEqual(["old-clip-10h", "mig-text"]);
  });

  it("補完開始直後に WS でカーソルが前進して途中で中断しても、固定した未完了範囲が SQLite に残る（H-09）", async () => {
    const store = openState(":memory:");
    const migrationSince = START - 3 * HOUR;
    store.ensureWatchStart("conv-1", START - 48 * HOUR);

    let active = true;
    const { ingest } = setup({
      store,
      startedAt: START,
      migrationSince,
      legacyOwnerAccountId: "u-me",
      isActive: () => active,
      fetchMessages: async () => {
        ingest.onFrame(frame(msg("ws-jump", { timestamp: START + 48 * HOUR })));
        await new Promise((r) => setTimeout(r, 10));
        active = false;
        return [];
      },
    });
    await ingest.backfill();
    await ingest.idle();

    expect(store.getCursor("conv-1", "u-me")).toBe(START + 48 * HOUR);
    expect(store.getBackfillState("conv-1", "u-me")?.incompleteTextSince).toBe(migrationSince);
  });

  it("並行 backfill() は single-flight 化され、SetlogClient の success:false 空配列は SetlogSchemaError になる（H-10・M-10）", async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    const { ingest } = setup({
      fetchMessages: async () => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        return [];
      },
    });
    await Promise.all([ingest.backfill(), ingest.backfill(), ingest.backfill()]);
    expect(maxConcurrent).toBe(1);

    const client = new SetlogClient({
      apiKey: "k",
      token: "t",
      minIntervalMs: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: false, messages: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await expect(client.getConversationMessages("conv-1")).rejects.toThrow(SetlogSchemaError);
  });

  it("WebSocket の newReaction / reactionRemoved は同じ会話の newMessage の後で順序どおり onReaction へ渡される", async () => {
    const events: string[] = [];
    const { ingest } = setup({
      handler: async (m) => {
        await new Promise((r) => setTimeout(r, 15));
        events.push(`msg:${m.message.messageId}`);
        return { result: "posted", discordMessageId: `d-${m.message.messageId}` };
      },
      onReaction: async (r) => {
        events.push(`react:${r.action}:${r.messageId}:${r.emoji}`);
      },
    });
    ingest.onFrame(frame(msg("m-seq")));
    ingest.onFrame(
      JSON.stringify({
        action: "newReaction",
        data: { conversationId: "conv-1", messageId: "m-seq", text: "❤️", userId: "u-friend" },
      }),
    );
    ingest.onFrame(
      JSON.stringify({
        action: "reactionRemoved",
        data: { conversationId: "conv-1", messageId: "m-seq", text: "❤️", userId: "u-friend" },
      }),
    );
    await ingest.idle();
    expect(events).toEqual(["msg:m-seq", "react:add:m-seq:❤️", "react:remove:m-seq:❤️"]);
  });
});
