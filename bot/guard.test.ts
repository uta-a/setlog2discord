import { ChannelType, MessageReferenceType, MessageType } from "discord.js";
import { describe, expect, it } from "vitest";
import {
  canUseDmCommand,
  classifyDmReaction,
  classifyIncomingDmMessage,
  dmDeliveryBlockedCode,
  isOwnerDmChannel,
  type BindingSnapshot,
  type IncomingDmMessageInput,
} from "./guard";

const OWNER = "100000000000000002";
const DM_CH = "200000000000000001";

const activeBinding: BindingSnapshot = {
  bindingId: "bind-1",
  status: "active",
  dmChannelId: DM_CH,
  activatedAt: 10_000,
};

const baseMsg: IncomingDmMessageInput = {
  guildId: null,
  channelId: DM_CH,
  channelType: ChannelType.DM,
  recipientId: OWNER,
  authorId: OWNER,
  isBot: false,
  isWebhook: false,
  isSystem: false,
  isInteraction: false,
  messageType: MessageType.Default,
  hasReference: false,
  referenceType: null,
  referenceMessageId: null,
  referenceChannelId: null,
  referenceGuildId: null,
  hasMessageSnapshots: false,
  hasStickers: false,
  createdTimestamp: 20_000,
};

describe("dmDeliveryBlockedCode", () => {
  it("50007 と 50278 だけを DM 送信不可として検出する", () => {
    expect(dmDeliveryBlockedCode({ code: 50007 })).toBe(50007);
    expect(dmDeliveryBlockedCode({ code: 50278 })).toBe(50278);
    expect(dmDeliveryBlockedCode({ code: 50013 })).toBeNull();
    expect(dmDeliveryBlockedCode(new Error("network"))).toBeNull();
  });
});

describe("isOwnerDmChannel / canUseDmCommand", () => {
  it("本人の 1 対 1 DM だけを許可し、グループ DM や旧サーバー・他人を拒否する", () => {
    expect(isOwnerDmChannel({ guildId: null, channelType: ChannelType.DM, recipientId: OWNER }, OWNER)).toBe(true);
    expect(isOwnerDmChannel({ guildId: null, channelType: ChannelType.GroupDM, recipientId: OWNER }, OWNER)).toBe(false);
    expect(isOwnerDmChannel({ guildId: null, channelType: ChannelType.DM, recipientId: "999" }, OWNER)).toBe(false);
    expect(isOwnerDmChannel({ guildId: "123", channelType: ChannelType.GuildText, recipientId: null }, OWNER)).toBe(false);

    expect(
      canUseDmCommand({ userId: OWNER, guildId: null, channelId: DM_CH, channelType: ChannelType.DM, recipientId: OWNER }, OWNER),
    ).toBe(true);
    expect(
      canUseDmCommand(
        { userId: OWNER, guildId: "100000000000000001", channelId: DM_CH, channelType: ChannelType.GuildText, recipientId: null },
        OWNER,
      ),
    ).toBe(false);
    expect(
      canUseDmCommand({ userId: "999", guildId: null, channelId: DM_CH, channelType: ChannelType.DM, recipientId: "999" }, OWNER),
    ).toBe(false);
  });
});

describe("classifyIncomingDmMessage（§2・§4 / R5）", () => {
  it("有効化後の本人 1 対 1 DM の通常投稿と返信（referenceType 省略含む）を send に分類する", () => {
    expect(classifyIncomingDmMessage(baseMsg, OWNER, activeBinding)).toEqual({ action: "send", replyToDiscordId: undefined });
    expect(
      classifyIncomingDmMessage(
        {
          ...baseMsg,
          messageType: MessageType.Reply,
          hasReference: true,
          referenceType: MessageReferenceType.Default,
          referenceMessageId: "d-parent",
          referenceChannelId: DM_CH,
        },
        OWNER,
        activeBinding,
      ),
    ).toEqual({ action: "send", replyToDiscordId: "d-parent" });
    // Discord API で message_reference.type が省略（null/undefined）されても Reply + messageId なら返信として扱う
    expect(
      classifyIncomingDmMessage(
        {
          ...baseMsg,
          messageType: MessageType.Reply,
          hasReference: true,
          referenceType: null,
          referenceMessageId: "d-parent-2",
          referenceChannelId: DM_CH,
        },
        OWNER,
        activeBinding,
      ),
    ).toEqual({ action: "send", replyToDiscordId: "d-parent-2" });
  });

  it("無効な返信（Reply で参照 ID 欠落・別チャンネル・別サーバー・未知 referenceType）は通常投稿に読み替えず reject_invalid（H-11）", () => {
    expect(
      classifyIncomingDmMessage(
        { ...baseMsg, messageType: MessageType.Reply, hasReference: false, referenceMessageId: null },
        OWNER,
        activeBinding,
      ).action,
    ).toBe("reject_invalid");
    expect(
      classifyIncomingDmMessage(
        { ...baseMsg, messageType: MessageType.Reply, hasReference: true, referenceMessageId: "d-other", referenceChannelId: "other-dm" },
        OWNER,
        activeBinding,
      ).action,
    ).toBe("reject_invalid");
    expect(
      classifyIncomingDmMessage(
        { ...baseMsg, messageType: MessageType.Reply, hasReference: true, referenceMessageId: "d-other", referenceGuildId: "123" },
        OWNER,
        activeBinding,
      ).action,
    ).toBe("reject_invalid");
    expect(
      classifyIncomingDmMessage(
        { ...baseMsg, messageType: MessageType.Reply, hasReference: true, referenceType: 99, referenceMessageId: "d-x" },
        OWNER,
        activeBinding,
      ).action,
    ).toBe("reject_invalid");
  });

  it("未開始・休止・有効化前・転送・スタンプ・他人/グループDM/サーバーを仕様どおり分類する", () => {
    expect(classifyIncomingDmMessage(baseMsg, OWNER, null)).toEqual({ action: "reject_unbound" });
    expect(classifyIncomingDmMessage(baseMsg, OWNER, { ...activeBinding, status: "paused" })).toEqual({
      action: "ignore_paused",
    });
    expect(classifyIncomingDmMessage({ ...baseMsg, createdTimestamp: 9_999 }, OWNER, activeBinding)).toEqual({
      action: "ignore",
    });
    expect(
      classifyIncomingDmMessage({ ...baseMsg, referenceType: MessageReferenceType.Forward }, OWNER, activeBinding).action,
    ).toBe("reject_invalid");
    expect(classifyIncomingDmMessage({ ...baseMsg, hasMessageSnapshots: true }, OWNER, activeBinding).action).toBe(
      "reject_invalid",
    );
    expect(classifyIncomingDmMessage({ ...baseMsg, hasStickers: true }, OWNER, activeBinding).action).toBe("reject_invalid");
    expect(classifyIncomingDmMessage({ ...baseMsg, authorId: "999", recipientId: "999" }, OWNER, activeBinding)).toEqual({
      action: "ignore",
    });
    expect(classifyIncomingDmMessage({ ...baseMsg, channelType: ChannelType.GroupDM }, OWNER, activeBinding)).toEqual({
      action: "ignore",
    });
    expect(
      classifyIncomingDmMessage({ ...baseMsg, guildId: "111", channelType: ChannelType.GuildText, recipientId: null }, OWNER, activeBinding),
    ).toEqual({ action: "ignore" });
    expect(classifyIncomingDmMessage({ ...baseMsg, isBot: true }, OWNER, activeBinding)).toEqual({ action: "ignore" });
    expect(classifyIncomingDmMessage({ ...baseMsg, isInteraction: true }, OWNER, activeBinding)).toEqual({ action: "ignore" });
  });
});

describe("classifyDmReaction", () => {
  const baseReaction = {
    guildId: null,
    channelId: DM_CH,
    channelType: ChannelType.DM,
    recipientId: OWNER,
    userId: OWNER,
    isBot: false,
    emojiId: null,
    emojiName: "👍🏽",
  };

  it("有効な本人 1 対 1 DM の標準絵文字だけを返し、独自絵文字・休止・他人・サーバーは無視する", () => {
    expect(classifyDmReaction(baseReaction, OWNER, activeBinding)).toBe("👍🏽");
    expect(classifyDmReaction({ ...baseReaction, emojiId: "123", emojiName: "custom" }, OWNER, activeBinding)).toBeUndefined();
    expect(classifyDmReaction(baseReaction, OWNER, { ...activeBinding, status: "paused" })).toBeUndefined();
    expect(classifyDmReaction({ ...baseReaction, userId: "999" }, OWNER, activeBinding)).toBeUndefined();
    expect(classifyDmReaction({ ...baseReaction, channelType: ChannelType.GroupDM }, OWNER, activeBinding)).toBeUndefined();
  });
});
