/**
 * Discord DM から setlog への即時送信と重複防止（Discord DM 専用設計 §4）。**友達に見える書き込み。**
 *
 * - 外部送信前に全パーツ（本文・全添付）の形式・サイズ・返信先を事前検証し、不備があれば本文を含め全体を拒否する
 * - Discord メッセージ ID を一意キーとする送信実行記録（send_executions / send_parts）を SQLite に作り、
 *   新規挿入に成功した処理だけがアップロード・送信を行う
 * - 添付取得後・アップロード直前・不可逆 POST 直前にも接続の有効状態と AbortSignal を再検査する
 * - markPartPending の DB 書き込みが成功してからメモリ状態を pending にし、DB 失敗を結果不明と誤分類しない
 * - parentId は最初に成功した部分だけに付与し、確定失敗時のみ次へ引き継ぐ。結果不明時は後続中止・自動再送禁止
 * - DB 記録失敗時は DB 更新だけを再試行し、復旧不能なら onDbWriteFailure で安全停止する
 */
import { createPublicKey, randomUUID, type KeyObject } from "node:crypto";
import { SENDABLE_MEDIA_TYPES, SetlogAuthError, SetlogHttpError, type SendableMediaType } from "../lib/setlog/client";
import { encryptMedia, encryptText, rawOfPublicKey, type Envelope, type MessageKeyEntry } from "../lib/setlog/crypto";
import type { Keyring } from "../lib/setlog/media";
import type { ParticipantKey } from "../lib/setlog/schema";
import { isDiscordCdnUrl } from "./attachments";
import { log, safeErrorSummary } from "./log";
import {
  deriveExecutionStatus,
  type SendPartKind,
  type SendPartStatus,
  type StateStore,
} from "./state";

export class SendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SendError";
  }
}

/** 送信処理の失敗を「確定失敗（未送信）」と「結果不明（受理された可能性あり）」に区別するエラー。 */
export class SendOutcomeError extends SendError {
  constructor(
    public readonly outcome: "failed" | "unknown",
    public readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = "SendOutcomeError";
  }
}

/** 不可逆な POST 発行前に接続が無効化・中断されたことを示す内部エラー（未送信扱い）。 */
class PreSendAbortedError extends Error {
  constructor() {
    super("送信前にセッションが休止または停止されました");
    this.name = "PreSendAbortedError";
  }
}

/** 不可逆な POST 発行前の pending DB 記録に失敗したことを示す内部エラー（未送信＋DB 障害）。 */
class PreSendDbError extends Error {
  constructor(public readonly causeError: unknown) {
    super("送信前の状態記録に失敗しました");
    this.name = "PreSendDbError";
  }
}

export type SenderDeps = {
  keyring: Keyring;
  myUserId: string;
  getParticipantKeys: (conversationId: string, opts?: { signal?: AbortSignal }) => Promise<ParticipantKey[]>;
  getMyKey: (opts?: { signal?: AbortSignal }) => Promise<{ kid: string | null; publicKey: string }>;
  sendTextMessage: (p: {
    conversationId: string;
    messageId: string;
    envelope: Envelope;
    keys: MessageKeyEntry[];
    parentId?: string;
    signal?: AbortSignal;
    onBeforeRequest?: () => void;
  }) => Promise<string>;
  getUploadUrl: (opts?: { signal?: AbortSignal }) => Promise<{ uploadUrl: string; region: string; key: string }>;
  uploadMedia: (uploadUrl: string, cipher: Buffer, opts?: { signal?: AbortSignal }) => Promise<void>;
  sendMediaMessage: (p: {
    conversationId: string;
    messageId: string;
    mimeType: SendableMediaType;
    keys: MessageKeyEntry[];
    media: { path: string; region: string; width?: number; height?: number };
    parentId?: string;
    signal?: AbortSignal;
    onBeforeRequest?: () => void;
  }) => Promise<string>;
  /** true のとき sendTextMessage/sendMediaMessage 側（SetlogClient）がキュー・レート制限通過後の fetch 直前に onBeforeRequest を呼ぶ。 */
  deferBeforeSendToTransport?: boolean;
  keysTtlMs?: number;
  now?: () => number;
};

export type OutgoingMedia = { data: Buffer; mimeType: string; width?: number | null; height?: number | null };

export type SendCallOpts = {
  parentId?: string;
  signal?: AbortSignal;
  /** 不可逆 POST を発行する直前に有効性を再確認する。false なら送信せず中断する。 */
  isActive?: () => boolean;
  /** setlog への不可逆な送信 POST を発行する直前に呼ばれる（DB の pending 記録用）。 */
  onBeforeIrreversibleSend?: () => void;
};

export type Sender = {
  send(conversationId: string, text: string, opts?: SendCallOpts): Promise<{ messageId: string }>;
  sendMedia(conversationId: string, media: OutgoingMedia, opts?: SendCallOpts): Promise<{ messageId: string }>;
};

export const MAX_TEXT = 2000;
export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;

export function isSendableMediaType(mime: string | null | undefined): mime is SendableMediaType {
  return !!mime && (SENDABLE_MEDIA_TYPES as readonly string[]).includes(mime.toLowerCase());
}

export function mediaPartKind(mimeType: SendableMediaType): "image" | "video" {
  return mimeType.startsWith("video/") ? "video" : "image";
}

export function checkMedia(mimeType: string | null | undefined, size: number): SendableMediaType {
  if (!isSendableMediaType(mimeType)) {
    throw new SendOutcomeError(
      "failed",
      "unsupported_media",
      `非対応のファイル形式です（${mimeType || "不明"}）。JPEG・PNG・WebP・MP4・MOV のみ送信できます`,
    );
  }
  if (size <= 0) throw new SendOutcomeError("failed", "empty_file", "空のファイルは送信できません");
  if (size > MAX_MEDIA_BYTES) {
    throw new SendOutcomeError("failed", "file_too_large", `ファイルサイズが上限（${MAX_MEDIA_BYTES / 1024 / 1024} MB）を超えています`);
  }
  return mimeType.toLowerCase() as SendableMediaType;
}

/**
 * setlog への不可逆な送信 POST で発生した例外を「確定拒否（failed）」と「結果不明（unknown）」に分類する。
 */
export function classifyPostError(e: unknown): SendOutcomeError {
  if (e instanceof SetlogAuthError) {
    return new SendOutcomeError("failed", "setlog_auth", "setlog のトークンが失効しています");
  }
  if (e instanceof SetlogHttpError) {
    if (e.status >= 400 && e.status < 500 && e.status !== 408) {
      return new SendOutcomeError("failed", `setlog_http_${e.status}`, `setlog に拒否されました (HTTP ${e.status})`);
    }
    return new SendOutcomeError("unknown", `setlog_http_${e.status}`, `setlog からの応答が確定できませんでした (HTTP ${e.status})`);
  }
  return new SendOutcomeError("unknown", "response_lost", "setlog からの応答を確認できませんでした");
}

function assertPreSendActive(opts: SendCallOpts): void {
  if (opts.signal?.aborted || (opts.isActive && !opts.isActive())) {
    throw new PreSendAbortedError();
  }
}

export function createSender(deps: SenderDeps): Sender {
  const ttl = deps.keysTtlMs ?? 60_000;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { at: number; keys: ParticipantKey[] }>();
  let myKeyCache: { at: number; key: { kid: string | null; publicKey: string } } | null = null;

  async function myKey(signal?: AbortSignal): Promise<{ kid: string | null; publicKey: string }> {
    if (myKeyCache && now() - myKeyCache.at < ttl) return myKeyCache.key;
    const key = await deps.getMyKey({ signal });
    myKeyCache = { at: now(), key };
    return key;
  }

  async function participants(conversationId: string, signal?: AbortSignal): Promise<ParticipantKey[]> {
    const hit = cache.get(conversationId);
    if (hit && now() - hit.at < ttl) return hit.keys;
    const keys = await deps.getParticipantKeys(conversationId, { signal });
    cache.set(conversationId, { at: now(), keys });
    return keys;
  }

  type Recipients = {
    myPriv: KeyObject;
    me: { kid: string; publicKeyB64: string };
    recipients: { uid: string; kid: string; publicKeyB64: string }[];
    friends: number;
  };

  async function recipientsOf(conversationId: string, opts: SendCallOpts): Promise<Recipients> {
    assertPreSendActive(opts);
    let keys: ParticipantKey[];
    let mine: { kid: string | null; publicKey: string };
    try {
      [keys, mine] = await Promise.all([participants(conversationId, opts.signal), myKey(opts.signal)]);
    } catch (e) {
      assertPreSendActive(opts);
      if (e instanceof SetlogAuthError) throw new SendOutcomeError("failed", "setlog_auth", "setlog のトークンが失効しています");
      throw new SendOutcomeError("failed", "keys_unreachable", "参加者の公開鍵を取得できませんでした（setlog に接続できません）");
    }
    assertPreSendActive(opts);
    if (!mine.kid || !mine.publicKey) {
      throw new SendOutcomeError("failed", "no_registered_key", "setlog に自分の公開鍵が登録されていません");
    }
    const me = { userId: deps.myUserId, kid: mine.kid, publicKey: mine.publicKey };
    const myPriv = deps.keyring.get(me.kid);
    if (!myPriv) {
      throw new SendOutcomeError(
        "failed",
        "missing_local_key",
        `現在の鍵（kid=${me.kid.slice(0, 8)}）が手元にありません。鍵バックアップを再取得してください`,
      );
    }
    const myPub = rawOfPublicKey(createPublicKey(myPriv)).toString("base64");
    if (myPub !== me.publicKey) {
      throw new SendOutcomeError("failed", "key_mismatch", "手元の秘密鍵が setlog 登録済みの公開鍵と一致しません");
    }

    const others = keys.filter((k) => k.userId !== deps.myUserId);
    if (others.length === 0) throw new SendOutcomeError("failed", "no_other_members", "送信先のグループに他のメンバーがいません");
    const recipients = [...others, me].map((k) => ({ uid: k.userId, kid: k.kid, publicKeyB64: k.publicKey }));
    return { myPriv, me: { kid: me.kid, publicKeyB64: me.publicKey }, recipients, friends: others.length };
  }

  function invalidateKeys(conversationId: string): void {
    cache.delete(conversationId);
    myKeyCache = null;
  }

  function sentLog(kind: string, sentId: string, r: Recipients, parentId?: string): void {
    const reply = parentId ? `、返信先 ${parentId.slice(0, 8)}` : "";
    log.info(`setlog に${kind}を送信（msg=${sentId.slice(0, 8)}、宛先は友達 ${r.friends} 人と自分${reply}）`);
  }

  return {
    async send(conversationId, text, opts = {}) {
      const body = text.trim();
      if (!body) throw new SendOutcomeError("failed", "empty_text", "空のメッセージは送信できません");
      if ([...body].length > MAX_TEXT) {
        throw new SendOutcomeError("failed", "text_too_long", `本文が長すぎます（最大 ${MAX_TEXT} 文字）`);
      }
      const r = await recipientsOf(conversationId, opts);
      const messageId = randomUUID();
      const { envelope, keys: wrapped } = encryptText({
        text: body,
        convId: conversationId,
        msgId: messageId,
        senderId: deps.myUserId,
        myPriv: r.myPriv,
        sender: r.me,
        recipients: r.recipients,
      });
      assertPreSendActive(opts);
      let beforeCalled = false;
      const onBeforeRequest = () => {
        if (beforeCalled) return;
        beforeCalled = true;
        opts.onBeforeIrreversibleSend?.();
      };
      if (!deps.deferBeforeSendToTransport) onBeforeRequest();
      let sentId: string;
      try {
        sentId = await deps.sendTextMessage({
          conversationId,
          messageId,
          envelope,
          keys: wrapped,
          parentId: opts.parentId,
          signal: opts.signal,
          onBeforeRequest,
        });
      } catch (e) {
        if (e instanceof PreSendAbortedError || e instanceof PreSendDbError) throw e;
        // レート制限・直列キュー待ち中の Abort は実 POST 未発行のため未送信（PreSendAbortedError）として扱う（M-04 / M-R1）
        if (!beforeCalled && (opts.signal?.aborted || (opts.isActive && !opts.isActive()))) {
          throw new PreSendAbortedError();
        }
        invalidateKeys(conversationId);
        log.warn(`setlog へのテキスト送信に失敗: ${safeErrorSummary(e)}`);
        throw classifyPostError(e);
      }
      if (!sentId || !sentId.trim()) {
        throw new SendOutcomeError("unknown", "invalid_message_id", "setlog からの応答 ID が不正でした");
      }
      sentLog("テキスト", sentId, r, opts.parentId);
      return { messageId: sentId };
    },

    async sendMedia(conversationId, media, opts = {}) {
      const mimeType = checkMedia(media.mimeType, media.data.length);
      const r = await recipientsOf(conversationId, opts);
      const messageId = randomUUID();
      const { cipher, keys: wrapped } = encryptMedia({
        bytes: media.data,
        mime: mimeType,
        convId: conversationId,
        msgId: messageId,
        senderId: deps.myUserId,
        myPriv: r.myPriv,
        sender: r.me,
        recipients: r.recipients,
      });
      assertPreSendActive(opts);
      let place: { uploadUrl: string; region: string; key: string };
      try {
        place = await deps.getUploadUrl({ signal: opts.signal });
        assertPreSendActive(opts);
        await deps.uploadMedia(place.uploadUrl, cipher, { signal: opts.signal });
      } catch (e) {
        if (e instanceof PreSendAbortedError) throw e;
        assertPreSendActive(opts);
        invalidateKeys(conversationId);
        if (e instanceof SetlogAuthError) {
          throw new SendOutcomeError("failed", "setlog_auth", "setlog のトークンが失効しています");
        }
        log.warn(`setlog へのメディアアップロードに失敗: ${safeErrorSummary(e)}`);
        throw new SendOutcomeError("failed", "upload_failed", "setlog へのファイルアップロードに失敗しました");
      }
      const width = media.width ?? undefined;
      const height = media.height ?? undefined;
      assertPreSendActive(opts);
      let beforeCalled = false;
      const onBeforeRequest = () => {
        if (beforeCalled) return;
        beforeCalled = true;
        opts.onBeforeIrreversibleSend?.();
      };
      if (!deps.deferBeforeSendToTransport) onBeforeRequest();
      let sentId: string;
      try {
        sentId = await deps.sendMediaMessage({
          conversationId,
          messageId,
          mimeType,
          keys: wrapped,
          media: { path: place.key, region: place.region, width, height },
          parentId: opts.parentId,
          signal: opts.signal,
          onBeforeRequest,
        });
      } catch (e) {
        if (e instanceof PreSendAbortedError || e instanceof PreSendDbError) throw e;
        if (!beforeCalled && (opts.signal?.aborted || (opts.isActive && !opts.isActive()))) {
          throw new PreSendAbortedError();
        }
        invalidateKeys(conversationId);
        log.warn(`setlog へのメディア送信に失敗: ${safeErrorSummary(e)}`);
        throw classifyPostError(e);
      }
      if (!sentId || !sentId.trim()) {
        throw new SendOutcomeError("unknown", "invalid_message_id", "setlog からの応答 ID が不正でした");
      }
      sentLog(mimeType.startsWith("video/") ? "動画" : "画像", sentId, r, opts.parentId);
      return { messageId: sentId };
    },
  };
}

export type OutgoingPart =
  | { kind: "text"; text: string }
  | {
      kind: "media";
      name: string;
      mimeType: string | null;
      size: number;
      url?: string;
      width?: number | null;
      height?: number | null;
      load: () => Promise<Buffer>;
    };

export function validateOutgoingParts(parts: readonly OutgoingPart[]): SendPartKind[] {
  if (parts.length === 0) {
    throw new SendError("空のメッセージは送信できません");
  }
  const kinds: SendPartKind[] = [];
  for (const part of parts) {
    if (part.kind === "text") {
      const body = part.text.trim();
      if (!body) throw new SendError("空のメッセージは送信できません");
      if ([...body].length > MAX_TEXT) throw new SendError(`本文が長すぎます（最大 ${MAX_TEXT} 文字）`);
      kinds.push("text");
    } else {
      const mime = checkMedia(part.mimeType, part.size);
      if (part.url !== undefined && !isDiscordCdnUrl(part.url)) {
        throw new SendError("Discord CDN 以外の添付 URL は送信できません");
      }
      kinds.push(mediaPartKind(mime));
    }
  }
  return kinds;
}

export function resolveParent(
  lookup: (discordMessageId: string) => { messageId: string; conversationId: string } | undefined,
  replyToDiscordId: string | undefined,
  conversationId: string,
): string | undefined {
  if (!replyToDiscordId) return undefined;
  const parent = lookup(replyToDiscordId);
  if (!parent) {
    throw new SendError("返信先は現在の接続先の setlog 投稿ではありません（通常送信する場合は返信を外して送ってください）");
  }
  if (parent.conversationId !== conversationId) {
    throw new SendError("返信先はチャットとは別の会話の投稿です（クリップなどチャット以外の会話への返信はできません）");
  }
  return parent.messageId;
}

function partLabel(kind: SendPartKind, ordinal: number): string {
  if (kind === "text") return "本文";
  if (kind === "image") return `画像${ordinal}`;
  return `動画${ordinal}`;
}

function statusLabel(status: SendPartStatus): string {
  switch (status) {
    case "succeeded":
      return "送信済み";
    case "unknown":
    case "pending":
      return "結果不明";
    case "failed":
    case "skipped":
    case "queued":
      return "未送信";
  }
}

export function formatSendSummary(parts: readonly { partKind: SendPartKind; status: SendPartStatus }[]): string {
  let imageN = 0;
  let videoN = 0;
  return parts
    .map((p) => {
      const ord = p.partKind === "image" ? ++imageN : p.partKind === "video" ? ++videoN : 1;
      return `${partLabel(p.partKind, ord)}は${statusLabel(p.status)}`;
    })
    .join("／");
}

export type ExecuteSendParams = {
  store: StateStore;
  sender: Sender;
  bindingId: string;
  ownerUserId: string;
  dmChannelId: string;
  conversationId: string;
  discordMessageId: string;
  parts: OutgoingPart[];
  replyToDiscordId?: string;
  signal?: AbortSignal;
  isBindingActive: () => boolean;
  onDbWriteFailure?: (error: unknown) => void;
  dbRetryDelaysMs?: number[];
};

export type ExecuteSendResult =
  | { kind: "duplicate" }
  | { kind: "rejected"; notice: string }
  | { kind: "completed"; notice: null }
  | { kind: "incomplete"; status: "partial" | "failed" | "unknown"; notice: string }
  | { kind: "db_failure"; notice: string };

async function runDbWithRetry(
  label: string,
  fn: () => void,
  delays: readonly number[],
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  for (let i = 0; ; i++) {
    try {
      fn();
      return { ok: true };
    } catch (e) {
      log.error(`${label} の DB 記録に失敗（試行 ${i + 1}）: ${safeErrorSummary(e)}`);
      if (i >= delays.length) return { ok: false, error: e };
      await new Promise((r) => setTimeout(r, delays[i]));
    }
  }
}

export async function executeSend(params: ExecuteSendParams): Promise<ExecuteSendResult> {
  const { store, sender, bindingId, ownerUserId, dmChannelId, conversationId, discordMessageId } = params;
  const dbRetryDelays = params.dbRetryDelaysMs ?? [50, 150, 300];
  const isActive = () => !params.signal?.aborted && params.isBindingActive();

  if (!isActive()) {
    return { kind: "rejected", notice: "未送信：現在送受信が有効ではないため送信を中止しました" };
  }

  // 1. 外部送信前に全パーツ検証と返信先解決（DB 例外は検証エラーと分離する）
  let partKinds: SendPartKind[];
  try {
    partKinds = validateOutgoingParts(params.parts);
  } catch (e) {
    const reason = e instanceof SendError ? e.message : "入力の検証に失敗しました";
    return { kind: "rejected", notice: `未送信：${reason}` };
  }

  let parentId: string | undefined;
  try {
    parentId = resolveParent(
      (id) => store.setlogMessageOf(id, { bindingId, dmChannelId }),
      params.replyToDiscordId,
      conversationId,
    );
  } catch (e) {
    if (e instanceof SendError) {
      return { kind: "rejected", notice: `未送信：${e.message}` };
    }
    log.error(`返信先の DB 照合に失敗: ${safeErrorSummary(e)}`);
    params.onDbWriteFailure?.(e);
    return { kind: "db_failure", notice: "未送信：状態ストアの読み取りに失敗したため送信を停止しました" };
  }

  // 2. 送信権を SQLite に原子的に確保する
  let claimed: boolean;
  try {
    claimed = store.claimSendExecution({
      discordMessageId,
      bindingId,
      ownerUserId,
      dmChannelId,
      conversationId,
      parentSetlogId: parentId,
      parts: partKinds,
    });
  } catch (e) {
    log.error(`送信権の記録に失敗したため送信を中止: ${safeErrorSummary(e)}`);
    params.onDbWriteFailure?.(e);
    return { kind: "db_failure", notice: "未送信：状態ストアへの記録に失敗したため送信を停止しました" };
  }
  if (!claimed) {
    return { kind: "duplicate" };
  }

  // 3. 本文 → 添付の順に実行する
  const partStates: { partKind: SendPartKind; status: SendPartStatus }[] = partKinds.map((partKind) => ({
    partKind,
    status: "queued",
  }));
  let parentAttached = false;
  let lastReason: string | undefined;

  const markSkippedFrom = async (fromIndex: number): Promise<boolean> => {
    for (let j = fromIndex; j < partStates.length; j++) partStates[j].status = "skipped";
    const r = await runDbWithRetry("後続スキップ", () => store.skipRemainingParts(discordMessageId, fromIndex), dbRetryDelays);
    if (!r.ok) {
      params.onDbWriteFailure?.(r.error);
      return false;
    }
    return true;
  };

  for (let i = 0; i < params.parts.length; i++) {
    if (!isActive()) {
      const ok = await markSkippedFrom(i);
      if (!ok) {
        return { kind: "db_failure", notice: `記録不全のため送信を停止しました（${formatSendSummary(partStates)}）` };
      }
      lastReason = "送受信が休止または変更されたため後続を中止しました";
      break;
    }

    const part = params.parts[i];
    const currentParentId = !parentAttached ? parentId : undefined;

    // markPartPending は DB 成功後にだけメモリ状態を pending に進める（H-03 / DS-High-5）
    const beforeIrreversibleSend = () => {
      if (!isActive()) throw new PreSendAbortedError();
      try {
        store.markPartPending(discordMessageId, i);
      } catch (dbErr) {
        throw new PreSendDbError(dbErr);
      }
      partStates[i].status = "pending";
    };

    try {
      let sent: { messageId: string };
      if (part.kind === "text") {
        sent = await sender.send(conversationId, part.text, {
          parentId: currentParentId,
          signal: params.signal,
          isActive,
          onBeforeIrreversibleSend: beforeIrreversibleSend,
        });
      } else {
        let data: Buffer;
        try {
          data = await part.load();
        } catch (e) {
          if (!isActive()) throw new PreSendAbortedError();
          const msg = e instanceof SendError ? e.message : "Discord から添付を取得できませんでした";
          throw new SendOutcomeError("failed", "download_failed", msg);
        }
        if (!isActive()) throw new PreSendAbortedError();
        sent = await sender.sendMedia(
          conversationId,
          { data, mimeType: part.mimeType!, width: part.width, height: part.height },
          {
            parentId: currentParentId,
            signal: params.signal,
            isActive,
            onBeforeIrreversibleSend: beforeIrreversibleSend,
          },
        );
      }

      const saved = await runDbWithRetry(
        "送信成功確定",
        () =>
          store.recordPartSucceeded({
            discordMessageId,
            partIndex: i,
            setlogMessageId: sent.messageId,
            conversationId,
            dmChannelId,
            bindingId,
          }),
        dbRetryDelays,
      );
      if (!saved.ok) {
        params.onDbWriteFailure?.(saved.error);
        partStates[i].status = "succeeded";
        for (let j = i + 1; j < partStates.length; j++) partStates[j].status = "skipped";
        return {
          kind: "db_failure",
          notice: `記録不全のため送信を停止しました（${formatSendSummary(partStates)}。重複防止のため自動再送しません）`,
        };
      }
      partStates[i].status = "succeeded";
      if (currentParentId !== undefined) parentAttached = true;
    } catch (e) {
      // 不可逆 POST 発行前のセッション停止 → 未送信（skipped）として中止
      if (e instanceof PreSendAbortedError) {
        const ok = await markSkippedFrom(i);
        if (!ok) {
          return { kind: "db_failure", notice: `記録不全のため送信を停止しました（${formatSendSummary(partStates)}）` };
        }
        lastReason = "送受信が休止または変更されたため送信を中止しました";
        break;
      }

      // 不可逆 POST 発行前の markPartPending DB 失敗 → POST 未発行の確定未送信＋安全停止
      if (e instanceof PreSendDbError) {
        log.error(`送信前の pending 記録に失敗したため POST せず停止: ${safeErrorSummary(e.causeError)}`);
        params.onDbWriteFailure?.(e.causeError);
        for (let j = i; j < partStates.length; j++) partStates[j].status = "skipped";
        return {
          kind: "db_failure",
          notice: `状態ストアへの記録に失敗したため送信を停止しました（${formatSendSummary(partStates)}）`,
        };
      }

      const outcome: "failed" | "unknown" =
        e instanceof SendOutcomeError ? e.outcome : partStates[i].status === "pending" ? "unknown" : "failed";
      const errorCode =
        e instanceof SendOutcomeError ? e.errorCode : outcome === "unknown" ? "unexpected_unknown" : "unexpected_failed";
      lastReason = e instanceof SendError ? e.message : "想定外のエラーが発生しました";
      if (!(e instanceof SendError)) {
        log.error(`送信で想定外のエラー: ${safeErrorSummary(e)}`);
      }

      partStates[i].status = outcome;
      const marked = await runDbWithRetry(
        "部分結果",
        () => store.markPartOutcome(discordMessageId, i, outcome, errorCode),
        dbRetryDelays,
      );
      if (!marked.ok) {
        params.onDbWriteFailure?.(marked.error);
        return {
          kind: "db_failure",
          notice: `記録不全のため送信を停止しました（${formatSendSummary(partStates)}）`,
        };
      }

      if (outcome === "unknown") {
        const ok = await markSkippedFrom(i + 1);
        if (!ok) {
          return { kind: "db_failure", notice: `記録不全のため送信を停止しました（${formatSendSummary(partStates)}）` };
        }
        break;
      }
    }
  }

  const finalStatus = deriveExecutionStatus(partStates);
  const allSucceeded = finalStatus === "completed";
  const finalized = await runDbWithRetry(
    "送信完了",
    () => store.finalizeSendExecution(discordMessageId, finalStatus, allSucceeded),
    dbRetryDelays,
  );
  if (!finalized.ok) {
    params.onDbWriteFailure?.(finalized.error);
    return {
      kind: "db_failure",
      notice: `記録不全のため送信を停止しました（${formatSendSummary(partStates)}）`,
    };
  }

  if (allSucceeded) {
    return { kind: "completed", notice: null };
  }

  const summary = formatSendSummary(partStates);
  const notice =
    partStates.length === 1 && finalStatus === "failed" && lastReason
      ? `未送信：${lastReason}`
      : lastReason && finalStatus === "unknown"
        ? `送信結果：${summary}（${lastReason}。重複防止のため自動再送しません）`
        : `送信結果：${summary}`;

  return { kind: "incomplete", status: finalStatus, notice };
}
