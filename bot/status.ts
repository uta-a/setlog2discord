/**
 * 本人 DM への状態・障害通知（Discord DM 専用設計 §2・§6）。
 *
 * - 有効な DM 接続があるときだけ送信する。未開始・休止中や送信失敗時はローカルログのみ
 * - 50007 / 50278 を検知したら onDmBlocked を非同期発火し、届かない DM への再通知を繰り返さない
 * - 長時間切断や復旧などの通知は短時間の重複を抑える
 */
import { dmDeliveryBlockedCode } from "./guard";
import { log, safeErrorSummary } from "./log";
import { DmSendAbortedError } from "./posting";

export type Notifier = (text: string, opts?: { dedupeKey?: string }) => Promise<void>;

export type DmNotifierDeps = {
  /** 現在有効な DM チャンネル ID を返す。未開始・休止中は null。 */
  activeDmChannelId: () => string | null;
  sendDm: (channelId: string, text: string) => Promise<void>;
  /** 50007 / 50278 通知（同期的にゲートを閉じてから非同期に休止永続化する）。 */
  onDmBlocked: (code: 50007 | 50278) => void;
  /** 同一 dedupeKey の重複通知を抑止する時間（ms）。既定 60 秒。 */
  dedupeWindowMs?: number;
  now?: () => number;
};

export function createDmNotifier(deps: DmNotifierDeps): Notifier {
  const dedupeWindowMs = deps.dedupeWindowMs ?? 60_000;
  const now = deps.now ?? Date.now;
  const recentKeys = new Map<string, number>();

  return async (text, opts) => {
    const channelId = deps.activeDmChannelId();
    if (!channelId) {
      log.info(`DM 未有効のためローカル記録のみ: ${text}`);
      return;
    }
    if (opts?.dedupeKey) {
      const prev = recentKeys.get(opts.dedupeKey);
      const t = now();
      if (prev !== undefined && t - prev < dedupeWindowMs) return;
      recentKeys.set(opts.dedupeKey, t);
    }
    try {
      await deps.sendDm(channelId, text);
    } catch (e) {
      if (e instanceof DmSendAbortedError) return;
      const blocked = dmDeliveryBlockedCode(e);
      if (blocked !== null) {
        log.warn(`DM 通知が送信不可（code=${blocked}）のため休止へ遷移`);
        deps.onDmBlocked(blocked);
        return;
      }
      log.warn(`DM 通知に失敗（ローカル記録のみ）: ${safeErrorSummary(e)}`);
    }
  };
}
