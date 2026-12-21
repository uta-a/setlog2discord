/**
 * setlog の WebSocket（リアルタイム受信）のフレーム解析（api.md 4.9）。
 *
 * - 接続先は SETLOG_WS_URL。ヘッダーは jwt-key だけで、購読のフレームは送らない
 * - フレームは {"action": "...", "data": {...}}。
 *   - newMessage：メッセージ本体（REST の messages と同じ形）
 *   - newReaction / reactionRemoved：リアクションの追加・解除（フラット形式および reaction 入れ子形式の両方に対応）
 *
 * 失敗の詳細にはキー名だけを入れ、値（本文・ID・絵文字）は入れない。
 */
import { z } from "zod";

export const SETLOG_WS_URL = "wss://ws.newchatapi.com/";

/** close code 4403：アカウントロック。アプリはこれを受けると再接続しない。 */
export const CLOSE_ACCOUNT_LOCKED = 4403;

/** クリップとテキストに共通する項目。余分な項目は残す（後段で使う）。 */
export const MessageHeadSchema = z
  .object({
    messageId: z.string().min(1),
    conversationId: z.string().min(1),
    senderId: z.string().min(1),
    contentType: z.string(),
    type: z.string(),
    timestamp: z.number(),
  })
  .loose();
export type MessageHead = z.infer<typeof MessageHeadSchema>;

export type ReactionEvent = {
  action: "add" | "remove";
  messageId: string;
  conversationId?: string;
  emoji: string;
  userId?: string;
  userName?: string;
  reactionId?: string;
};

const FrameSchema = z.object({ action: z.string().min(1), data: z.unknown() });

export type Frame =
  | { kind: "message"; message: MessageHead }
  | { kind: "reaction"; reaction: ReactionEvent }
  | { kind: "other"; action: string }
  | { kind: "invalid"; action?: string; detail: string };

function issueKeys(error: z.ZodError): string {
  return error.issues.map((i) => i.path.join(".") || "(root)").join(", ");
}

function asNonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function firstString(sources: readonly Record<string, unknown>[], keys: readonly string[]): string | undefined {
  for (const src of sources) {
    for (const k of keys) {
      const val = asNonEmptyString(src[k]);
      if (val !== undefined) return val;
    }
  }
  return undefined;
}

function summarizeObjectKeys(raw: unknown): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return typeof raw;
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const nested = obj.reaction;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const nestedKeys = Object.keys(nested as Record<string, unknown>)
      .sort()
      .map((k) => `reaction.${k}`);
    return [...keys, ...nestedKeys].join(", ");
  }
  return keys.join(", ") || "(empty)";
}

/**
 * newReaction / reactionRemoved の data を解析する。
 * フラット形式（{ messageId, conversationId?, text|emoji, userId|senderId?, id? }）と
 * reaction 入れ子形式（{ messageId?, conversationId?, reaction: { ... } }）の両方を受け付ける。
 */
export function parseReactionEvent(
  action: "newReaction" | "reactionRemoved",
  data: unknown,
): { ok: true; reaction: ReactionEvent } | { ok: false; detail: string } {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, detail: `unexpected reaction payload type: ${typeof data}` };
  }
  const root = data as Record<string, unknown>;
  const nested =
    root.reaction && typeof root.reaction === "object" && !Array.isArray(root.reaction)
      ? (root.reaction as Record<string, unknown>)
      : null;
  const sources = nested ? [root, nested] : [root];

  const messageId = firstString(sources, ["messageId", "msgId"]);
  const emoji = firstString(sources, ["text", "emoji", "reactionText"]);
  if (!messageId || !emoji) {
    const missing = [!messageId ? "messageId" : null, !emoji ? "text/emoji" : null].filter(Boolean).join(", ");
    return { ok: false, detail: `missing ${missing} (keys: ${summarizeObjectKeys(data)})` };
  }

  const conversationId = firstString(sources, ["conversationId", "collectionId", "convId"]);
  const userId = firstString(sources, ["userId", "senderId", "authorId", "reactorId"]);
  const userName = firstString(sources, ["userName", "senderName", "authorName", "name"]);
  const reactionId = firstString(nested ? [nested, root] : [root], ["reactionId", "id"]);

  return {
    ok: true,
    reaction: {
      action: action === "newReaction" ? "add" : "remove",
      messageId,
      ...(conversationId ? { conversationId } : {}),
      emoji,
      ...(userId ? { userId } : {}),
      ...(userName ? { userName } : {}),
      ...(reactionId ? { reactionId } : {}),
    },
  };
}

export function parseMessageHead(raw: unknown): z.ZodSafeParseResult<MessageHead> {
  return MessageHeadSchema.safeParse(raw);
}

export function parseFrame(text: string): Frame {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { kind: "invalid", detail: "not valid JSON" };
  }
  const frame = FrameSchema.safeParse(json);
  if (!frame.success) return { kind: "invalid", detail: `unexpected frame shape: ${issueKeys(frame.error)}` };

  const { action, data } = frame.data;
  if (action === "newReaction" || action === "reactionRemoved") {
    const parsed = parseReactionEvent(action, data);
    if (!parsed.ok) return { kind: "invalid", action, detail: parsed.detail };
    return { kind: "reaction", reaction: parsed.reaction };
  }
  if (action !== "newMessage") return { kind: "other", action };

  const msg = parseMessageHead(data);
  if (!msg.success) return { kind: "invalid", action, detail: `unexpected fields: ${issueKeys(msg.error)}` };
  return { kind: "message", message: msg.data };
}

/** clip：2 秒クリップ（video/mp4）、photo：写真（type=snap、image/jpeg など。復号の仕組みはクリップと同じ）。 */
export function messageKind(m: { contentType: string }): "clip" | "photo" | "audio" | "text" | "other" {
  if (m.contentType === "video/mp4" || m.contentType === "video/quicktime") return "clip";
  if (m.contentType.startsWith("image/")) return "photo";
  // 音声メッセージ（type=snap・audio/mp4。暗号と CDN の仕組みはクリップと同じ）
  if (m.contentType.startsWith("audio/")) return "audio";
  if (m.contentType === "text/plain") return "text";
  return "other";
}
