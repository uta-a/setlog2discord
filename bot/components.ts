/**
 * Discord DM のカード生成・インプレース編集（リアクション表示）。
 *
 * - テキストは Embed の投稿者欄に左アイコン、メディアは Components V2 の Section に Thumbnail を表示する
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
  MessageFlags,
  SeparatorSpacingSize,
  escapeMarkdown,
  type APIComponentInContainer,
  type APIContainerComponent,
  type APIEmbed,
  type APITextDisplayComponent,
  type APIThumbnailComponent,
} from "discord.js";
import { userAccentColor } from "./members";
import { truncateUtf16, type EmbedPost } from "./posting";

export const DEFAULT_ACCENT_COLOR = 0x8a8f98;
const THUMBNAIL_SIZE_MEDIUM = 3;
export const THUMBNAIL_SIZE_SMALL = 4;
// Embed の投稿者名では Discord の <t:…> が展開されない。
const textTime = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const REACTION_LINE_MAX_UTF16 = 3800;

/** discord-api-types の更新前でも Thumbnail.size を型安全に扱うための補助型。 */
type ThumbnailWithSize = APIThumbnailComponent & { size?: number };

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

/** Embed と Components V2 は同じメッセージで併用できないため、添付とフラグもここで決める。 */
export function buildPostMessage(post: EmbedPost) {
  const color = post.color ?? (post.authorId ? userAccentColor(post.authorId) : DEFAULT_ACCENT_COLOR);
  const files = post.avatar ? [{ attachment: post.avatar.data, name: post.avatar.name }] : [];
  const icon = post.avatar && `attachment://${post.avatar.name}`;

  if (post.layout !== "clip") {
    const time = textTime.format(post.timestamp);
    // 投稿者名の上限 256 文字でも末尾の時刻を残す。
    const group = truncateUtf16(post.groupName, 256 - post.authorName.length - time.length - 2);
    const embed = new EmbedBuilder()
      .setColor(color)
      .setAuthor({ name: `${post.authorName}・${group}・${time}`, iconURL: icon })
      .setDescription(post.description);
    return { embeds: [embed], files };
  }

  const texts: APITextDisplayComponent[] = [{
    type: ComponentType.TextDisplay,
    content: `**${escText(post.authorName)}**・${escText(post.groupName)}・<t:${Math.floor(post.timestamp / 1000)}:t>`,
  }];
  if (post.legacyReply) {
    texts.push({ type: ComponentType.TextDisplay, content: "-# 切り替え前の投稿への返信" });
  }
  if (post.caption) {
    const title = post.caption
      .split("\n")
      .map((line) => `### ${escText(line)}`)
      .join("\n");
    texts.push({ type: ComponentType.TextDisplay, content: title });
  }

  const components: APIComponentInContainer[] = [];
  if (icon) {
    const thumbnail: ThumbnailWithSize = {
      type: ComponentType.Thumbnail,
      media: { url: icon },
      size: post.isVideo ? THUMBNAIL_SIZE_MEDIUM : THUMBNAIL_SIZE_SMALL,
    };
    components.push({
      type: ComponentType.Section,
      components: texts,
      accessory: thumbnail,
    });
  } else {
    components.push(...texts);
  }

  files.push({ attachment: post.video.data, name: post.video.name });
  const media = { url: `attachment://${post.video.name}` };
  components.push(post.asFile
    ? { type: ComponentType.File, file: media }
    : { type: ComponentType.MediaGallery, items: [{ media }] });

  const card: APIContainerComponent = { type: ComponentType.Container, accent_color: color, components };
  return { components: [card], files, flags: MessageFlags.IsComponentsV2 as const };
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
    case ComponentType.Section: {
      const children: APITextDisplayComponent[] = comp.components.map((c) => ({
        type: ComponentType.TextDisplay,
        content: c.content,
      }));
      const acc = comp.accessory;
      if (acc.type === ComponentType.Thumbnail) {
        const size = (acc as ThumbnailWithSize).size;
        const thumbnail: ThumbnailWithSize = {
          type: ComponentType.Thumbnail,
          media: { url: normalizeAttachmentUrl(acc.media.url, attachments) },
          ...(acc.description ? { description: acc.description } : {}),
          ...(acc.spoiler ? { spoiler: true } : {}),
          ...(typeof size === "number" ? { size } : {}),
        };
        return {
          type: ComponentType.Section,
          components: children,
          accessory: thumbnail,
        };
      }
      return {
        type: ComponentType.Section,
        components: children,
        accessory: acc,
      };
    }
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

const REACTION_FIELD_NAME = "リアクション";

/** テキストと旧 Embed の投稿者欄・本文を残し、リアクション欄だけを更新する。 */
export function applyReactionsToEmbed(
  embed: APIEmbed,
  groups: readonly ReactionDisplayGroup[],
): EmbedBuilder {
  const builder = EmbedBuilder.from(embed);
  const existing = (embed.fields ?? []).filter((f) => f.name !== REACTION_FIELD_NAME);
  const chunks: string[] = [];
  for (const g of groups) {
    const emoji = g.emoji.trim();
    if (!emoji || g.names.length === 0) continue;
    const names = [...new Set(g.names.map((n) => escText(n.trim() || "メンバー")))];
    chunks.push(`${emoji} **${names.join("・")}**`);
  }
  if (chunks.length > 0) {
    existing.push({
      name: REACTION_FIELD_NAME,
      value: truncateUtf16(chunks.join("  ·  "), 1024),
      inline: false,
    });
  }
  builder.setFields(existing);
  return builder;
}
