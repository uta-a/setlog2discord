/**
 * クリップ・写真・音声の DM 投稿（Discord DM 専用設計 §2・§3・§4・§6）。
 *
 * - 投稿直前に isActive() を再検査し、休止・変更後の誤投稿を防ぐ
 * - クリップ・写真・音声の parentId 返信（現在 DM 返信 / 切り替え前の投稿への返信）も処理する
 * - DmBlockedError（50007 / 50278）は同期的に onDmBlocked を通知して即座に戻り、ingest キューとの循環待ちを防ぐ
 * - 生の例外メッセージ（URL・本文を含み得る）はログ・DM に流さない
 */
import {
  ClipDecryptError,
  ClipPayloadSchema,
  MediaFetchError,
  decryptClip,
  type Keyring,
} from "../lib/setlog/media";
import { canConvertToMp3, type Mp3Converter } from "./audio";
import { canConvertToJpeg, type JpegConverter } from "./image";
import { short, type HandlerResult, type IncomingMessage } from "./ingest";
import { log, safeErrorSummary } from "./log";
import { sniffImage } from "./members";
import {
  AttachmentTooLargeError,
  DmBlockedError,
  captionText,
  createOutcomes,
  makeNonce,
  resolveAuthor,
  type AuthorDeps,
  type PostEmbed,
} from "./posting";
import type { DiscordMessageLookup } from "./state";
import type { Notifier } from "./status";

export type ClipDeps = AuthorDeps & {
  keyring: Keyring;
  myUserId: string;
  fetchMedia: (path: string) => Promise<Buffer>;
  post: PostEmbed;
  notify: Notifier;
  /** 返信先解決（省略時は返信なし）。 */
  lookupParent?: (setlogMessageId: string, conversationId: string) => DiscordMessageLookup;
  /** 投稿直前の有効性検査。false なら投稿せず戻る。 */
  isActive?: () => boolean;
  /** 50007 / 50278 通知（await しない非同期トリガ。呼び出し直前に同期遮断されること）。 */
  onDmBlocked?: (code: 50007 | 50278) => void;
  retryDelaysMs?: number[];
  nameTimeoutMs?: number;
  toMp3?: Mp3Converter;
  toJpeg?: JpegConverter;
};

export type ClipHandler = ((m: IncomingMessage) => Promise<HandlerResult>) & {
  hasPending(): boolean;
};

export const clipNonce = (messageId: string) => makeNonce("clip", messageId);

const SNIFFED_MIME = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" } as const;

const EXT: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/mpeg": "mp3",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
};

function fileName(ts: number, messageId: string, mime: string): string {
  const w = new Date(ts + 9 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${w.getUTCFullYear()}${p(w.getUTCMonth() + 1)}${p(w.getUTCDate())}-${p(w.getUTCHours())}${p(w.getUTCMinutes())}`;
  const safeId = short(messageId).replace(/[^A-Za-z0-9-]/g, "_");
  return `setlog-${stamp}-${safeId}.${EXT[mime] ?? "bin"}`;
}

export function createClipHandler(deps: ClipDeps): ClipHandler {
  const delays = deps.retryDelaysMs ?? [1000, 2000, 4000];
  const nameTimeoutMs = deps.nameTimeoutMs ?? 5000;
  const isActive = deps.isActive ?? (() => true);
  const out = createOutcomes(deps.notify);
  let convertFailureNotified = false;
  let imageConvertFailureNotified = false;

  async function playableAudio(data: Buffer, mimeType: string, where: string): Promise<{ data: Buffer; mimeType: string }> {
    if (!deps.toMp3 || !canConvertToMp3(mimeType)) return { data, mimeType };
    try {
      return { data: await deps.toMp3(data, mimeType), mimeType: "audio/mpeg" };
    } catch (e) {
      const text = `Audio could not be converted to mp3 (${where}): ${safeErrorSummary(e)}`;
      log.warn(text);
      if (!convertFailureNotified) {
        convertFailureNotified = true;
        void deps.notify(`${text}. Posting the original file instead (it cannot be played in Discord). Further failures are only logged.`);
      }
      return { data, mimeType };
    }
  }

  async function viewableImage(data: Buffer, mimeType: string, where: string): Promise<{ data: Buffer; mimeType: string; asFile?: boolean }> {
    if (!canConvertToJpeg(mimeType)) return { data, mimeType };
    const sniffed = sniffImage(data);
    if (sniffed) return { data, mimeType: SNIFFED_MIME[sniffed] };
    if (!deps.toJpeg) return { data, mimeType, asFile: true };
    try {
      return { data: await deps.toJpeg(data, mimeType), mimeType: "image/jpeg" };
    } catch (e) {
      const text = `Photo could not be converted to JPEG (${where}): ${safeErrorSummary(e)}`;
      log.warn(text);
      if (!imageConvertFailureNotified) {
        imageConvertFailureNotified = true;
        void deps.notify(`${text}. Posting the original HEIC file instead (it cannot be shown in Discord). Further failures are only logged.`);
      }
      return { data, mimeType, asFile: true };
    }
  }

  async function fetchWithRetry(path: string): Promise<Buffer> {
    for (let i = 0; ; i++) {
      if (!isActive()) throw new DOMException("Inactive", "AbortError");
      try {
        return await deps.fetchMedia(path);
      } catch (e) {
        if (!(e instanceof MediaFetchError) || i >= delays.length || !isActive()) throw e;
        await new Promise((r) => setTimeout(r, delays[i]));
      }
    }
  }

  const handler = async (m: IncomingMessage): Promise<HandlerResult> => {
    if (!isActive()) return undefined;
    const id = m.message.messageId;
    const what = m.kind === "photo" ? "Photo" : m.kind === "audio" ? "Audio" : "Clip";
    const where = `${m.group.name} msg=${short(id)}`;
    if ((m.message as { isDeleted?: unknown }).isDeleted === true) {
      log.info(`削除済みの${what}を飛ばす（${where}）`);
      return out.done(id, { result: "skipped" });
    }
    const parsed = ClipPayloadSchema.safeParse(m.message);
    if (!parsed.success) {
      const keys = parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ");
      return out.failed(id, `${what} has an unexpected shape (${where}): ${keys}`, `clip-shape:${keys}`);
    }
    const clip = parsed.data;

    let mp4: Buffer;
    try {
      const bytes = await fetchWithRetry(clip.media.path);
      mp4 = decryptClip(clip, bytes, deps.keyring, deps.myUserId);
    } catch (e) {
      if (!isActive()) return undefined;
      if (e instanceof ClipDecryptError) return out.failed(id, `${what} could not be decrypted (${where}): ${safeErrorSummary(e)}`);
      if (e instanceof MediaFetchError) return out.transient(id, `${what} could not be downloaded (${where}): ${safeErrorSummary(e)}`);
      throw e;
    }

    if (!isActive()) return undefined;

    const body: { data: Buffer; mimeType: string; asFile?: boolean } =
      m.kind === "audio"
        ? { ...(await playableAudio(mp4, clip.media.mimeType, where)), asFile: true }
        : m.kind === "photo"
          ? await viewableImage(mp4, clip.media.mimeType, where)
          : { data: mp4, mimeType: clip.media.mimeType };

    if (!isActive()) return undefined;

    const author = await resolveAuthor(deps, clip.senderId, clip.senderName, nameTimeoutMs);
    const caption = captionText(clip.media);
    const rawParent = (m.message as { parentId?: unknown }).parentId;
    const rawParentId = typeof rawParent === "string" ? rawParent.trim() || undefined : undefined;
    const parentLookup =
      rawParentId && deps.lookupParent ? deps.lookupParent(rawParentId, m.message.conversationId) : { status: "none" as const };
    const replyTo = parentLookup.status === "current" ? parentLookup.discordMessageId : undefined;
    const legacyReply = parentLookup.status === "legacy" ? true : undefined;

    // 投稿直前に接続有効性を再検査（休止・変更後の誤投稿防止）
    if (!isActive()) return undefined;

    try {
      const discordMessageId = await deps.post(
        {
          layout: "clip",
          isVideo: m.kind === "clip",
          timestamp: clip.timestamp,
          authorId: clip.senderId,
          authorName: author.name,
          groupName: m.group.name,
          ...(caption ? { caption } : {}),
          ...(body.asFile ? { asFile: true } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(legacyReply ? { legacyReply } : {}),
          color: author.color,
          ...(author.avatar ? { avatar: author.avatar } : {}),
          video: { name: fileName(clip.timestamp, id, body.mimeType), data: body.data },
        },
        clipNonce(id),
        { isActive },
      );
      log.info(`${what}を投稿（${where}）`);
      return out.done(id, { result: "posted", discordMessageId });
    } catch (e) {
      if (e instanceof DmBlockedError) {
        log.warn(`${what}の DM 投稿が送信不可（code=${e.code}、${where}）`);
        // await せずに休止トリガを発火（handleOne 自身と receiver.stop のデッドロックを防ぐ）
        deps.onDmBlocked?.(e.code);
        return undefined;
      }
      if (!isActive()) return undefined;
      if (e instanceof AttachmentTooLargeError) return out.failed(id, `${what} exceeds the Discord attachment size limit (${where})`);
      return out.transient(id, `${what} could not be posted (${where}): ${safeErrorSummary(e)}`);
    }
  };
  return Object.assign(handler, { hasPending: out.hasPending });
}
