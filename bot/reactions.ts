/**
 * リアクションの双方向同期（Discord DM ↔ setlog）。
 *
 * 1. Discord → setlog（createReactionSync）：
 *    - 対象は現在の接続・DM で Bot が投稿した友達のメッセージ（posted）のみ
 *    - 追加・解除が逆転しないよう直列化し、実行直前に接続の有効状態を再検査する
 * 2. setlog → Discord（createIncomingReactionHandler）：
 *    - setlog の newReaction / reactionRemoved を受けたら、ユーザー問わず付与者の表示名を解決し、
 *      対応する DM メッセージの Components V2 カードをインプレース編集（または本人発言用カードを更新）する
 */
import { SetlogAuthError, SetlogHttpError } from "../lib/setlog/client";
import type { ReactionEvent } from "../lib/setlog/realtime";
import type { ReactionDisplayGroup } from "./components";
import { createSerialQueue } from "./lock";
import { log, safeErrorSummary } from "./log";
import type { Profile } from "./members";
import { DmBlockedError, DmSendAbortedError, FALLBACK_NAME, displayName, withTimeout } from "./posting";
import type { DiscordMessageLookup } from "./state";
import type { Notifier } from "./status";

export type ReactionAction = "add" | "remove";

export type ReactionSyncDeps = {
  /** 現在の接続・DM で Bot が投稿した友達のメッセージを引く。 */
  lookup: (discordMessageId: string) => { messageId: string; conversationId: string } | undefined;
  addReaction: (p: { conversationId: string; messageId: string; text: string }) => Promise<void>;
  removeReaction: (p: { conversationId: string; messageId: string; text: string }) => Promise<void>;
  notify: Notifier;
  /** 受信を止めている（トークン失効・アカウントロックなど）なら true。 */
  isHalted: () => boolean;
  /** 現在の接続が有効（active かつ同一 bindingId）なら true。 */
  isActive?: () => boolean;
  /** DB 照合で致命的例外が起きたときの安全停止フック。 */
  onFatalDbError?: (error: unknown) => void;
};

export type ReactionSync = (discordMessageId: string, emoji: string, action: ReactionAction) => Promise<void>;

export function createReactionSync(deps: ReactionSyncDeps): ReactionSync {
  const queue = createSerialQueue();

  return (discordMessageId, emoji, action) =>
    queue.run(async () => {
      if (deps.isActive && !deps.isActive()) return;
      let target: { messageId: string; conversationId: string } | undefined;
      try {
        target = deps.lookup(discordMessageId);
      } catch (e) {
        log.error(`リアクション対象の DB 照合に失敗: ${safeErrorSummary(e)}`);
        deps.onFatalDbError?.(e);
        return;
      }
      if (!target) return;
      const verb = action === "add" ? "add" : "remove";
      if (deps.isHalted()) {
        void deps.notify(`Could not ${verb} the reaction ${emoji} on setlog: receiving is stopped.`);
        return;
      }
      if (deps.isActive && !deps.isActive()) return;
      const p = { conversationId: target.conversationId, messageId: target.messageId, text: emoji };
      try {
        if (action === "add") await deps.addReaction(p);
        else await deps.removeReaction(p);
        log.info(`setlog のリアクションを${action === "add" ? "付けた" : "外した"}（msg=${target.messageId.slice(0, 8)}）`);
      } catch (e) {
        if (deps.isActive && !deps.isActive()) return;
        const reason =
          e instanceof SetlogAuthError
            ? "setlog token has expired"
            : e instanceof SetlogHttpError
              ? `HTTP ${e.status}`
              : "setlog unreachable";
        log.warn(`setlog のリアクションの同期に失敗（${action}）: ${safeErrorSummary(e)}`);
        void deps.notify(`Could not ${verb} the reaction ${emoji} on setlog (${reason}).`);
      }
    });
}

export type UpdateDmReactionsParams = {
  discordMessageId: string;
  setlogMessageId: string;
  reactions: ReactionDisplayGroup[];
  accentColor?: number;
};

export type UpdateDmReactions = (
  params: UpdateDmReactionsParams,
  opts?: { isActive?: () => boolean },
) => Promise<void>;

export type IncomingReactionDeps = {
  myUserId: string;
  conversationIds: readonly string[];
  lookupDiscordMessage: (setlogMessageId: string, conversationId: string) => DiscordMessageLookup;
  recordReaction: (messageId: string, emoji: string, reactorKey: string) => number;
  removeReaction: (messageId: string, emoji: string, reactorKey?: string) => number;
  listReactions: (messageId: string) => { emoji: string; reactorKey: string; updatedAt: number }[];
  profile: (userId: string) => Promise<Profile | undefined>;
  updateDmReactions: UpdateDmReactions;
  isActive: () => boolean;
  onDmBlocked?: (code: 50007 | 50278) => void;
  onFatalDbError?: (error: unknown) => void;
  nameTimeoutMs?: number;
};

/**
 * setlog からの newReaction / reactionRemoved を受け、ユーザー問わず付与者名を解決し、
 * 対応する Discord DM メッセージの Components V2 リアクション表示を更新する。
 */
export function createIncomingReactionHandler(deps: IncomingReactionDeps): (event: ReactionEvent) => Promise<void> {
  const allowedConvs = [...new Set(deps.conversationIds)];
  const allowedSet = new Set(allowedConvs);
  const nameTimeoutMs = deps.nameTimeoutMs ?? 3000;
  /** WS フレームに userName が載っていた場合のインメモリ補助キャッシュ。 */
  const knownNames = new Map<string, string>();

  function resolveDiscordMessageId(event: ReactionEvent): string | undefined {
    const candidates = event.conversationId
      ? allowedSet.has(event.conversationId)
        ? [event.conversationId]
        : []
      : allowedConvs;
    for (const convId of candidates) {
      const hit = deps.lookupDiscordMessage(event.messageId, convId);
      if (hit.status === "current") return hit.discordMessageId;
    }
    return undefined;
  }

  async function resolveReactor(reactorKey: string): Promise<{ name: string; color?: number }> {
    if (reactorKey === deps.myUserId) return { name: "自分" };
    if (reactorKey === "_default") return { name: FALLBACK_NAME };
    const profile = await withTimeout(deps.profile(reactorKey), nameTimeoutMs);
    const name = displayName(profile?.name || knownNames.get(reactorKey) || "") || FALLBACK_NAME;
    return { name, color: profile?.color };
  }

  return async (event) => {
    if (!deps.isActive()) return;

    let discordMessageId: string | undefined;
    try {
      discordMessageId = resolveDiscordMessageId(event);
    } catch (e) {
      log.error(`setlog リアクションのメッセージ照合に失敗: ${safeErrorSummary(e)}`);
      deps.onFatalDbError?.(e);
      return;
    }
    if (!discordMessageId) return;

    const reactorKey = event.userId ?? event.reactionId;
    if (reactorKey && event.userName) {
      knownNames.set(reactorKey, event.userName);
    }

    let currentRows: { emoji: string; reactorKey: string; updatedAt: number }[];
    try {
      if (event.action === "add") {
        deps.recordReaction(event.messageId, event.emoji, reactorKey ?? "_default");
      } else {
        deps.removeReaction(event.messageId, event.emoji, reactorKey);
      }
      currentRows = deps.listReactions(event.messageId);
    } catch (e) {
      log.error(`setlog リアクション状態の DB 記録に失敗: ${safeErrorSummary(e)}`);
      deps.onFatalDbError?.(e);
      return;
    }

    if (!deps.isActive()) return;

    // 絵文字ごとに付与者名を解決してグループ化（付与順を維持）
    const byEmoji = new Map<string, string[]>();
    let accentColor: number | undefined;
    const resolvedCache = new Map<string, { name: string; color?: number }>();

    for (const row of currentRows) {
      let info = resolvedCache.get(row.reactorKey);
      if (!info) {
        info = await resolveReactor(row.reactorKey);
        resolvedCache.set(row.reactorKey, info);
      }
      if (accentColor === undefined && info.color !== undefined) accentColor = info.color;
      let list = byEmoji.get(row.emoji);
      if (!list) {
        list = [];
        byEmoji.set(row.emoji, list);
      }
      if (!list.includes(info.name)) list.push(info.name);
    }

    const reactions: ReactionDisplayGroup[] = [...byEmoji.entries()].map(([emoji, names]) => ({ emoji, names }));

    if (!deps.isActive()) return;

    try {
      await deps.updateDmReactions(
        {
          discordMessageId,
          setlogMessageId: event.messageId,
          reactions,
          accentColor,
        },
        { isActive: deps.isActive },
      );
      log.info(
        `Discord のリアクション表示を更新（${event.action}、msg=${event.messageId.slice(0, 8)}、${reactions.length} 種）`,
      );
    } catch (e) {
      if (e instanceof DmSendAbortedError) return;
      if (e instanceof DmBlockedError) {
        log.warn(`Discord リアクション表示の更新が DM 送信不可（code=${e.code}）`);
        deps.onDmBlocked?.(e.code);
        return;
      }
      log.warn(`Discord のリアクション表示更新に失敗（${event.action}）: ${safeErrorSummary(e)}`);
    }
  };
}
