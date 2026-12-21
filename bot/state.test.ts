import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StateTransitionError, openState, type BindingIdentity } from "./state";

const idA: BindingIdentity = {
  botId: "bot-1",
  ownerUserId: "owner-1",
  setlogAccountId: "u-me",
  conversationId: "conv-clip",
  chatConversationId: "conv-chat",
};

describe("状態ストア（DM専用設計 §3・§4・§5）", () => {
  it("旧サーバー版 SQLite を単一トランザクションで移行し、旧行は重複排除だけに使い、別アカウントは継承しない", () => {
    const dir = mkdtempSync(join(tmpdir(), "state-migrate-"));
    try {
      const path = join(dir, "state.sqlite");
      const legacy = new DatabaseSync(path);
      legacy.exec(`
        CREATE TABLE processed_messages (
          message_id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('clip', 'text')),
          timestamp INTEGER NOT NULL,
          discord_message_id TEXT,
          result TEXT NOT NULL CHECK (result IN ('posted', 'skipped', 'failed')),
          processed_at INTEGER NOT NULL
        );
        CREATE TABLE sent_messages (
          discord_message_id TEXT PRIMARY KEY,
          setlog_message_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          sent_at INTEGER NOT NULL
        );
        CREATE TABLE watched_conversations (conversation_id TEXT PRIMARY KEY, since INTEGER NOT NULL);
        CREATE TABLE cursors (conversation_id TEXT PRIMARY KEY, last_timestamp INTEGER NOT NULL);
      `);
      legacy
        .prepare("INSERT INTO processed_messages VALUES ('m-old', 'conv-chat', 'text', 1000, 'd-old', 'posted', 1000)")
        .run();
      legacy.prepare("INSERT INTO sent_messages VALUES ('d-old-mine', 'm-old-mine', 'conv-chat', 1000)").run();
      legacy.prepare("INSERT INTO cursors VALUES ('conv-chat', 1000)").run();
      legacy.prepare("INSERT INTO watched_conversations VALUES ('conv-chat', 500)").run();
      legacy.close();

      const s = openState(path);
      const b = s.activateBinding(idA, "dm-1", 5000);
      const chatScope = { bindingId: b.bindingId, dmChannelId: "dm-1", conversationId: "conv-chat" };
      const clipScope = { bindingId: b.bindingId, dmChannelId: "dm-1", conversationId: "conv-clip" };

      expect(s.isProcessed("m-old")).toBe(true);
      expect(s.setlogMessageOf("d-old", chatScope)).toBeUndefined();
      expect(s.postedMessageOf("d-old", chatScope)).toBeUndefined();
      // 同一会話なら legacy 判定、別会話では none（H-12）
      expect(s.lookupDiscordMessage("m-old", chatScope)).toEqual({ status: "legacy" });
      expect(s.lookupDiscordMessage("m-old", clipScope)).toEqual({ status: "none" });

      // 帰属証明なしのアカウント（u-stranger）は旧履歴を勝手に継承できない（H-04）
      const migUnproved = s.prepareConversationMigration("conv-chat", "u-stranger", { migrationSince: 800 }, 5000);
      expect(migUnproved.migrationStatus).toBe("not_applicable");
      expect(s.getCursor("conv-chat", "u-stranger")).toBeNull();
      expect(s.watchStart("conv-chat", "u-stranger")).toBeNull();

      // 明示的な帰属証明（legacyOwnerAccountId === u-me）があるアカウントのみ旧履歴と移行範囲を継承する
      const migA = s.prepareConversationMigration(
        "conv-chat",
        "u-me",
        { migrationSince: 800, legacyOwnerAccountId: "u-me" },
        5000,
      );
      expect(migA.migrationStatus).toBe("pending");
      expect(s.getCursor("conv-chat", "u-me")).toBe(1000);

      // 一度 u-me に帰属された後は、別アカウントが legacyOwnerAccountId を名乗っても継承できない
      const migB = s.prepareConversationMigration(
        "conv-chat",
        "u-other",
        { migrationSince: 800, legacyOwnerAccountId: "u-other" },
        5000,
      );
      expect(migB.migrationStatus).toBe("not_applicable");
      expect(s.getCursor("conv-chat", "u-other")).toBeNull();
      expect(s.watchStart("conv-chat", "u-other")).toBeNull();
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lookupDiscordMessage は現在の接続・DM・会話 ID のすべてが一致するときだけ current を返す（H-12）", () => {
    const s = openState(":memory:");
    const b = s.activateBinding(idA, "dm-1", 1000);
    s.recordProcessed({
      messageId: "m-clip-1",
      conversationId: "conv-clip",
      kind: "clip",
      timestamp: 1100,
      result: "posted",
      discordMessageId: "d-clip-1",
      dmChannelId: "dm-1",
      bindingId: b.bindingId,
      setlogAccountId: "u-me",
    });

    expect(s.lookupDiscordMessage("m-clip-1", { bindingId: b.bindingId, dmChannelId: "dm-1", conversationId: "conv-clip" })).toEqual({
      status: "current",
      discordMessageId: "d-clip-1",
      conversationId: "conv-clip",
    });
    // 別会話（conv-chat）からは引けない
    expect(s.lookupDiscordMessage("m-clip-1", { bindingId: b.bindingId, dmChannelId: "dm-1", conversationId: "conv-chat" })).toEqual({
      status: "none",
    });
    s.close();
  });

  it("状態遷移制約（queued→pending→succeeded）を厳格に検証し、不正遷移や重複を拒否する（M-11）", () => {
    const s = openState(":memory:");
    const b = s.activateBinding(idA, "dm-1", 1000);
    expect(
      s.claimSendExecution({
        discordMessageId: "d-100",
        bindingId: b.bindingId,
        ownerUserId: idA.ownerUserId,
        dmChannelId: "dm-1",
        conversationId: idA.chatConversationId,
        parts: ["text", "image"],
      }),
    ).toBe(true);

    // pending を経由せずに succeeded にすると拒否され、sent_messages にも入らない
    expect(() =>
      s.recordPartSucceeded({
        discordMessageId: "d-100",
        partIndex: 0,
        setlogMessageId: "m-1",
        conversationId: idA.chatConversationId,
        dmChannelId: "dm-1",
        bindingId: b.bindingId,
      }),
    ).toThrow(StateTransitionError);
    expect(s.setlogMessageOf("d-100", { bindingId: b.bindingId, dmChannelId: "dm-1" })).toBeUndefined();

    // 正しい遷移：queued -> pending -> succeeded
    s.markPartPending("d-100", 0);
    expect(() => s.markPartPending("d-100", 0)).toThrow(StateTransitionError);
    s.recordPartSucceeded({
      discordMessageId: "d-100",
      partIndex: 0,
      setlogMessageId: "m-1",
      conversationId: idA.chatConversationId,
      dmChannelId: "dm-1",
      bindingId: b.bindingId,
    });
    // 同じ setlogMessageId での冪等再記録は許容されるが、別 ID での上書きは拒否される
    s.recordPartSucceeded({
      discordMessageId: "d-100",
      partIndex: 0,
      setlogMessageId: "m-1",
      conversationId: idA.chatConversationId,
      dmChannelId: "dm-1",
      bindingId: b.bindingId,
    });
    expect(() =>
      s.recordPartSucceeded({
        discordMessageId: "d-100",
        partIndex: 0,
        setlogMessageId: "m-other",
        conversationId: idA.chatConversationId,
        dmChannelId: "dm-1",
        bindingId: b.bindingId,
      }),
    ).toThrow(StateTransitionError);
    s.close();
  });

  it("実ファイル SQLite で強制終了→再オープン後も pending→unknown、queued→skipped へ正しくリカバリされる（R1）", () => {
    const dir = mkdtempSync(join(tmpdir(), "state-crash-"));
    try {
      const path = join(dir, "state.sqlite");
      const s1 = openState(path);
      const b1 = s1.activateBinding(idA, "dm-1", 1000);
      s1.claimSendExecution({
        discordMessageId: "d-crash",
        bindingId: b1.bindingId,
        ownerUserId: idA.ownerUserId,
        dmChannelId: "dm-1",
        conversationId: idA.chatConversationId,
        parts: ["text", "image", "image"],
      });
      s1.markPartPending("d-crash", 0);
      s1.recordPartSucceeded({
        discordMessageId: "d-crash",
        partIndex: 0,
        setlogMessageId: "m-ok",
        conversationId: idA.chatConversationId,
        dmChannelId: "dm-1",
        bindingId: b1.bindingId,
      });
      s1.markPartPending("d-crash", 1);
      s1.close();

      const s2 = openState(path);
      expect(s2.recoverInterruptedSends(2000)).toBe(1);
      const exec = s2.getSendExecution("d-crash")!;
      expect(exec.status).toBe("unknown");
      expect(exec.notified).toBe(false);
      expect(exec.parts.map((p) => p.status)).toEqual(["succeeded", "unknown", "skipped"]);

      // chatConversationId 変更で新 bindingId が発行され、旧未通知は返らない
      const { binding: b2 } = s2.reconcileBinding({ ...idA, chatConversationId: "conv-chat-2" }, 3000);
      expect(b2.status).toBe("unbound");
      expect(b2.bindingId).not.toBe(b1.bindingId);
      expect(
        s2.pendingSendNotifications({ bindingId: b2.bindingId, ownerUserId: idA.ownerUserId, dmChannelId: "dm-1" }),
      ).toHaveLength(0);
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
