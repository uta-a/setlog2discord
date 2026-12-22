/**
 * テキストの DM 転送（Discord DM 専用設計 §2・§3・§4・§6）。
 *
 * - embed の本文は UTF-16 コード単位 4096 以内（サロゲートペア非破壊）に収める
 * - 返信（parentId あり）は同じ接続・同じ DM・同じ会話に紐づく投稿だけ Discord 返信にする
 * - 旧サーバーなど切り替え前にしかない同一会話の投稿への返信は「切り替え前の投稿への返信」を表示する
 * - 投稿直前に isActive() を再検査し、休止・変更後の誤投稿を防ぐ
 * - DmBlockedError（50007 / 50278）は await せずに onDmBlocked を発火しデッドロックを防ぐ
 * - 本文・生の例外詳細をログや通知に出さない
 */
import { escapeMarkdown } from "discord.js";
import { TextDecryptError, TextPayloadSchema, decryptTextMessage } from "../lib/setlog/text";
import type { Keyring } from "../lib/setlog/media";
import { short, type HandlerResult, type IncomingMessage } from "./ingest";
import { log, safeErrorSummary } from "./log";
import {
  DmBlockedError,
  createOutcomes,
  makeNonce,
  resolveAuthor,
  truncateUtf16,
  type AuthorDeps,
  type PostEmbed,
} from "./posting";
import type { DiscordMessageLookup } from "./state";
import type { Notifier } from "./status";

export type TextDeps = AuthorDeps & {
  keyring: Keyring;
  myUserId: string;
  post: PostEmbed;
  /** setlog のメッセージ ID と会話 ID から現在の DM 上のメッセージ（または切り替え前履歴）を引く。 */
  lookupParent: (setlogMessageId: string, conversationId: string) => DiscordMessageLookup;
  notify: Notifier;
  /** 投稿直前の有効性検査。false なら投稿せず戻る。 */
  isActive?: () => boolean;
  /** 50007 / 50278 通知（await しない非同期トリガ）。 */
  onDmBlocked?: (code: 50007 | 50278) => void;
  nameTimeoutMs?: number;
};

export type TextHandler = ((m: IncomingMessage) => Promise<HandlerResult>) & { hasPending(): boolean };

const TEXT_MAX = 3800;
const EMBED_DESC_MAX_UTF16 = 4096;
const EMPTY_TEXT = "（空のメッセージ）";
export const LEGACY_REPLY_HEADER = "-# 切り替え前の投稿への返信";

export const textNonce = (messageId: string) => makeNonce("text", messageId);

/** 友達のテキストを embed の本文にする。Markdown を無効にし、UTF-16 4096 単位以内に安全に切り詰める。 */
export function textBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return EMPTY_TEXT;
  const chars = [...trimmed];
  const cut = chars.length > TEXT_MAX ? `${chars.slice(0, TEXT_MAX).join("")}…` : trimmed;
  const escaped = escapeMarkdown(cut, { heading: true, maskedLink: true, bulletedList: true, numberedList: true });
  return truncateUtf16(escaped, EMBED_DESC_MAX_UTF16);
}

export function createTextHandler(deps: TextDeps): TextHandler {
  const nameTimeoutMs = deps.nameTimeoutMs ?? 5000;
  const isActive = deps.isActive ?? (() => true);
  const out = createOutcomes(deps.notify);

  const handler = async (m: IncomingMessage): Promise<HandlerResult> => {
    if (!isActive()) return undefined;
    const id = m.message.messageId;
    const where = `${m.group.name} msg=${short(id)}`;
    if ((m.message as { isDeleted?: unknown }).isDeleted === true) {
      log.info(`削除済みのテキストを飛ばす（${where}）`);
      return out.done(id, { result: "skipped" });
    }
    const parsed = TextPayloadSchema.safeParse(m.message);
    if (!parsed.success) {
      const keys = parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ");
      return out.failed(id, `Text has an unexpected shape (${where}): ${keys}`, `text-shape:${keys}`);
    }
    const msg = parsed.data;

    let text: string;
    try {
      text = decryptTextMessage(msg, deps.keyring, deps.myUserId);
    } catch (e) {
      if (e instanceof TextDecryptError) return out.failed(id, `Text could not be decrypted (${where}): ${safeErrorSummary(e)}`);
      throw e;
    }

    if (!isActive()) return undefined;

    const author = await resolveAuthor(deps, msg.senderId, msg.senderName, nameTimeoutMs);
    const parentLookup = msg.parentId
      ? deps.lookupParent(msg.parentId, msg.conversationId)
      : { status: "none" as const };
    const replyTo = parentLookup.status === "current" ? parentLookup.discordMessageId : undefined;
    const body = textBody(text);
    const description =
      parentLookup.status === "legacy"
        ? truncateUtf16(`${LEGACY_REPLY_HEADER}\n${body}`, EMBED_DESC_MAX_UTF16)
        : body;

    // 投稿直前に接続有効性を再検査
    if (!isActive()) return undefined;

    try {
      const discordMessageId = await deps.post(
        {
          authorId: msg.senderId,
          authorName: author.name,
          description,
          groupName: m.group.name,
          color: author.color,
          ...(author.avatar ? { avatar: author.avatar } : {}),
          timestamp: msg.timestamp,
          replyTo,
        },
        textNonce(id),
        { isActive },
      );
      log.info(`テキストを転送（${where}${replyTo ? "、返信" : parentLookup.status === "legacy" ? "、切替前返信" : ""}）`);
      return out.done(id, { result: "posted", discordMessageId });
    } catch (e) {
      if (e instanceof DmBlockedError) {
        log.warn(`テキストの DM 投稿が送信不可（code=${e.code}、${where}）`);
        deps.onDmBlocked?.(e.code);
        return undefined;
      }
      if (!isActive()) return undefined;
      return out.transient(id, `Text could not be forwarded (${where}): ${safeErrorSummary(e)}`);
    }
  };
  return Object.assign(handler, { hasPending: out.hasPending });
}
