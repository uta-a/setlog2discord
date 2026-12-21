import { ComponentType, SeparatorSpacingSize, type APIContainerComponent } from "discord.js";
import { describe, expect, it } from "vitest";
import {
  applyReactionsToContainer,
  buildPostContainer,
  buildStandaloneReactionContainer,
  formatReactionLine,
  normalizeAttachmentUrl,
} from "./components";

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

  it("buildPostContainer はテキスト投稿もクリップ投稿も Components V2 Container で組み立てる", () => {
    const textCard = buildPostContainer({
      authorId: "u-1",
      authorName: "はる",
      groupName: "いつものメンバー",
      description: "駅前に着いたよ",
      color: 0x65ea7b,
      timestamp: 1_766_337_000_000,
    }).toJSON();

    expect(textCard.type).toBe(ComponentType.Container);
    expect(textCard.accent_color).toBe(0x65ea7b);
    expect(textCard.components).toHaveLength(2);
    expect(textCard.components[0]).toEqual({
      type: ComponentType.TextDisplay,
      content: "**はる**  ·  いつものメンバー  ·  <t:1766337000:t>",
    });
    expect(textCard.components[1]).toEqual({
      type: ComponentType.TextDisplay,
      content: "駅前に着いたよ",
    });

    const clipCard = buildPostContainer({
      layout: "clip",
      authorId: "u-1",
      authorName: "はる",
      groupName: "いつものメンバー",
      caption: "夕焼け",
      video: { name: "clip.mp4", data: Buffer.from("x") },
    }).toJSON();
    expect(clipCard.type).toBe(ComponentType.Container);
    expect(clipCard.components.map((c) => c.type)).toEqual([
      ComponentType.TextDisplay,
      ComponentType.TextDisplay,
      ComponentType.MediaGallery,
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
