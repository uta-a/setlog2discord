/**
 * Discord DM で友達の投稿に付け外しした標準絵文字リアクションを setlog に同期する（Discord DM 専用設計 §2・§4）。
 *
 * - 対象は現在の接続・DM で Bot が投稿した友達のメッセージ（posted）のみ
 * - 同一メッセージへの追加・解除が逆転しないよう直列化し、実行直前に接続の有効状態を再検査する
 * - 失敗したら DM に通知する（自動再送しない）
 */
import { SetlogAuthError, SetlogHttpError } from "../lib/setlog/client";
import { createSerialQueue } from "./lock";
import { log, safeErrorSummary } from "./log";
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
