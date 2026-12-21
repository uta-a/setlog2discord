/**
 * DM 専用の入力・コマンド・リアクション判定（Discord DM 専用設計 §2・§3・§4・§6）。
 *
 * - サーバー権限確認・自動退出は持たない
 * - guildId == null だけで許可しない。必ず ChannelType.DM かつ 1 対 1 DM の相手（recipientId）が ownerUserId であることを検証する
 * - 他人・グループ DM・サーバー・Bot・Webhook・システム・コマンド応答は黙って無視し、グループ情報を返さない
 * - 返信メッセージで参照先が欠落・別チャンネル・不明種別なら、通常送信に読み替えず全体拒否する
 */
import { ChannelType, MessageReferenceType, MessageType } from "discord.js";

export type BindingSnapshot = {
  bindingId: string;
  status: "unbound" | "active" | "paused";
  dmChannelId: string | null;
  activatedAt: number | null;
};

/** Discord の DM 送信不可エラー（50007: 受信拒否等、50278: 共通サーバーなし等）を判定する。 */
export function dmDeliveryBlockedCode(err: unknown): 50007 | 50278 | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: unknown }).code;
  if (code === 50007 || code === 50278) return code;
  return null;
}

/** 本人との 1 対 1 DM チャンネルか。guildId == null だけでは許可しない。 */
export function isOwnerDmChannel(
  ch: { guildId: string | null; channelType: ChannelType | null; recipientId: string | null },
  ownerUserId: string,
): boolean {
  return ch.guildId === null && ch.channelType === ChannelType.DM && ch.recipientId === ownerUserId;
}

/**
 * `/start`・`/reconnect` を使えるか。
 * 本人の 1 対 1 Bot DM のみ許可。サーバー側からの旧コマンド呼び出し・グループ DM・他人を拒否する。
 */
export function canUseDmCommand(
  who: {
    userId: string;
    guildId: string | null;
    channelId: string | null;
    channelType: ChannelType | null;
    recipientId: string | null;
  },
  ownerUserId: string,
): boolean {
  if (who.userId !== ownerUserId) return false;
  if (!who.channelId) return false;
  return isOwnerDmChannel(who, ownerUserId);
}

export type IncomingDmMessageInput = {
  guildId: string | null;
  channelId: string;
  channelType: ChannelType | null;
  recipientId: string | null;
  authorId: string;
  isBot: boolean;
  isWebhook: boolean;
  isSystem: boolean;
  isInteraction: boolean;
  messageType: MessageType;
  hasReference?: boolean;
  referenceType?: MessageReferenceType | number | null;
  referenceMessageId?: string | null;
  referenceChannelId?: string | null;
  referenceGuildId?: string | null;
  hasMessageSnapshots?: boolean;
  hasStickers?: boolean;
  createdTimestamp: number;
};

export type IncomingDmDecision =
  | { action: "ignore" }
  | { action: "ignore_paused" }
  | { action: "reject_unbound" }
  | { action: "reject_invalid"; reason: string }
  | { action: "send"; replyToDiscordId?: string };

/**
 * `MessageCreate` イベントを分類する。
 */
export function classifyIncomingDmMessage(
  m: IncomingDmMessageInput,
  ownerUserId: string,
  binding: BindingSnapshot | null,
): IncomingDmDecision {
  if (m.isBot || m.isWebhook || m.isSystem || m.isInteraction) return { action: "ignore" };
  if (!isOwnerDmChannel({ guildId: m.guildId, channelType: m.channelType, recipientId: m.recipientId }, ownerUserId)) {
    return { action: "ignore" };
  }
  if (m.authorId !== ownerUserId) return { action: "ignore" };

  if (!binding || binding.status === "unbound") {
    return { action: "reject_unbound" };
  }
  if (binding.status === "paused") {
    return { action: "ignore_paused" };
  }
  if (!binding.dmChannelId || binding.dmChannelId !== m.channelId) {
    return { action: "reject_unbound" };
  }
  if (binding.activatedAt !== null && m.createdTimestamp < binding.activatedAt) {
    return { action: "ignore" };
  }

  // 転送メッセージは常に拒否
  if (m.referenceType === MessageReferenceType.Forward || m.hasMessageSnapshots) {
    return { action: "reject_invalid", reason: "転送メッセージは送信できません" };
  }
  if (m.hasStickers) {
    return { action: "reject_invalid", reason: "スタンプは送信できません（テキスト・画像・動画のみ送信できます）" };
  }
  if (m.messageType !== MessageType.Default && m.messageType !== MessageType.Reply) {
    return { action: "reject_invalid", reason: "この種類のメッセージは送信できません" };
  }

  const hasAnyRef =
    Boolean(m.hasReference) ||
    m.referenceType !== undefined && m.referenceType !== null ||
    Boolean(m.referenceMessageId) ||
    Boolean(m.referenceChannelId) ||
    Boolean(m.referenceGuildId);

  // 返信種別または参照付きメッセージの厳格検証（無効な返信を新規投稿に読み替えない）
  if (m.messageType === MessageType.Reply || hasAnyRef) {
    // Discord API では message_reference.type が省略された場合は Default (0) を意味する
    if (m.referenceType !== undefined && m.referenceType !== null && m.referenceType !== MessageReferenceType.Default) {
      return { action: "reject_invalid", reason: "この種類の参照メッセージは送信できません" };
    }
    if (!m.referenceMessageId) {
      return { action: "reject_invalid", reason: "返信先のメッセージを特定できません" };
    }
    if (m.referenceGuildId) {
      return { action: "reject_invalid", reason: "別サーバーのメッセージへの返信は送信できません" };
    }
    if (m.referenceChannelId && m.referenceChannelId !== m.channelId) {
      return { action: "reject_invalid", reason: "別の DM またはチャンネルのメッセージへの返信は送信できません" };
    }
    return { action: "send", replyToDiscordId: m.referenceMessageId };
  }

  return { action: "send", replyToDiscordId: undefined };
}

/**
 * DM のリアクションを setlog に同期するなら、その標準絵文字を返す。
 */
export function classifyDmReaction(
  r: {
    guildId: string | null;
    channelId: string;
    channelType: ChannelType | null;
    recipientId: string | null;
    userId: string;
    isBot?: boolean;
    emojiId: string | null;
    emojiName: string | null;
  },
  ownerUserId: string,
  binding: BindingSnapshot | null,
): string | undefined {
  if (!binding || binding.status !== "active" || !binding.dmChannelId) return undefined;
  if (r.isBot) return undefined;
  if (!isOwnerDmChannel({ guildId: r.guildId, channelType: r.channelType, recipientId: r.recipientId }, ownerUserId)) {
    return undefined;
  }
  if (r.channelId !== binding.dmChannelId) return undefined;
  if (r.userId !== ownerUserId) return undefined;
  if (r.emojiId !== null || !r.emojiName) return undefined;
  return r.emojiName;
}
