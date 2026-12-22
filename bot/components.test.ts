import { ComponentType, MessageFlags, SeparatorSpacingSize, type APIContainerComponent } from "discord.js";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACCENT_COLOR,
  THUMBNAIL_SIZE_SMALL,
  applyReactionsToContainer,
  applyReactionsToEmbed,
  buildPostMessage,
  buildStandaloneReactionContainer,
  formatReactionLine,
  normalizeAttachmentUrl,
} from "./components";
import { USER_ACCENT_PALETTE, userAccentColor } from "./members";

describe("bot/components（Components V2 カード・リアクション表示）", () => {
  it("formatReactionLine は絵文字ごとに付与者名を並べて Markdown エスケープする", () => {
    expect(formatReactionLine([])).toBeNull();
    expect(
      formatReactionLine([
        { emoji: "😂", names: ["はる", "たろう"] },
        { emoji: "❤️", names: ["自分"] },
      ]),
    ).toBe("-# 😂 **はる・たろう**  ·  ❤️ **自分**");

    expect(formatReactionLine([{ emoji: "🔥", names: ["*悪用* [link](x)"] }])).toBe(
      "-# 🔥 **\\*悪用\\* \\[link](x)**",
    );
  });

  const sender = {
    authorId: "u-1",
    authorName: "はる",
    groupName: "いつものメンバー",
    timestamp: Date.parse("2026-01-01T15:05:59.999Z"),
  };
  const avatar = { name: "avatar.png", data: Buffer.from("img") };

  it("テキストは Embed の投稿者名の左にアイコンを付け、日本時間を表示する", () => {
    const message = buildPostMessage({ ...sender, avatar, description: "駅前に着いたよ", color: 0x65ea7b });
    expect(message.flags).toBeUndefined();
    expect(message.components).toBeUndefined();
    expect(message.files).toEqual([{ name: "avatar.png", attachment: avatar.data }]);
    const embed = message.embeds![0].toJSON();
    expect(embed).toMatchObject({
      author: { name: "はる・いつものメンバー・00:05", icon_url: "attachment://avatar.png" },
      description: "駅前に着いたよ",
      color: 0x65ea7b,
    });
    const updated = applyReactionsToEmbed(embed, [{ emoji: "❤️", names: ["自分"] }]).toJSON();
    expect(updated.author).toEqual(embed.author);
    expect(updated.fields?.[0].value).toBe("❤️ **自分**");
  });

  it("アイコン無し・長いグループ名でも時刻が残り、添付は不要", () => {
    const message = buildPostMessage({ ...sender, groupName: "組".repeat(300), description: "本文" });
    expect(message.files).toEqual([]);
    const author = message.embeds![0].toJSON().author!;
    expect(author.icon_url).toBeUndefined();
    expect(author.name).toBe(`はる・${"組".repeat(247)}・00:05`);
  });

  it("動画は Medium のアイコン、グループ名の横に setlog の時刻、下にキャプションと動画を表示する", () => {
    const video = { name: "clip.mp4", data: Buffer.from("x") };
    const message = buildPostMessage({
      ...sender, layout: "clip", isVideo: true, legacyReply: true, caption: "夕焼け", avatar, video,
    });
    expect(message.flags).toBe(MessageFlags.IsComponentsV2);
    expect(message.embeds).toBeUndefined();
    expect(message.files.map((f) => f.name)).toEqual(["avatar.png", "clip.mp4"]);
    const clipWithAvatar = message.components![0];
    expect(clipWithAvatar.accent_color).toBe(userAccentColor("u-1"));
    expect(USER_ACCENT_PALETTE).toContain(clipWithAvatar.accent_color);
    expect(clipWithAvatar.accent_color).not.toBe(DEFAULT_ACCENT_COLOR);
    expect(clipWithAvatar.components).toEqual([
      {
        type: ComponentType.Section,
        components: [
          { type: ComponentType.TextDisplay, content: "**はる**・いつものメンバー・<t:1767279959:t>" },
          { type: ComponentType.TextDisplay, content: "-# 切り替え前の投稿への返信" },
          { type: ComponentType.TextDisplay, content: "### 夕焼け" },
        ],
        accessory: {
          type: ComponentType.Thumbnail,
          media: { url: "attachment://avatar.png" },
          size: 3,
        },
      },
      {
        type: ComponentType.MediaGallery,
        items: [{ media: { url: "attachment://clip.mp4" } }],
      },
    ]);
  });

  it("写真は Small のまま、アイコン無しの音声でもグループの隣に時刻を表示する", () => {
    const photo = buildPostMessage({
      ...sender, layout: "clip", isVideo: false, avatar, video: { name: "photo.jpg", data: Buffer.from("photo") },
    });
    expect(photo.components![0].components[0]).toMatchObject({
      accessory: { size: 4 },
      components: [{ content: "**はる**・いつものメンバー・<t:1767279959:t>" }],
    });
    const audio = buildPostMessage({
      ...sender, layout: "clip", isVideo: false, asFile: true, video: { name: "voice.mp3", data: Buffer.from("audio") },
    });
    expect(audio.components![0].components).toEqual([
      { type: ComponentType.TextDisplay, content: "**はる**・いつものメンバー・<t:1767279959:t>" },
      { type: ComponentType.File, file: { url: "attachment://voice.mp3" } },
    ]);
  });

  it("applyReactionsToContainer は既存添付の CDN URL を attachment:// に戻しつつ末尾のリアクション欄を追加・更新・削除する", () => {
    const fetchedContainer: APIContainerComponent = {
      type: ComponentType.Container,
      accent_color: 0x65ea7b,
      components: [
        { type: ComponentType.TextDisplay, content: "**はる**  ·  いつものメンバー" },
        {
          type: ComponentType.MediaGallery,
          items: [
            {
              media: {
                url: "https://cdn.discordapp.com/attachments/100/999/clip.mp4?ex=abc&is=def&hm=ghi",
              },
            },
          ],
        },
      ],
    };
    const attachments = [
      {
        id: "999",
        name: "clip.mp4",
        url: "https://cdn.discordapp.com/attachments/100/999/clip.mp4?ex=abc&is=def&hm=ghi",
      },
    ];

    // 1. 初回リアクション追加
    const added = applyReactionsToContainer(fetchedContainer, attachments, [{ emoji: "😂", names: ["たろう"] }]);
    expect(added.accent_color).toBe(0x65ea7b);
    expect(added.components).toEqual([
      { type: ComponentType.TextDisplay, content: "**はる**  ·  いつものメンバー" },
      {
        type: ComponentType.MediaGallery,
        items: [{ media: { url: "attachment://clip.mp4" } }],
      },
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      { type: ComponentType.TextDisplay, content: "-# 😂 **たろう**" },
    ]);

    // 2. さらに別の人が追加 → 既存の Separator 以降を重複させずに差し替え
    const updated = applyReactionsToContainer(added, attachments, [
      { emoji: "😂", names: ["たろう", "自分"] },
      { emoji: "❤️", names: ["はる"] },
    ]);
    expect(updated.components).toHaveLength(4);
    expect(updated.components[3]).toEqual({
      type: ComponentType.TextDisplay,
      content: "-# 😂 **たろう・自分**  ·  ❤️ **はる**",
    });

    // 3. 全解除 → Separator とリアクション行が消えて元のカードに戻る
    const cleared = applyReactionsToContainer(updated, attachments, []);
    expect(cleared.components).toHaveLength(2);
    expect(cleared.components.map((c) => c.type)).toEqual([ComponentType.TextDisplay, ComponentType.MediaGallery]);
  });

  it("applyReactionsToContainer は Section 内 Thumbnail の CDN URL を attachment:// に戻し size を保持する", () => {
    const fetchedContainer = {
      type: ComponentType.Container,
      accent_color: 0x65ea7b,
      components: [
        {
          type: ComponentType.Section,
          id: 2,
          components: [
            { type: ComponentType.TextDisplay, id: 3, content: "**はる**  ·  いつものメンバー" },
            { type: ComponentType.TextDisplay, id: 4, content: "駅前に着いたよ" },
          ],
          accessory: {
            type: ComponentType.Thumbnail,
            id: 5,
            media: {
              url: "https://cdn.discordapp.com/attachments/100/888/avatar.jpg?ex=abc&is=def&hm=ghi",
              proxy_url: "https://media.discordapp.net/attachments/100/888/avatar.jpg",
              width: 256,
              height: 256,
            },
            size: THUMBNAIL_SIZE_SMALL,
          },
        },
      ],
    } as unknown as APIContainerComponent;

    const updated = applyReactionsToContainer(fetchedContainer, [], [{ emoji: "❤️", names: ["自分"] }]);
    expect(updated.components).toEqual([
      {
        type: ComponentType.Section,
        components: [
          { type: ComponentType.TextDisplay, content: "**はる**  ·  いつものメンバー" },
          { type: ComponentType.TextDisplay, content: "駅前に着いたよ" },
        ],
        accessory: {
          type: ComponentType.Thumbnail,
          media: { url: "attachment://avatar.jpg" },
          size: THUMBNAIL_SIZE_SMALL,
        },
      },
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      { type: ComponentType.TextDisplay, content: "-# ❤️ **自分**" },
    ]);
  });

  it("buildStandaloneReactionContainer と normalizeAttachmentUrl が正しく動く", () => {
    expect(buildStandaloneReactionContainer([])).toBeNull();
    const standalone = buildStandaloneReactionContainer([{ emoji: "✨", names: ["はる"] }], 0x123456)?.toJSON();
    expect(standalone?.accent_color).toBe(0x123456);
    expect(standalone?.components).toEqual([{ type: ComponentType.TextDisplay, content: "-# ✨ **はる**" }]);

    expect(
      normalizeAttachmentUrl("https://cdn.discordapp.com/attachments/1/555/voice.mp3?ex=1", [
        { id: "555", name: "voice.mp3", url: "https://cdn.discordapp.com/attachments/1/555/voice.mp3?ex=2" },
      ]),
    ).toBe("attachment://voice.mp3");

    // Components V2 では msg.attachments が空でも CDN URL から attachment://<filename> を復元できる
    expect(
      normalizeAttachmentUrl(
        "https://cdn.discordapp.com/attachments/100000000000000001/200000000000000002/setlog-20261222-0244-abcd1234.jpg?ex=1&is=2&hm=3",
        [],
      ),
    ).toBe("attachment://setlog-20261222-0244-abcd1234.jpg");
  });
});
