/**
 * クリップとテキストの DM 投稿で共通の部品：投稿内容の型、送信者名の解決、nonce、失敗の扱い。
 *
 * - 本人 DM への Bot 投稿に統一（送信者アイコンはアバター画像を取得して Components V2 の Thumbnail に添付する）
 * - DmBlockedError（50007 / 50278）は記録せず休止へ遷移する
 */
import { createHash } from "node:crypto";
import type { HandlerResult } from "./ingest";
import { log } from "./log";
import type { AvatarImage, Profile } from "./members";
import type { Notifier } from "./status";

/** Discord に添付が大きすぎると断られた。 */
export class AttachmentTooLargeError extends Error {
  constructor() {
    super("Discord の添付の上限を超えた");
    this.name = "AttachmentTooLargeError";
  }
}

/** Discord の DM 送信不可（50007 または 50278）。即座に休止へ遷移する。 */
export class DmBlockedError extends Error {
  constructor(public readonly code: 50007 | 50278) {
    super(`Discord DM delivery blocked (${code})`);
    this.name = "DmBlockedError";
  }
}

export type FileData = { name: string; data: Buffer };

/**
 * クリップ・写真・音声の投稿：カード（Components V2 のコンテナ）の中に、送信者名・グループ名とメディアを並べる。
 */
export type ClipCardPost = {
  layout: "clip";
  authorId: string;
  authorName: string;
  groupName: string;
  /** 動画のタイトル（setlog のキャプション）。名前と動画の間に出す。 */
  caption?: string;
  color?: number;
  /** 送信者のアイコン画像（取得できた場合のみ Components V2 の Thumbnail で表示）。 */
  avatar?: FileData;
  /** 本体（動画・写真・音声）。 */
  video: FileData;
  /** 音声や変換不能な HEIC など、MediaGallery に入らないものはファイルの部品で出す。 */
  asFile?: boolean;
  /** 同じ DM・現在の接続・同一会話に紐づく返信先の Discord メッセージ ID。 */
  replyTo?: string;
  /** 旧サーバー等の切り替え前の投稿への返信である場合に true。 */
  legacyReply?: boolean;
};

/** embed 1 つの投稿（テキスト用）。 */
export type CardPost = {
  layout?: "card";
  authorId: string;
  authorName: string;
  /** embed の本文（Markdown エスケープ済み・UTF-16 4096 単位以内）。 */
  description: string;
  groupName: string;
  color?: number;
  /** 送信者のアイコン画像（取得できた場合のみ Components V2 の Thumbnail で表示）。 */
  avatar?: FileData;
  /** embed のタイムスタンプ（ms）。 */
  timestamp?: number;
  video?: FileData;
  /** 同じ DM・現在の接続・同一会話に紐づく返信先の Discord メッセージ ID。 */
  replyTo?: string;
};

/** 投稿 1 件。Discord の組み立ては main.ts が行う。 */
export type EmbedPost = ClipCardPost | CardPost;

/** 送信直前の有効性再検査で中止されたことを示すエラー（正常完了と区別する）。 */
export class DmSendAbortedError extends Error {
  constructor() {
    super("DM send aborted because session is no longer allowed");
    this.name = "DmSendAbortedError";
  }
}

export type PostEmbed = (
  post: EmbedPost,
  /** 同じメッセージの再送を Discord 側で弾くための値（25 文字以内）。 */
  nonce: string,
  opts?: { isActive?: () => boolean },
) => Promise<string>;

export type AuthorDeps = {
  profile: (userId: string) => Promise<Profile | undefined>;
  avatar?: (path: string) => Promise<AvatarImage | undefined>;
};

export const FALLBACK_NAME = "メンバー";
const NAME_MAX = 64;

export function displayName(raw: string): string {
  const oneLine = raw.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/\s+/g, " ").trim();
  return [...oneLine].slice(0, NAME_MAX).join("");
}

const CAPTION_MAX = 200;

export function captionText(media: unknown): string | undefined {
  const caps = (media as { captions?: unknown } | null | undefined)?.captions;
  if (!Array.isArray(caps)) return undefined;
  const lines = caps
    .map((c) => (c && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
    .map((t) => t.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/\s+/g, " ").trim())
    .filter((t) => t.length > 0);
  if (lines.length === 0) return undefined;
  return [...lines.join("\n")].slice(0, CAPTION_MAX).join("");
}

/** サロゲートペアを壊さず UTF-16 コード単位で最大 maxUnits 以下に切り詰める（discord.js の length 検証に合わせる）。 */
export function truncateUtf16(str: string, maxUnits: number): string {
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  // 末尾が上位サロゲート単体なら 1 単位戻してペア破壊を防ぐ
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return str.slice(0, end);
}

export function makeNonce(kind: "clip" | "text", messageId: string): string {
  return createHash("sha256").update(`${kind}:${messageId}`).digest("base64url").slice(0, 25);
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(undefined), ms);
    p.then(
      (v) => resolve(v),
      () => resolve(undefined),
    ).finally(() => clearTimeout(t));
  });
}

/** 送信者の名前・色・アイコン画像を引く。待ちすぎたら・失敗したら無しで返す。 */
export async function resolveAuthor(
  deps: AuthorDeps,
  senderId: string,
  senderName: string | undefined,
  timeoutMs: number,
): Promise<{ name: string; color?: number; avatar?: FileData }> {
  const profile = await withTimeout(deps.profile(senderId), timeoutMs);
  const name = displayName(profile?.name || senderName || "") || FALLBACK_NAME;
  const img = profile?.avatarPath && deps.avatar ? await withTimeout(deps.avatar(profile.avatarPath), timeoutMs) : undefined;
  const avatar: FileData | undefined = img ? { name: `avatar.${img.ext}`, data: img.data } : undefined;
  return { name, color: profile?.color, ...(avatar ? { avatar } : {}) };
}

export type Outcomes = {
  transient(id: string, text: string): HandlerResult;
  failed(id: string, text: string, notifyKey?: string): HandlerResult;
  done(id: string, r: NonNullable<HandlerResult>): HandlerResult;
  hasPending(): boolean;
};

export function createOutcomes(notify: Notifier): Outcomes {
  const pending = new Set<string>();
  const notifiedKeys = new Set<string>();

  const done: Outcomes["done"] = (id, r) => {
    pending.delete(id);
    return r;
  };

  return {
    transient(id, text) {
      log.warn(text);
      if (!pending.has(id)) {
        pending.add(id);
        void notify(`${text}. Retrying every 5 minutes.`);
      }
      return undefined;
    },
    failed(id, text, notifyKey) {
      log.warn(text);
      if (notifyKey === undefined || !notifiedKeys.has(notifyKey)) {
        if (notifyKey !== undefined) notifiedKeys.add(notifyKey);
        void notify(text);
      }
      return done(id, { result: "failed" });
    },
    done,
    hasPending: () => pending.size > 0,
  };
}
