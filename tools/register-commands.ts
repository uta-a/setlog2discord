/**
 * スラッシュコマンド（/start・/reconnect）をグローバル（USER_INSTALL・BOT_DM 限定）に安全に差分登録する（設計 §6）。
 *
 * - 登録前にグローバル一覧と旧サーバー（guild）一覧を区別して確認し、一覧取得に失敗したら変更前に停止する
 * - 無関係なグローバルコマンドの一括上書き（commands.set）や、旧サーバー登録の自動削除は行わない
 * - 管理対象 ID 未登録の同名グローバルコマンド、所有アプリ ID 欠落・不一致、種別不一致があれば停止する
 * - 新規作成・差分更新のあとでキャッシュを使わず強制読み戻し（force: true）し、ID・アプリ・種類・スコープ・オプション一致を検証する
 * - CLI 実行時は Bot と同じプロセスロックを取得し、稼働中の状態 DB 競合を防ぐ
 *
 * 使い方（Bot 停止中に実行）: pnpm register-commands
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ApplicationCommandType, Client, Events, GatewayIntentBits } from "discord.js";
import { COMMANDS, type ManagedCommandDefinition } from "../bot/commands";
import { ConfigError, loadConfig } from "../bot/config";
import { acquireProcessLock, type ProcessLock } from "../bot/lock";
import { safeErrorSummary } from "../bot/log";
import { openState, type ManagedCommandRecord } from "../bot/state";

export type RemoteCommand = {
  id: string;
  name: string;
  description: string;
  type: number;
  applicationId?: string | null;
  integrationTypes?: readonly number[] | null;
  contexts?: readonly number[] | null;
  options?: readonly unknown[] | null;
};

export type GuildCommandListing = {
  guildId: string;
  commands: RemoteCommand[];
};

export type CommandRegistryApi = {
  applicationId: string;
  fetchGlobalCommands(): Promise<RemoteCommand[]>;
  /** キャッシュを介さず（force: true）最新状態を読み戻すこと。 */
  fetchGlobalCommand(id: string): Promise<RemoteCommand | null>;
  createGlobalCommand(def: ManagedCommandDefinition): Promise<RemoteCommand>;
  editGlobalCommand(id: string, def: ManagedCommandDefinition): Promise<RemoteCommand>;
  /** 参加中サーバーの旧コマンド一覧を返す。取得失敗時は例外を投げること（空配列に握り潰さない）。 */
  fetchGuildCommands(): Promise<GuildCommandListing[]>;
};

export type ManagedCommandStore = {
  getManagedCommands(applicationId: string): Map<string, ManagedCommandRecord>;
  setManagedCommand(applicationId: string, name: string, commandId: string, commandType: number): void;
};

export class CommandRegistrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandRegistrationError";
  }
}

function sortedNumbers(nums: readonly number[] | null | undefined): number[] {
  return [...(nums ?? [])].sort((a, b) => a - b);
}

function sameNumberSet(a: readonly number[] | null | undefined, b: readonly number[] | null | undefined): boolean {
  const sa = sortedNumbers(a);
  const sb = sortedNumbers(b);
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

function matchesDefinition(cmd: RemoteCommand, appId: string, def: ManagedCommandDefinition): boolean {
  return (
    cmd.applicationId === appId &&
    cmd.name === def.name &&
    cmd.description === def.description &&
    cmd.type === def.type &&
    sameNumberSet(cmd.integrationTypes, def.integrationTypes) &&
    sameNumberSet(cmd.contexts, def.contexts) &&
    (cmd.options?.length ?? 0) === def.options.length
  );
}

export type SyncCommandAction = {
  name: string;
  commandId: string;
  action: "created" | "updated" | "unchanged";
};

export type SyncGlobalCommandsResult = {
  actions: SyncCommandAction[];
  guildReports: { guildId: string; commandNames: string[] }[];
  untouchedGlobalNames: string[];
};

export async function syncGlobalCommands(
  api: CommandRegistryApi,
  store: ManagedCommandStore,
  definitions: readonly ManagedCommandDefinition[] = COMMANDS,
): Promise<SyncGlobalCommandsResult> {
  let globalCommands: RemoteCommand[];
  let guildListings: GuildCommandListing[];
  try {
    [globalCommands, guildListings] = await Promise.all([api.fetchGlobalCommands(), api.fetchGuildCommands()]);
  } catch (e) {
    throw new CommandRegistrationError(
      `登録前のコマンド一覧取得に失敗したため変更せず停止します: ${safeErrorSummary(e)}`,
    );
  }

  const recorded = store.getManagedCommands(api.applicationId);

  const guildReports = guildListings
    .filter((g) => g.commands.length > 0)
    .map((g) => ({ guildId: g.guildId, commandNames: g.commands.map((c) => `/${c.name}`) }));

  // 1. 変更前に全管理対象の所有関係・競合を事前チェックし、問題があれば何も書き換えずに停止する
  type PlanItem =
    | { kind: "create"; def: ManagedCommandDefinition }
    | { kind: "update"; def: ManagedCommandDefinition; target: RemoteCommand }
    | { kind: "unchanged"; def: ManagedCommandDefinition; target: RemoteCommand };

  const plan: PlanItem[] = [];
  const managedNames = new Set(definitions.map((d) => d.name));

  for (const def of definitions) {
    const sameNameGlobals = globalCommands.filter((c) => c.name === def.name);
    const saved = recorded.get(def.name);

    if (sameNameGlobals.length > 1) {
      throw new CommandRegistrationError(
        `グローバルに同名のコマンド /${def.name} が複数存在するため停止します（所有関係を特定できません）`,
      );
    }

    const byName = sameNameGlobals[0];
    const byId = saved ? globalCommands.find((c) => c.id === saved.commandId) : undefined;

    if (saved) {
      if (saved.commandType !== def.type) {
        throw new CommandRegistrationError(
          `管理対象 /${def.name} の記録済み種別 (${saved.commandType}) が定義 (${def.type}) と一致しないため停止します`,
        );
      }
      if (byId && byId.name !== def.name) {
        throw new CommandRegistrationError(
          `管理対象 ID (${saved.commandId}) のコマンド名が /${def.name} と一致しないため停止します`,
        );
      }
      if (byName && byName.id !== saved.commandId) {
        throw new CommandRegistrationError(
          `管理対象 /${def.name} の既存グローバルコマンド ID (${byName.id}) が記録済み ID (${saved.commandId}) と一致しないため停止します`,
        );
      }
    }

    const target = byId ?? byName;
    if (!target) {
      plan.push({ kind: "create", def });
      continue;
    }

    // 管理 ID 未登録の同名グローバルコマンドは勝手に引き継がず停止する（H-14）
    if (!saved) {
      throw new CommandRegistrationError(
        `グローバルに管理対象 ID 未登録の同名コマンド /${def.name} (id=${target.id}) が存在するため停止します`,
      );
    }
    // 所有アプリ ID 欠落・不一致も所有不明として停止する（DS-Med-3）
    if (target.applicationId !== api.applicationId) {
      throw new CommandRegistrationError(
        `グローバルコマンド /${def.name} (id=${target.id}) の所有アプリ ID が一致しないか欠落しているため停止します`,
      );
    }
    if (target.type !== def.type) {
      throw new CommandRegistrationError(
        `グローバルコマンド /${def.name} (id=${target.id}) の種類 (${target.type}) が ChatInput (${ApplicationCommandType.ChatInput}) と異なるため停止します`,
      );
    }

    if (matchesDefinition(target, api.applicationId, def)) {
      plan.push({ kind: "unchanged", def, target });
    } else {
      plan.push({ kind: "update", def, target });
    }
  }

  // 2. 計画どおりに個別の create / edit を実行し、必ず強制読み戻しして全項目を検証する
  const actions: SyncCommandAction[] = [];
  for (const item of plan) {
    let resultCmd: RemoteCommand;
    let action: SyncCommandAction["action"];

    if (item.kind === "unchanged") {
      resultCmd = item.target;
      action = "unchanged";
    } else if (item.kind === "create") {
      resultCmd = await api.createGlobalCommand(item.def);
      action = "created";
    } else {
      resultCmd = await api.editGlobalCommand(item.target.id, item.def);
      if (resultCmd.id !== item.target.id) {
        throw new CommandRegistrationError(
          `/${item.def.name} の更新応答 ID (${resultCmd.id}) が対象 ID (${item.target.id}) と一致しません`,
        );
      }
      action = "updated";
    }

    const verified = await api.fetchGlobalCommand(resultCmd.id);
    if (!verified || verified.id !== resultCmd.id || !matchesDefinition(verified, api.applicationId, item.def)) {
      throw new CommandRegistrationError(
        `/${item.def.name} (id=${resultCmd.id}) の登録後の読み戻し検証に失敗しました`,
      );
    }

    store.setManagedCommand(api.applicationId, item.def.name, verified.id, verified.type);
    actions.push({ name: item.def.name, commandId: verified.id, action });
  }

  const untouchedGlobalNames = globalCommands.filter((c) => !managedNames.has(c.name)).map((c) => `/${c.name}`);
  return { actions, guildReports, untouchedGlobalNames };
}

async function runCli(): Promise<void> {
  const config = loadConfig(process.env, readFileSync(process.env.BOT_CONFIG ?? "bot.config.json", "utf-8"));
  const statePath = process.env.BOT_STATE ?? "data/state.sqlite";

  let lock: ProcessLock | null = null;
  if (statePath !== ":memory:") {
    lock = acquireProcessLock(`${statePath}.lock`);
  }
  const store = openState(statePath);
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once(Events.ClientReady, async (c) => {
    try {
      const app = c.application;
      if (!app) throw new CommandRegistrationError("Discord Application 情報が取得できませんでした");

      const toRemote = (cmd: {
        id: string;
        name: string;
        description: string;
        type: number;
        applicationId: string;
        integrationTypes: readonly number[] | null;
        contexts: readonly number[] | null;
        options?: readonly unknown[];
      }): RemoteCommand => ({
        id: cmd.id,
        name: cmd.name,
        description: cmd.description,
        type: cmd.type,
        applicationId: cmd.applicationId,
        integrationTypes: cmd.integrationTypes,
        contexts: cmd.contexts,
        options: cmd.options ?? [],
      });

      const api: CommandRegistryApi = {
        applicationId: app.id,
        async fetchGlobalCommands() {
          const all = await app.commands.fetch({ force: true });
          return [...all.values()].map(toRemote);
        },
        async fetchGlobalCommand(id) {
          try {
            // force: true で discord.js キャッシュを回避して実サーバーから読み戻す（H-15）
            const cmd = await app.commands.fetch(id, { force: true });
            return toRemote(cmd);
          } catch {
            return null;
          }
        },
        async createGlobalCommand(def) {
          const created = await app.commands.create(def);
          return toRemote(created);
        },
        async editGlobalCommand(id, def) {
          const edited = await app.commands.edit(id, def);
          return toRemote(edited);
        },
        async fetchGuildCommands() {
          const listings: GuildCommandListing[] = [];
          for (const guild of c.guilds.cache.values()) {
            // 取得失敗を空配列に握り潰さない（M-12）
            const cmds = await guild.commands.fetch({ force: true });
            listings.push({ guildId: guild.id, commands: [...cmds.values()].map(toRemote) });
          }
          return listings;
        },
      };

      const res = await syncGlobalCommands(api, store, COMMANDS);
      for (const a of res.actions) {
        console.log(`グローバル /${a.name} (id=${a.commandId}): ${a.action}`);
      }
      if (res.untouchedGlobalNames.length > 0) {
        console.log(`無関係なグローバルコマンドは保持: ${res.untouchedGlobalNames.join(", ")}`);
      }
      for (const g of res.guildReports) {
        console.log(`旧サーバー登録を検出（自動削除しない）: guild=${g.guildId} ${g.commandNames.join(", ")}`);
      }
    } catch (e) {
      const msg = e instanceof CommandRegistrationError || e instanceof ConfigError ? e.message : safeErrorSummary(e);
      console.error(`登録に失敗: ${msg}`);
      process.exitCode = 1;
    } finally {
      store.close();
      lock?.release();
      await c.destroy();
    }
  });

  await client.login(config.discordToken);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli();
}
