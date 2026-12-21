/**
 * スラッシュコマンドの定義（Discord DM 専用設計 §6）。
 *
 * - グローバル登録・USER_INSTALL・BOT_DM 限定
 * - 起動時には再登録しない（tools/register-commands.ts で差分登録する）
 * - 実行時の本人確認は毎回ハンドラ側で行う
 */
import { ApplicationCommandType, ApplicationIntegrationType, InteractionContextType } from "discord.js";

export type ManagedCommandDefinition = {
  name: string;
  description: string;
  type: ApplicationCommandType.ChatInput;
  integrationTypes: ApplicationIntegrationType[];
  contexts: InteractionContextType[];
  /** 引数なしコマンドであることを明示し、不要な既存オプションの残留を検知・除去する。 */
  options: [];
};

/** 本人との 1 対 1 DM で setlog との送受信を開始・再開するコマンド。 */
export const START_COMMAND: ManagedCommandDefinition = {
  name: "start",
  description: "setlog との DM 送受信を開始・再開する",
  type: ApplicationCommandType.ChatInput,
  integrationTypes: [ApplicationIntegrationType.UserInstall],
  contexts: [InteractionContextType.BotDM],
  options: [],
};

/** setlog にすぐつなぎ直すコマンド（有効時のみ。休止は解除しない）。 */
export const RECONNECT_COMMAND: ManagedCommandDefinition = {
  name: "reconnect",
  description: "setlog にすぐつなぎ直す（有効時のみ。休止は解除しない）",
  type: ApplicationCommandType.ChatInput,
  integrationTypes: [ApplicationIntegrationType.UserInstall],
  contexts: [InteractionContextType.BotDM],
  options: [],
};

export const COMMANDS: ManagedCommandDefinition[] = [START_COMMAND, RECONNECT_COMMAND];
