import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config";

const file = {
  ownerUserId: "100000000000000002",
  groups: [
    {
      name: "いつものメンバー",
      conversationId: "conv-1",
    },
  ],
  ignoredSenderIds: [],
};

const env = {
  DISCORD_TOKEN: "secret-token-value",
  SETLOG_TOKEN: "setlog-secret",
  SETLOG_USER_ID: "u-me",
  SETLOG_X_API_KEY: "api-key-secret",
};

describe("loadConfig（DM専用設計 §3 / R4）", () => {
  it("正常な 1 件設定を読み、chatConversationId 省略時は conversationId で補う", () => {
    const c = loadConfig(env, JSON.stringify(file));
    expect(c.ownerUserId).toBe("100000000000000002");
    expect(c.groups).toHaveLength(1);
    expect(c.group).toEqual({
      name: "いつものメンバー",
      conversationId: "conv-1",
      chatConversationId: "conv-1",
    });
    expect(c.ignoredSenderIds).toEqual([]);
    expect(c.discordToken).toBe("secret-token-value");
  });

  it("chatConversationId を明示すればそれを使う", () => {
    const f = {
      ...file,
      groups: [{ name: "いつものメンバー", conversationId: "conv-clip", chatConversationId: "conv-chat" }],
    };
    const c = loadConfig(env, JSON.stringify(f));
    expect(c.group.conversationId).toBe("conv-clip");
    expect(c.group.chatConversationId).toBe("conv-chat");
  });

  it("ignoredSenderIds は省略すると空配列、指定すればそれを使う", () => {
    const { ignoredSenderIds: _omit, ...withoutIgnored } = file;
    expect(loadConfig(env, JSON.stringify(withoutIgnored)).ignoredSenderIds).toEqual([]);
    expect(loadConfig(env, JSON.stringify({ ...file, ignoredSenderIds: ["u-x", "u-y"] })).ignoredSenderIds).toEqual([
      "u-x",
      "u-y",
    ]);
    expect(() => loadConfig(env, JSON.stringify({ ...file, ignoredSenderIds: [""] }))).toThrow(/ignoredSenderIds/);
  });

  it("旧設定キー（mode・guildId・statusChannelId・clipsChannelId・chatChannelId・dmChannelId）はルートでも移行案内付きで拒否する", () => {
    for (const key of ["mode", "guildId", "statusChannelId", "clipsChannelId", "chatChannelId", "dmChannelId"] as const) {
      const bad = { ...file, [key]: "100000000000000099" };
      try {
        loadConfig(env, JSON.stringify(bad));
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        expect(String(e)).toContain(key);
        expect(String(e)).toMatch(/DM専用|DMチャンネルID/);
        expect(String(e)).not.toContain("100000000000000099");
        expect(String(e)).not.toContain("secret-token-value");
      }
    }
  });

  it("groups 入れ子だけの旧キーも拒否し、旧キーと未知キーの混在はまとめて報告する", () => {
    const bad = {
      ...file,
      guildId: "100000000000000099",
      unknownRoot: "secret-val",
      groups: [{ ...file.groups[0], clipsChannelId: "100000000000000088", unknownGroup: "secret-val2" }],
    };
    try {
      loadConfig(env, JSON.stringify(bad));
      expect.unreachable();
    } catch (e) {
      const s = String(e);
      expect(s).toContain("guildId");
      expect(s).toContain("groups.0.clipsChannelId");
      expect(s).toContain("unknownRoot");
      expect(s).toContain("groups.0.unknownGroup");
      expect(s).not.toContain("secret-val");
      expect(s).not.toContain("100000000000000088");
    }
  });

  it("groups が 0 件・複数件・非配列・null、chatConversationId が空白/null の場合は拒否する", () => {
    expect(() => loadConfig(env, JSON.stringify({ ...file, groups: [] }))).toThrow(/groups/);
    expect(() =>
      loadConfig(env, JSON.stringify({ ...file, groups: [file.groups[0], { name: "別", conversationId: "conv-2" }] })),
    ).toThrow(/groups/);
    expect(() => loadConfig(env, JSON.stringify({ ...file, groups: "not-array" }))).toThrow(/groups/);
    expect(() => loadConfig(env, JSON.stringify({ ...file, groups: [null] }))).toThrow(/groups/);
    expect(() =>
      loadConfig(env, JSON.stringify({ ...file, groups: [{ ...file.groups[0], chatConversationId: "   " }] })),
    ).toThrow(/chatConversationId/);
    expect(() =>
      loadConfig(env, JSON.stringify({ ...file, groups: [{ ...file.groups[0], chatConversationId: null }] })),
    ).toThrow(/chatConversationId/);
  });

  it("ownerUserId の型・形式不正や空白のみの環境変数で失敗し、トークン値を出さない", () => {
    try {
      loadConfig(env, JSON.stringify({ ...file, ownerUserId: 12345678901234567 }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect(String(e)).toMatch(/ownerUserId/);
      expect(String(e)).not.toMatch(/secret-token-value/);
    }
    expect(() => loadConfig({ ...env, SETLOG_USER_ID: "   " }, JSON.stringify(file))).toThrow(/SETLOG_USER_ID/);
    expect(() => loadConfig(env, "{")).toThrow(ConfigError);
  });
});
