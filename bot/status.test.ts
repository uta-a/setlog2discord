import { describe, expect, it } from "vitest";
import { createDmNotifier } from "./status";

describe("createDmNotifier（§2・§6）", () => {
  it("有効時のみ DM 送信し、dedupeKey の重複を抑止する", async () => {
    let t = 1000;
    const sent: string[] = [];
    const notify = createDmNotifier({
      activeDmChannelId: () => "dm-1",
      sendDm: async (_ch, text) => {
        sent.push(text);
      },
      onDmBlocked: () => {},
      dedupeWindowMs: 10_000,
      now: () => t,
    });

    await notify("down", { dedupeKey: "ws-down" });
    await notify("down again", { dedupeKey: "ws-down" });
    expect(sent).toEqual(["down"]);

    t += 11_000;
    await notify("down later", { dedupeKey: "ws-down" });
    expect(sent).toEqual(["down", "down later"]);
  });

  it("未開始・休止中（activeDmChannelId === null）は送信せずローカルログのみ", async () => {
    const sent: string[] = [];
    const notify = createDmNotifier({
      activeDmChannelId: () => null,
      sendDm: async (_ch, text) => {
        sent.push(text);
      },
      onDmBlocked: () => {},
    });
    await notify("should not send");
    expect(sent).toEqual([]);
  });

  it("50007 / 50278 を検知したら onDmBlocked を呼ぶ", async () => {
    const blocked: number[] = [];
    const notify = createDmNotifier({
      activeDmChannelId: () => "dm-1",
      sendDm: async () => {
        throw Object.assign(new Error("blocked"), { code: 50007 });
      },
      onDmBlocked: (code) => blocked.push(code),
    });
    await notify("hello");
    expect(blocked).toEqual([50007]);
  });
});
