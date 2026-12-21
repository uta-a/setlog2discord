/**
 * Bot の設定（Discord DM 専用設計 §3）。
 *
 * - 秘密（トークン）は環境変数から読む
 * - 本人の Discord ユーザー ID と、1 件の setlog グループ定義を bot.config.json から読む
 * - ルートおよび groups 各要素は厳格に検証し、旧サーバー版キーや未知キーは接続前に拒否する
 *
 * エラーメッセージには値（特にトークン）を出さず、項目名と移行案内だけをまとめて出す。
 */
import { z } from "zod";

const Snowflake = z.string().regex(/^\d{17,20}$/, "Discord の ID（数字 17〜20 桁）ではない");
const NonEmptyString = z.string().refine((s) => s.trim().length > 0, "空にできない");

const LEGACY_KEYS = new Map<string, string>([
  ["mode", "DM専用構成のため mode は不要です。削除してください"],
  ["guildId", "DM専用構成に移行したため guildId は不要です。削除してください"],
  ["statusChannelId", "DM専用構成に移行したため statusChannelId は不要です。削除してください"],
  ["clipsChannelId", "DM専用構成に移行したため clipsChannelId は不要です。削除してください"],
  ["chatChannelId", "DM専用構成に移行したため chatChannelId は不要です。削除してください"],
  ["dmChannelId", "DMチャンネルIDの手入力は不可です。dmChannelId を削除し、起動後に本人のDMで /start を実行してください"],
]);

const GroupSchema = z.strictObject({
  /** 表示用の名前（DM 通知とログに使う） */
  name: NonEmptyString,
  /** setlog のクリップ側（collection）の conversationId */
  conversationId: NonEmptyString,
  /** setlog のチャット側の conversationId。省略時は conversationId で補う */
  chatConversationId: NonEmptyString.optional(),
});

const FileSchema = z.strictObject({
  /** 本人の Discord ユーザー ID。1対1 DM の送受信・コマンド・リアクションはこのユーザーのみ許可 */
  ownerUserId: Snowflake,
  /** 接続先の setlog グループ（DM専用設計では厳密に 1 件） */
  groups: z.array(GroupSchema).length(1, "groups は厳密に 1 件だけ指定してください"),
  /** 投稿を Discord に流さない setlog のユーザー ID（全種類）。省略時は空 */
  ignoredSenderIds: z.array(NonEmptyString).default([]),
});

const EnvSchema = z.object({
  DISCORD_TOKEN: NonEmptyString,
  SETLOG_TOKEN: NonEmptyString,
  SETLOG_USER_ID: NonEmptyString,
  SETLOG_X_API_KEY: NonEmptyString,
});

export type GroupConfig = {
  name: string;
  conversationId: string;
  chatConversationId: string;
};

export type BotConfig = {
  ownerUserId: string;
  groups: [GroupConfig];
  /** 単一グループへの参照（groups[0] と同一）。 */
  group: GroupConfig;
  ignoredSenderIds: string[];
  discordToken: string;
  setlog: { token: string; userId: string; apiKey: string };
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function sanitizeKey(key: string): string {
  return key.replace(/[\p{Cc}\u2028\u2029]/gu, "?").slice(0, 64);
}

function findLegacyKeyProblems(json: unknown): { lines: string[]; legacyPaths: Set<string> } {
  const lines: string[] = [];
  const legacyPaths = new Set<string>();
  if (!json || typeof json !== "object" || Array.isArray(json)) return { lines, legacyPaths };
  const root = json as Record<string, unknown>;
  for (const [key, guide] of LEGACY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(root, key)) {
      lines.push(`- ${key}: ${guide}`);
      legacyPaths.add(key);
    }
  }
  if (Array.isArray(root.groups)) {
    root.groups.forEach((item, idx) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return;
      const groupObj = item as Record<string, unknown>;
      for (const [key, guide] of LEGACY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(groupObj, key)) {
          const full = `groups.${idx}.${key}`;
          lines.push(`- ${full}: ${guide}`);
          legacyPaths.add(full);
        }
      }
    });
  }
  return { lines, legacyPaths };
}

function describeIssues(error: z.ZodError, skipPaths: Set<string>): string[] {
  const lines: string[] = [];
  for (const i of error.issues) {
    const path = i.path.join(".") || "(root)";
    if (i.code === "unrecognized_keys") {
      const keys = ((i as { keys?: string[] }).keys ?? []).filter((k) => {
        const full = i.path.length > 0 ? `${path}.${k}` : k;
        return !skipPaths.has(full);
      });
      if (keys.length === 0) continue;
      const prefix = i.path.length > 0 ? `${path}.` : "";
      lines.push(`- ${keys.map((k) => `${prefix}${sanitizeKey(k)}`).join(", ")}: 未定義の項目は指定できません`);
      continue;
    }
    lines.push(`- ${path}: ${i.message}`);
  }
  return lines;
}

/** 設定ファイルの中身と環境変数から BotConfig を組む。 */
export function loadConfig(env: Record<string, string | undefined>, fileText: string): BotConfig {
  let json: unknown;
  try {
    json = JSON.parse(fileText);
  } catch {
    throw new ConfigError("bot.config.json が JSON として読めない");
  }
  const legacy = findLegacyKeyProblems(json);
  const file = FileSchema.safeParse(json);
  const fileLines = [...legacy.lines, ...(file.success ? [] : describeIssues(file.error, legacy.legacyPaths))];
  if (fileLines.length > 0) {
    throw new ConfigError(`bot.config.json が不正:\n${fileLines.join("\n")}`);
  }
  if (!file.success) {
    throw new ConfigError("bot.config.json が不正");
  }

  const envParsed = EnvSchema.safeParse(env);
  if (!envParsed.success) {
    const envLines = describeIssues(envParsed.error, new Set());
    throw new ConfigError(`環境変数が不正:\n${envLines.join("\n")}`);
  }

  const rawGroup = file.data.groups[0];
  const group: GroupConfig = {
    name: rawGroup.name,
    conversationId: rawGroup.conversationId,
    chatConversationId: rawGroup.chatConversationId ?? rawGroup.conversationId,
  };

  const e = envParsed.data;
  return {
    ownerUserId: file.data.ownerUserId,
    groups: [group],
    group,
    ignoredSenderIds: file.data.ignoredSenderIds,
    discordToken: e.DISCORD_TOKEN,
    setlog: { token: e.SETLOG_TOKEN, userId: e.SETLOG_USER_ID, apiKey: e.SETLOG_X_API_KEY },
  };
}
