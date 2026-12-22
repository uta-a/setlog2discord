/**
 * メンバーのプロフィール（名前・アイコン・色）の解決（設計書6章）。
 * WebSocket のメッセージには senderName が無いので、GET collections の参加者から userId で引く。
 *
 * - 知らない userId が来たら取り直す。取り直しても見つからなかった人は、minRefreshMs（既定 5 分）あけるまで取り直さない
 * - アイコンはメディア CDN にある（暗号化されていない。拡張子は .heic でも中身は JPEG だった。実測 2026-11-19）。
 *   Discord に URL を渡さず、取得した画像を添付ファイルとして Components V2 の Thumbnail に表示する。画像はパスごとにメモリに持つ
 * - 取得に失敗しても投げない（名前やアイコンが分からないだけで投稿を落とさない）
 */
import { createHash } from "node:crypto";
import { parseTintColor } from "../lib/setlog/media";
import { log, safeErrorSummary } from "./log";

/** Discord のダーク・ライト両テーマで識別しやすいユーザー別アクセントカラー（16色）。 */
export const USER_ACCENT_PALETTE = [
  0xe74c3c, // Coral Red
  0xe67e22, // Orange
  0xf1c40f, // Sunflower
  0x2ecc71, // Emerald
  0x1abc9c, // Turquoise
  0x00bcd4, // Cyan
  0x3498db, // Sky Blue
  0x5865f2, // Blurple
  0x9b59b6, // Amethyst
  0xe91e63, // Magenta
  0xff6b81, // Rose
  0xa3cb38, // Lime
  0xfd9644, // Apricot
  0x45aaf2, // Azure
  0xa55eea, // Violet
  0x26de81, // Mint
] as const;

/** userId から決定的にパレット色を選ぶ。used を渡すと未使用の色を優先して衝突を避ける。 */
export function userAccentColor(userId: string, used?: ReadonlySet<number>): number {
  const start = createHash("sha256").update(userId).digest().readUInt32BE(0) % USER_ACCENT_PALETTE.length;
  if (used && used.size < USER_ACCENT_PALETTE.length) {
    for (let i = 0; i < USER_ACCENT_PALETTE.length; i++) {
      const candidate = USER_ACCENT_PALETTE[(start + i) % USER_ACCENT_PALETTE.length];
      if (!used.has(candidate)) return candidate;
    }
  }
  return USER_ACCENT_PALETTE[start];
}

export type Participant = { userId: string; name: string; avatarUrl: string | null; tintColor?: string | null };

export type Profile = { name: string; avatarPath?: string; color?: number };

export type AvatarImage = { data: Buffer; ext: "jpg" | "png" | "webp" | "gif" };

export type MemberDirectory = {
  profile(userId: string): Promise<Profile | undefined>;
  avatar(path: string): Promise<AvatarImage | undefined>;
};

/** 先頭のバイトで画像の種類を見る。Discord が表示できない形式なら undefined。 */
export function sniffImage(data: Buffer): AvatarImage["ext"] | undefined {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpg";
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  if (data.length >= 6 && data.subarray(0, 3).toString("ascii") === "GIF") return "gif";
  return undefined;
}

export function createMemberDirectory(
  fetchParticipants: () => Promise<Participant[]>,
  fetchImage: (path: string) => Promise<Buffer>,
  opts: { minRefreshMs?: number; now?: () => number; maxAvatars?: number } = {},
): MemberDirectory {
  const minRefreshMs = opts.minRefreshMs ?? 5 * 60_000;
  const now = opts.now ?? Date.now;
  const maxAvatars = opts.maxAvatars ?? 200;
  const profiles = new Map<string, Profile>();
  /** 取り直しても見つからなかった userId と、その時刻（同じ人で何度も取り直さない）。 */
  const missing = new Map<string, number>();
  /** アイコン画像。取得に失敗したパスは null（アイコンが変わればパスも変わる）。 */
  const avatars = new Map<string, AvatarImage | null>();
  let inflight: Promise<void> | null = null;

  function refresh(): Promise<void> {
    inflight ??= (async () => {
      try {
        // 同一 userId が複数コレクションに出る場合は後のエントリで統合する
        const byId = new Map<string, Participant>();
        for (const p of await fetchParticipants()) {
          byId.set(p.userId, p);
        }
        // 他ユーザーと重複していない tintColor だけを採用し、未設定・重複ユーザーには固有のパレット色を割り当てる
        const tintCounts = new Map<number, number>();
        const parsedTints = new Map<string, number>();
        for (const [userId, p] of byId) {
          const parsed = parseTintColor(p.tintColor);
          if (parsed !== undefined) {
            parsedTints.set(userId, parsed);
            tintCounts.set(parsed, (tintCounts.get(parsed) ?? 0) + 1);
          }
        }
        const usedColors = new Set<number>();
        const needFallback: Participant[] = [];
        for (const [userId, p] of byId) {
          const tint = parsedTints.get(userId);
          if (tint !== undefined && tintCounts.get(tint) === 1) {
            usedColors.add(tint);
            profiles.set(userId, { name: p.name, avatarPath: p.avatarUrl || undefined, color: tint });
          } else {
            needFallback.push(p);
          }
        }
        needFallback.sort((a, b) => a.userId.localeCompare(b.userId));
        for (const p of needFallback) {
          const color = userAccentColor(p.userId, usedColors);
          usedColors.add(color);
          profiles.set(p.userId, { name: p.name, avatarPath: p.avatarUrl || undefined, color });
        }
      } catch (e) {
        log.warn(`メンバーの取得に失敗: ${safeErrorSummary(e)}`);
      }
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  return {
    async profile(userId) {
      if (!profiles.has(userId)) {
        // 初めて見る userId（新しく入った友達など）は間隔に関係なく 1 回取り直す。
        // 見つからなかった人は minRefreshMs あけてから
        const lastMiss = missing.get(userId);
        if (lastMiss === undefined || now() - lastMiss >= minRefreshMs) {
          await refresh();
          if (!profiles.has(userId)) missing.set(userId, now());
        }
      }
      return profiles.get(userId);
    },

    async avatar(path) {
      if (avatars.has(path)) return avatars.get(path) ?? undefined;
      let image: AvatarImage | null = null;
      try {
        const data = await fetchImage(path);
        const ext = sniffImage(data);
        if (ext) image = { data, ext };
        else log.warn("アイコンが表示できない形式なので使わない");
      } catch (e) {
        // 一時的な失敗は覚えない（次の投稿でもう一度取りに行く）
        log.warn(`アイコンの取得に失敗: ${safeErrorSummary(e)}`);
        return undefined;
      }
      if (avatars.size >= maxAvatars) avatars.delete(avatars.keys().next().value!);
      avatars.set(path, image);
      return image ?? undefined;
    },
  };
}
