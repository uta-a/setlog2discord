/**
 * Discord Components V2 のカード生成・インプレース編集（リアクション表示）。
 *
 * - 友達の投稿（テキスト・クリップ・写真・音声）をすべて統一された Components V2 カード（Container）で表示する
 * - setlog からのリアクション追加・解除時は、既存メッセージの Container 末尾に
 *   Separator + スタイリッシュなリアクション行（例: `-# 😂 **はる・たろう**  ·  ❤️ **自分**`）を
 *   インプレース編集で反映・更新・削除する
 * - 本人自身の DM 発言（Discord 仕様上 Bot が直接編集不可）には、1 件のコンパクトな Components V2 カードを返信し、
 *   以降は同じカードを編集（全解除時は削除）する
 */
import {
  ComponentType,
  ContainerBuilder,
  EmbedBuilder,
  SeparatorSpacingSize,
  escapeMarkdown,
  type APIContainerComponent,
  type APIComponentInContainer,
  type Embed,
} from "discord.js";
import { truncateUtf16, type EmbedPost } from "./posting";

export const DEFAULT_ACCENT_COLOR = 0x8a8f98;
const REACTION_LINE_MAX_UTF16 = 3800;

export type ReactionDisplayGroup = {
  emoji: string;
  names: string[];
};

export type AttachmentRef = {
  id: string;
  name: string;
  url: string;
};

function escText(s: string): string {
  return escapeMarkdown(s, { heading: true, maskedLink: true, bulletedList: true, numberedList: true });
}

/**
 * 絵文字ごとのリアクション付与者一覧を、スタイリッシュな 1 行サブテキストへ整形する。
 * 例: `-# 😂 **はる・たろう**  ·  ❤️ **自分**`
 */
export function formatReactionLine(groups: readonly ReactionDisplayGroup[]): string | null {
  const chunks: string[] = [];
  for (const g of groups) {
    const emoji = g.emoji.trim();
    if (!emoji || g.names.length === 0) continue;
    const names = [...new Set(g.names.map((n) => escText(n.trim() || "メンバー")))];
    chunks.push(`${emoji} **${names.join("・")}**`);
  }
  if (chunks.length === 0) return null;
  return truncateUtf16(`-# ${chunks.join("  ·  ")}`, REACTION_LINE_MAX_UTF16);
}

/** 友達の新着投稿（テキスト・クリップ・写真・音声）を Components V2 の ContainerBuilder として組み立てる。 */
export function buildPostContainer(post: EmbedPost): ContainerBuilder {
  const card = new ContainerBuilder().setAccentColor(post.color ?? DEFAULT_ACCENT_COLOR);
  const headerBase = `**${escText(post.authorName)}**  ·  ${escText(post.groupName)}`;

  if (post.layout === "clip") {
    card.addTextDisplayComponents((t) => t.setContent(headerBase));
    if (post.legacyReply) {
      card.addTextDisplayComponents((t) => t.setContent("-# 切り替え前の投稿への返信"));
    }
    if (post.caption) {
      const title = post.caption
        .split("\n")
        .map((line) => `### ${escText(line)}`)
        .join("\n");
      card.addTextDisplayComponents((t) => t.setContent(title));
    }
    if (post.asFile) {
      card.addFileComponents((f) => f.setURL(`attachment://${post.video.name}`));
    } else {
      card.addMediaGalleryComponents((g) => g.addItems((i) => i.setURL(`attachment://${post.video.name}`)));
    }
    return card;
  }

  const timeTag = post.timestamp !== undefined ? `  ·  <t:${Math.floor(post.timestamp / 1000)}:t>` : "";
  card.addTextDisplayComponents((t) => t.setContent(`${headerBase}${timeTag}`));
  card.addTextDisplayComponents((t) => t.setContent(truncateUtf16(post.description, 4000)));
  if (post.video) {
    card.addMediaGalleryComponents((g) => g.addItems((i) => i.setURL(`attachment://${post.video!.name}`)));
  }
  return card;
}

/**
 * Discord GET レスポンスの CDN URL を、編集用 PATCH で安全に参照できる `attachment://<filename>` へ戻す。
 * Components V2 では msg.attachments が空になるため、URL パス（/attachments/<ch>/<attId>/<filename>）や
 * 既知のファイル名（FileComponent の name 等）からも元のファイル名を復元する。
 */
export function normalizeAttachmentUrl(
  url: string,
  attachments: readonly AttachmentRef[],
  fallbackFilename?: string,
): string {
  if (url.startsWith("attachment://")) return url;
  const baseUrl = url.split("?")[0];
  for (const att of attachments) {
    if (att.url.split("?")[0] === baseUrl || baseUrl.includes(`/${att.id}/`)) {
      return `attachment://${att.name}`;
    }
  }
  try {
    const parsed = new URL(url);
    const isDiscordCdn = parsed.hostname === "cdn.discordapp.com" || parsed.hostname === "media.discordapp.net";
    if (isDiscordCdn) {
      const m = /^\/attachments\/\d+\/\d+\/([^/]+)$/.exec(parsed.pathname);
      if (m?.[1]) {
        return `attachment://${decodeURIComponent(m[1])}`;
      }
      if (fallbackFilename) {
        return `attachment://${fallbackFilename}`;
      }
    }
  } catch {
    // 非 URL 文字列ならそのまま返す
  }
  return url;
}

function sanitizeContainerChild(
  comp: APIComponentInContainer,
  attachments: readonly AttachmentRef[],
): APIComponentInContainer | null {
  switch (comp.type) {
    case ComponentType.TextDisplay:
      return { type: ComponentType.TextDisplay, content: comp.content };
    case ComponentType.MediaGallery:
      return {
        type: ComponentType.MediaGallery,
        items: comp.items.map((item) => ({
          media: { url: normalizeAttachmentUrl(item.media.url, attachments) },
          ...(item.description ? { description: item.description } : {}),
          ...(item.spoiler ? { spoiler: true } : {}),
        })),
      };
    case ComponentType.File: {
      const fileName = typeof (comp as { name?: unknown }).name === "string" ? (comp as { name: string }).name : undefined;
      return {
        type: ComponentType.File,
        file: { url: normalizeAttachmentUrl(comp.file.url, attachments, fileName) },
        ...(comp.spoiler ? { spoiler: true } : {}),
      };
    }
    case ComponentType.Separator:
      return {
        type: ComponentType.Separator,
        ...(comp.divider !== undefined ? { divider: comp.divider } : {}),
        ...(comp.spacing !== undefined ? { spacing: comp.spacing } : {}),
      };
    default:
      return comp;
  }
}

/**
 * 既存の Components V2 Container JSON の末尾リアクション欄（Separator 以降）を差し替える。
 * リアクションが 0 件になった場合はリアクション欄ごと取り除いて元のカードに戻す。
 */
export function applyReactionsToContainer(
  container: APIContainerComponent,
  attachments: readonly AttachmentRef[],
  groups: readonly ReactionDisplayGroup[],
): APIContainerComponent {
  // 本体側には Separator を入れない設計のため、最後の Separator 以降をリアクション欄として扱う
  let cutIndex = container.components.length;
  for (let i = container.components.length - 1; i >= 0; i--) {
    if (container.components[i].type === ComponentType.Separator) {
      cutIndex = i;
      break;
    }
  }

  const baseChildren: APIComponentInContainer[] = [];
  for (const child of container.components.slice(0, cutIndex)) {
    const cleaned = sanitizeContainerChild(child, attachments);
    if (cleaned) baseChildren.push(cleaned);
  }

  const line = formatReactionLine(groups);
  if (line) {
    baseChildren.push(
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      { type: ComponentType.TextDisplay, content: line },
    );
  }

  return {
    type: ComponentType.Container,
    ...(container.accent_color !== undefined && container.accent_color !== null
      ? { accent_color: container.accent_color }
      : {}),
    ...(container.spoiler ? { spoiler: true } : {}),
    components: baseChildren,
  };
}

/** 本人発言（Bot が直接編集不可）に返信するコンパクトな Components V2 リアクションカードを作る。 */
export function buildStandaloneReactionContainer(
  groups: readonly ReactionDisplayGroup[],
  accentColor?: number,
): ContainerBuilder | null {
  const line = formatReactionLine(groups);
  if (!line) return null;
  return new ContainerBuilder()
    .setAccentColor(accentColor ?? DEFAULT_ACCENT_COLOR)
    .addTextDisplayComponents((t) => t.setContent(line));
}

const LEGACY_REACTION_FIELD_NAME = "リアクション";

/** 更新前に投稿された旧 Embed メッセージ向けのフォールバック編集。 */
export function applyReactionsToLegacyEmbed(
  embed: Embed,
  groups: readonly ReactionDisplayGroup[],
): EmbedBuilder {
  const builder = EmbedBuilder.from(embed);
  const existing = (embed.fields ?? []).filter((f) => f.name !== LEGACY_REACTION_FIELD_NAME);
  const chunks: string[] = [];
  for (const g of groups) {
    const emoji = g.emoji.trim();
    if (!emoji || g.names.length === 0) continue;
    const names = [...new Set(g.names.map((n) => escText(n.trim() || "メンバー")))];
    chunks.push(`${emoji} **${names.join("・")}**`);
  }
  if (chunks.length > 0) {
    existing.push({
      name: LEGACY_REACTION_FIELD_NAME,
      value: truncateUtf16(chunks.join("  ·  "), 1024),
      inline: false,
    });
  }
  builder.setFields(existing);
  return builder;
}
