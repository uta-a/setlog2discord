/**
 * Bot のエントリポイント（Discord DM 専用設計）。
 *
 * - 本人と Bot の 1 対 1 DM を 1 つの setlog グループに直結する
 * - サーバー権限確認・自動退出・Webhook・起動時コマンド登録は行わない
 * - 単一プロセスロックを取り、起動・/start・休止・停止を直列化する
 * - 通常の起動・停止はローカルログのみ
 */
import { readFileSync } from "node:fs";
import {
  ChannelType,
  Client,
  ComponentType,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  type APIContainerComponent,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type User,
} from "discord.js";
import { SetlogAuthError, SetlogClient } from "../lib/setlog/client";
import { downloadAttachment } from "./attachments";
import { RECONNECT_COMMAND, START_COMMAND } from "./commands";
import {
  applyReactionsToContainer,
  applyReactionsToLegacyEmbed,
  buildPostContainer,
  buildStandaloneReactionContainer,
} from "./components";
import { ConfigError, loadConfig, type BotConfig } from "./config";
import {
  createDmController,
  type DmCommandContext,
  type VerifyOwnerDmResult,
  type VerifySetlogAccountResult,
} from "./controller";
import { canUseDmCommand, dmDeliveryBlockedCode } from "./guard";
import { loadKeyring } from "./keys";
import { acquireProcessLock, type ProcessLock } from "./lock";
import { log, safeErrorSummary } from "./log";
import { AttachmentTooLargeError, DmBlockedError, DmSendAbortedError, type PostEmbed } from "./posting";
import type { ReactionAction, UpdateDmReactions } from "./reactions";
import { startReceiver } from "./receiver";
import { MAX_MEDIA_BYTES, type OutgoingPart } from "./sender";
import { openState, type StateStore } from "./state";
import { createDmNotifier } from "./status";

const SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;

function readConfig(): BotConfig {
  const path = process.env.BOT_CONFIG ?? "bot.config.json";
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    throw new ConfigError(`設定ファイルが読めない: ${path}（bot.config.example.json をコピーして作る）`);
  }
  return loadConfig(process.env, text);
}

function parseMigrationSince(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  throw new ConfigError("環境変数 BOT_MIGRATION_SINCE の形式が不正（エポック ms または ISO 8601 時刻を指定してください）");
}

function isTooLarge(e: unknown): boolean {
  return e instanceof DiscordAPIError && (e.status === 413 || e.code === 40005);
}

async function resolveDmChannelMeta(
  client: Client,
  channelId: string | null,
  existingChannel: {
    type?: ChannelType;
    partial?: boolean;
    fetch?: () => Promise<unknown>;
    recipientId?: string | null;
    recipient?: { id: string } | null;
  } | null,
): Promise<{ channelType: ChannelType | null; recipientId: string | null }> {
  let ch = existingChannel;
  try {
    if (ch?.partial && typeof ch.fetch === "function") {
      ch = (await ch.fetch()) as typeof ch;
    } else if (!ch && channelId) {
      ch = (await client.channels.fetch(channelId)) as typeof ch;
    }
  } catch {
    return { channelType: ch?.type ?? null, recipientId: null };
  }
  if (!ch) return { channelType: null, recipientId: null };
  const channelType = ch.type ?? null;
  const recipientId = channelType === ChannelType.DM ? (ch.recipientId ?? ch.recipient?.id ?? null) : null;
  return { channelType, recipientId };
}

/** キャッシュを避けて（force: true）本人との 1 対 1 DM チャンネルを独立検証する（M-02）。 */
async function verifyOwnerDm(client: Client, dmChannelId: string, ownerUserId: string): Promise<VerifyOwnerDmResult> {
  try {
    const ch = await client.channels.fetch(dmChannelId, { force: true });
    if (!ch) return { ok: false, kind: "mismatch", reason: "DM チャンネルが見つかりません" };
    if (ch.type !== ChannelType.DM) return { ok: false, kind: "mismatch", reason: "1 対 1 DM チャンネルではありません" };
    const recipientId = ch.recipientId ?? ch.recipient?.id ?? null;
    if (recipientId !== ownerUserId) {
      return { ok: false, kind: "mismatch", reason: "DM の相手が設定した本人と一致しません" };
    }
    const user = await client.users.fetch(ownerUserId, { force: true });
    const ownerDm = await user.createDM(true);
    if (ownerDm.id !== dmChannelId) {
      return { ok: false, kind: "mismatch", reason: "本人の DM チャンネル ID が一致しません" };
    }
    return { ok: true, dmChannelId: ownerDm.id };
  } catch (e) {
    const blocked = dmDeliveryBlockedCode(e);
    if (blocked !== null) return { ok: false, kind: "blocked", code: blocked };
    if (e instanceof DiscordAPIError && (e.code === 10003 || e.code === 10013)) {
      return { ok: false, kind: "mismatch", reason: `Discord error ${e.code}` };
    }
    return { ok: false, kind: "transient", reason: safeErrorSummary(e) };
  }
}

async function verifySetlogAccount(config: BotConfig): Promise<VerifySetlogAccountResult> {
  const client = new SetlogClient({ apiKey: config.setlog.apiKey, token: config.setlog.token });
  try {
    const profile = await client.getProfile();
    return { ok: true, userId: profile.userId };
  } catch (e) {
    if (e instanceof SetlogAuthError) {
      return { ok: false, kind: "auth", reason: "setlog_auth" };
    }
    return { ok: false, kind: "transient", reason: safeErrorSummary(e) };
  }
}

/** 本人 DM へ Bot 名義でテキスト・クリップ・写真・音声をすべて Components V2 カードとして投稿する。 */
function embedPoster(client: Client, dmChannelId: string, isActive: () => boolean): PostEmbed {
  return async (post, nonce, callOpts) => {
    const stillActive = () => isActive() && (callOpts?.isActive ? callOpts.isActive() : true);
    if (!stillActive()) throw new DmSendAbortedError();
    const ch = await client.channels.fetch(dmChannelId);
    if (!stillActive()) throw new DmSendAbortedError();
    if (!ch || ch.type !== ChannelType.DM || !ch.isSendable()) {
      throw new Error("投稿先の DM チャンネルに送信できない");
    }
    const card = buildPostContainer(post);
    const files = [
      ...(post.avatar ? [{ attachment: post.avatar.data, name: post.avatar.name }] : []),
      ...(post.video ? [{ attachment: post.video.data, name: post.video.name }] : []),
    ];

    try {
      return (
        await ch.send({
          allowedMentions: { parse: [], repliedUser: false },
          components: [card],
          files,
          flags: MessageFlags.IsComponentsV2,
          nonce,
          enforceNonce: true,
          reply: post.replyTo ? { messageReference: post.replyTo, failIfNotExists: false } : undefined,
        })
      ).id;
    } catch (e) {
      const blocked = dmDeliveryBlockedCode(e);
      if (blocked !== null) throw new DmBlockedError(blocked);
      if (isTooLarge(e)) throw new AttachmentTooLargeError();
      throw e;
    }
  };
}

/**
 * setlog のリアクション（誰がどの絵文字を付けたか）を Components V2 でスタイリッシュに反映する。
 * - Bot 自身の Components V2 投稿：既存メッセージの Container 末尾をインプレース編集
 * - Bot 自身の旧 Embed 投稿：Embed のリアクション欄をフォールバック編集
 * - 本人自身の DM 発言（編集不可）：1 件のコンパクトな Components V2 カードを返信し、以降は同じカードを編集（全解除時は削除）
 */
function dmReactionUpdater(
  client: Client,
  store: StateStore,
  bindingId: string,
  dmChannelId: string,
  isActive: () => boolean,
): UpdateDmReactions {
  return async ({ discordMessageId, setlogMessageId, reactions, accentColor }, callOpts) => {
    const stillActive = () => isActive() && (callOpts?.isActive ? callOpts.isActive() : true);
    if (!stillActive()) throw new DmSendAbortedError();
    const ch = await client.channels.fetch(dmChannelId);
    if (!stillActive()) throw new DmSendAbortedError();
    if (!ch || ch.type !== ChannelType.DM || !ch.isSendable()) {
      throw new Error("リアクション対象の DM チャンネルにアクセスできない");
    }

    try {
      const msg = await ch.messages.fetch({ message: discordMessageId, force: true });
      if (!stillActive()) throw new DmSendAbortedError();

      const isBotMessage = client.user !== null && msg.author.id === client.user.id;
      if (isBotMessage) {
        if (msg.flags.has(MessageFlags.IsComponentsV2)) {
          const top = msg.components.find((c) => c.type === ComponentType.Container);
          if (!top) return;
          const attachments = [...msg.attachments.values()].map((a) => ({ id: a.id, name: a.name, url: a.url }));
          const updated = applyReactionsToContainer(top.toJSON() as APIContainerComponent, attachments, reactions);
          // Components V2 では msg.attachments が空になり得るため、attachments: [] を送ると添付が削除される。
          // 添付があるときだけ明示保持し、空のときは attachments フィールド自体を省略する。
          await msg.edit({
            components: [updated],
            flags: MessageFlags.IsComponentsV2,
            ...(attachments.length > 0 ? { attachments: attachments.map((a) => ({ id: a.id })) } : {}),
            allowedMentions: { parse: [], repliedUser: false },
          });
          return;
        }
        if (msg.embeds.length > 0) {
          const updatedEmbed = applyReactionsToLegacyEmbed(msg.embeds[0], reactions);
          await msg.edit({
            embeds: [updatedEmbed],
            allowedMentions: { parse: [], repliedUser: false },
          });
          return;
        }
        return;
      }

      // 本人自身の DM 発言：Discord 仕様上 Bot は直接編集できないため、専用の Components V2 カードを返信・編集・削除する
      const existingCardId = store.getReactionCardMessageId(bindingId, setlogMessageId);
      const card = buildStandaloneReactionContainer(reactions, accentColor);
      if (!card) {
        if (existingCardId) {
          await ch.messages.delete(existingCardId).catch((e) => {
            if (!(e instanceof DiscordAPIError && e.code === 10008)) throw e;
          });
          store.deleteReactionCardMessageId(bindingId, setlogMessageId);
        }
        return;
      }

      if (existingCardId) {
        try {
          const cardMsg = await ch.messages.fetch({ message: existingCardId, force: true });
          if (!stillActive()) throw new DmSendAbortedError();
          await cardMsg.edit({
            components: [card],
            flags: MessageFlags.IsComponentsV2,
            allowedMentions: { parse: [], repliedUser: false },
          });
          return;
        } catch (e) {
          if (e instanceof DmSendAbortedError) throw e;
          if (!(e instanceof DiscordAPIError && e.code === 10008)) throw e;
          store.deleteReactionCardMessageId(bindingId, setlogMessageId);
        }
      }

      if (!stillActive()) throw new DmSendAbortedError();
      const sentCard = await ch.send({
        components: [card],
        flags: MessageFlags.IsComponentsV2,
        reply: { messageReference: discordMessageId, failIfNotExists: false },
        allowedMentions: { parse: [], repliedUser: false },
      });
      store.setReactionCardMessageId(bindingId, setlogMessageId, sentCard.id);
    } catch (e) {
      if (e instanceof DmSendAbortedError) throw e;
      const blocked = dmDeliveryBlockedCode(e);
      if (blocked !== null) throw new DmBlockedError(blocked);
      if (e instanceof DiscordAPIError && e.code === 10008) {
        log.warn("リアクション対象の Discord メッセージが削除済みのためスキップ");
        return;
      }
      throw e;
    }
  };
}

async function sendNormalDm(
  client: Client,
  dmChannelId: string,
  content: string,
  opts?: { isAllowed?: () => boolean },
): Promise<void> {
  if (opts?.isAllowed && !opts.isAllowed()) throw new DmSendAbortedError();
  const ch = await client.channels.fetch(dmChannelId);
  if (opts?.isAllowed && !opts.isAllowed()) throw new DmSendAbortedError();
  if (!ch || ch.type !== ChannelType.DM || !ch.isSendable()) {
    throw new Error("DM チャンネルに送信できない");
  }
  await ch.send({ content, allowedMentions: { parse: [], repliedUser: false } });
}

async function replyToDmMessage(
  client: Client,
  dmChannelId: string,
  messageId: string,
  content: string,
  opts?: { isAllowed?: () => boolean },
): Promise<void> {
  if (opts?.isAllowed && !opts.isAllowed()) throw new DmSendAbortedError();
  const ch = await client.channels.fetch(dmChannelId);
  if (opts?.isAllowed && !opts.isAllowed()) throw new DmSendAbortedError();
  if (!ch || ch.type !== ChannelType.DM || !ch.isSendable()) {
    throw new Error("DM チャンネルに返信できない");
  }
  await ch.send({
    content,
    allowedMentions: { parse: [], repliedUser: false },
    reply: { messageReference: messageId, failIfNotExists: false },
  });
}

async function main(): Promise<void> {
  const config = readConfig();
  const migrationSince = parseMigrationSince(process.env.BOT_MIGRATION_SINCE);
  const migrationAccountRaw = process.env.BOT_MIGRATION_ACCOUNT_ID?.trim();
  if (migrationAccountRaw && migrationAccountRaw !== config.setlog.userId) {
    throw new ConfigError("環境変数 BOT_MIGRATION_ACCOUNT_ID が SETLOG_USER_ID と一致しません");
  }
  const legacyOwnerAccountId = migrationAccountRaw || undefined;
  const statePath = process.env.BOT_STATE ?? "data/state.sqlite";

  let lock: ProcessLock | null = null;
  if (statePath !== ":memory:") {
    lock = acquireProcessLock(`${statePath}.lock`);
    process.on("exit", () => lock?.release());
  }

  let store: StateStore;
  try {
    store = openState(statePath);
  } catch (e) {
    lock?.release();
    throw new Error(`状態ストアを開けません（安全のため停止）: ${safeErrorSummary(e)}`);
  }

  const keyring = loadKeyring(process.env);
  log.info(`鍵を復元（${keyring.size} 件）`);

  const client = new Client({
    intents: [GatewayIntentBits.DirectMessages, GatewayIntentBits.DirectMessageReactions],
    partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
  });

  let controller: ReturnType<typeof createDmController> | null = null;

  client.on(Events.MessageCreate, async (msg) => {
    if (!controller) return;
    if (msg.guildId !== null) return;
    if (msg.author.bot || msg.webhookId !== null || msg.system) return;
    if (msg.author.id !== config.ownerUserId) return;

    const { channelType, recipientId } = await resolveDmChannelMeta(
      client,
      msg.channelId,
      msg.channel as Parameters<typeof resolveDmChannelMeta>[2],
    );
    const text = msg.content.trim();
    const parts: OutgoingPart[] = [
      ...(text ? [{ kind: "text" as const, text: msg.content }] : []),
      ...msg.attachments.map(
        (a): OutgoingPart => ({
          kind: "media",
          name: a.name,
          mimeType: a.contentType?.split(";")[0].trim() ?? null,
          size: a.size,
          url: a.url,
          width: a.width,
          height: a.height,
          load: () => downloadAttachment(a.url, { maxBytes: MAX_MEDIA_BYTES }),
        }),
      ),
    ];

    await controller.handleDmMessage({
      messageId: msg.id,
      guildId: msg.guildId,
      channelId: msg.channelId,
      channelType,
      recipientId,
      authorId: msg.author.id,
      isBot: msg.author.bot,
      isWebhook: msg.webhookId !== null,
      isSystem: msg.system,
      isInteraction: msg.interactionMetadata !== null,
      messageType: msg.type,
      hasReference: msg.reference !== null,
      referenceType: msg.reference?.type ?? null,
      referenceMessageId: msg.reference?.messageId ?? null,
      referenceChannelId: msg.reference?.channelId ?? null,
      referenceGuildId: msg.reference?.guildId ?? null,
      hasMessageSnapshots: msg.messageSnapshots.size > 0,
      hasStickers: msg.stickers.size > 0,
      createdTimestamp: msg.createdTimestamp,
      parts,
    });
  });

  const onReaction = (action: ReactionAction) => async (reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) => {
    if (!controller) return;
    if (reaction.message.guildId !== null) return;
    if (user.id !== config.ownerUserId) return;
    if (user.bot) return;

    const { channelType, recipientId } = await resolveDmChannelMeta(
      client,
      reaction.message.channelId,
      reaction.message.channel as Parameters<typeof resolveDmChannelMeta>[2],
    );

    try {
      await controller.handleDmReaction(
        {
          guildId: reaction.message.guildId,
          channelId: reaction.message.channelId,
          channelType,
          recipientId,
          userId: user.id,
          isBot: Boolean(user.bot),
          emojiId: reaction.emoji.id,
          emojiName: reaction.emoji.name,
          messageId: reaction.message.id,
        },
        action,
      );
    } catch (e) {
      log.error(`リアクションの同期で想定外のエラー: ${safeErrorSummary(e)}`);
    }
  };
  client.on(Events.MessageReactionAdd, onReaction("add"));
  client.on(Events.MessageReactionRemove, onReaction("remove"));

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName !== START_COMMAND.name && interaction.commandName !== RECONNECT_COMMAND.name) return;

    try {
      const { channelType, recipientId } =
        interaction.guildId === null
          ? await resolveDmChannelMeta(
              client,
              interaction.channelId,
              interaction.channel as Parameters<typeof resolveDmChannelMeta>[2],
            )
          : { channelType: interaction.channel?.type ?? null, recipientId: null };

      const ctx: DmCommandContext = {
        userId: interaction.user.id,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        channelType,
        recipientId,
      };

      if (!canUseDmCommand(ctx, config.ownerUserId)) {
        await interaction.reply({ content: "このコマンドは本人の 1 対 1 DM でのみ使用できます。", flags: MessageFlags.Ephemeral });
        return;
      }

      if (!controller) {
        await interaction.reply({ content: "Bot は起動処理中です。少し待ってから再度お試しください。", flags: MessageFlags.Ephemeral });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const res =
        interaction.commandName === START_COMMAND.name
          ? await controller.handleStartCommand(ctx)
          : await controller.handleReconnectCommand(ctx);
      await interaction.editReply({ content: res.content });
    } catch (e) {
      log.warn(`/${interaction.commandName} の応答に失敗: ${safeErrorSummary(e)}`);
    }
  });

  let stopping = false;
  async function shutdown(code: number): Promise<void> {
    if (stopping) return;
    stopping = true;
    log.info("Bot を停止します");
    if (controller) {
      await Promise.race([
        controller.shutdown().catch((e) => log.error(`コントローラの停止に失敗: ${safeErrorSummary(e)}`)),
        new Promise<void>((r) => setTimeout(r, SHUTDOWN_DRAIN_TIMEOUT_MS)),
      ]);
    }
    try {
      store.close();
    } catch (e) {
      log.warn(`状態ストアのクローズに失敗: ${safeErrorSummary(e)}`);
    }
    lock?.release();
    await client.destroy();
    process.exit(code);
  }
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));

  client.once(Events.ClientReady, async (c) => {
    log.info(`Discord に接続: ${c.user.tag}`);

    const notify = createDmNotifier({
      activeDmChannelId: () => controller?.activeDmChannelId() ?? null,
      sendDm: (channelId, text) =>
        sendNormalDm(c, channelId, text, { isAllowed: () => controller?.activeDmChannelId() === channelId }),
      onDmBlocked: (code) => {
        controller?.triggerDmBlocked(code);
      },
    });

    controller = createDmController({
      config,
      botId: c.user.id,
      store,
      verifyOwnerDm: (dmChannelId, ownerUserId) => verifyOwnerDm(c, dmChannelId, ownerUserId),
      verifySetlogAccount: () => verifySetlogAccount(config),
      sendNormalDm: (dmChannelId, content, opts) => sendNormalDm(c, dmChannelId, content, opts),
      replyToDmMessage: (dmChannelId, messageId, content, opts) =>
        replyToDmMessage(c, dmChannelId, messageId, content, opts),
      pauseMarkerPath: statePath !== ":memory:" ? `${statePath}.paused` : undefined,
      onFatalDbError: () => {
        void shutdown(1);
      },
      createReceiver: ({ binding, isActive, onDmBlocked, onFatalDbError, onRecovered, startedAt }) =>
        startReceiver(config, notify, {
          store,
          binding: {
            bindingId: binding.bindingId,
            dmChannelId: binding.dmChannelId,
            ownerUserId: binding.ownerUserId,
          },
          isActive,
          onDmBlocked,
          onFatalDbError,
          onRecovered,
          startedAt,
          keyring,
          post: embedPoster(c, binding.dmChannelId, isActive),
          updateDmReactions: dmReactionUpdater(c, store, binding.bindingId, binding.dmChannelId, isActive),
          migrationSince,
          legacyOwnerAccountId,
        }),
    });

    try {
      await controller.startup();
    } catch (e) {
      log.error(`起動時の状態復元・検証に失敗（安全のため停止）: ${safeErrorSummary(e)}`);
      await shutdown(1);
    }
  });

  await client.login(config.discordToken);
}

main().catch((e) => {
  log.error(e instanceof ConfigError ? e.message : safeErrorSummary(e));
  process.exit(1);
});
