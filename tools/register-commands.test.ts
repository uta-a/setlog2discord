import { ApplicationCommandType, ApplicationIntegrationType, InteractionContextType } from "discord.js";
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../bot/commands";
import { openState } from "../bot/state";
import {
  CommandRegistrationError,
  syncGlobalCommands,
  type CommandRegistryApi,
  type GuildCommandListing,
  type RemoteCommand,
} from "./register-commands";

const APP_ID = "900000000000000001";

function mockRegistry(
  initialGlobals: RemoteCommand[],
  guilds: GuildCommandListing[] = [],
  over: Partial<CommandRegistryApi> = {},
) {
  const globals = new Map<string, RemoteCommand>(initialGlobals.map((c) => [c.id, { ...c }]));
  let seq = 100;
  const created: string[] = [];
  const edited: string[] = [];

  const api: CommandRegistryApi = {
    applicationId: APP_ID,
    async fetchGlobalCommands() {
      return [...globals.values()];
    },
    async fetchGlobalCommand(id) {
      return globals.get(id) ?? null;
    },
    async createGlobalCommand(def) {
      const id = `cmd-${++seq}`;
      const cmd: RemoteCommand = {
        id,
        name: def.name,
        description: def.description,
        type: def.type,
        applicationId: APP_ID,
        integrationTypes: [...def.integrationTypes],
        contexts: [...def.contexts],
        options: [],
      };
      globals.set(id, cmd);
      created.push(def.name);
      return cmd;
    },
    async editGlobalCommand(id, def) {
      const existing = globals.get(id)!;
      const updated: RemoteCommand = {
        ...existing,
        name: def.name,
        description: def.description,
        type: def.type,
        integrationTypes: [...def.integrationTypes],
        contexts: [...def.contexts],
        options: [],
      };
      globals.set(id, updated);
      edited.push(def.name);
      return updated;
    },
    async fetchGuildCommands() {
      return guilds;
    },
    ...over,
  };

  return { api, globals, created, edited };
}

describe("syncGlobalCommands（§6 / R6・H-14・H-15・M-12・M-13）", () => {
  it("COMMANDS 定義は USER_INSTALL かつ BOT_DM 限定でオプションなし", () => {
    expect(COMMANDS.map((c) => c.name)).toEqual(["start", "reconnect"]);
    for (const c of COMMANDS) {
      expect(c.type).toBe(ApplicationCommandType.ChatInput);
      expect(c.integrationTypes).toEqual([ApplicationIntegrationType.UserInstall]);
      expect(c.contexts).toEqual([InteractionContextType.BotDM]);
      expect(c.options).toEqual([]);
    }
  });

  it("新規作成・差分更新（不要オプション除去含む）・読み戻し検証を行い、無関係グローバルや旧サーバーには触れない", async () => {
    const store = openState(":memory:");
    const unrelated: RemoteCommand = {
      id: "cmd-unrelated",
      name: "ping",
      description: "other tool",
      type: ApplicationCommandType.ChatInput,
      applicationId: APP_ID,
      integrationTypes: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.Guild],
      options: [],
    };
    const guildListings: GuildCommandListing[] = [
      {
        guildId: "100000000000000001",
        commands: [
          {
            id: "g-cmd-1",
            name: "reconnect",
            description: "old guild reconnect",
            type: ApplicationCommandType.ChatInput,
            applicationId: APP_ID,
          },
        ],
      },
    ];
    const reg = mockRegistry([unrelated], guildListings);

    const r1 = await syncGlobalCommands(reg.api, store, COMMANDS);
    expect(r1.actions.map((a) => [a.name, a.action])).toEqual([
      ["start", "created"],
      ["reconnect", "created"],
    ]);
    expect(r1.untouchedGlobalNames).toEqual(["/ping"]);
    expect(r1.guildReports).toEqual([{ guildId: "100000000000000001", commandNames: ["/reconnect"] }]);
    expect(reg.globals.has("cmd-unrelated")).toBe(true);

    // 既存管理コマンドに不要オプションが残っていたら差分更新対象になる（M-13）
    const startId = store.getManagedCommands(APP_ID).get("start")!.commandId;
    reg.globals.get(startId)!.options = [{ name: "stale", required: true }];
    const r2 = await syncGlobalCommands(reg.api, store, COMMANDS);
    expect(r2.actions.map((a) => [a.name, a.action])).toEqual([
      ["start", "updated"],
      ["reconnect", "unchanged"],
    ]);
    store.close();
  });

  it("管理 ID 未登録の同名グローバルコマンドは、USER_INSTALL+BOT_DM 一致でも勝手に引き継がず停止する（H-14）", async () => {
    const store = openState(":memory:");
    const reg = mockRegistry([
      {
        id: "cmd-unmanaged",
        name: "start",
        description: COMMANDS[0].description,
        type: ApplicationCommandType.ChatInput,
        applicationId: APP_ID,
        integrationTypes: [ApplicationIntegrationType.UserInstall],
        contexts: [InteractionContextType.BotDM],
        options: [],
      },
    ]);
    await expect(syncGlobalCommands(reg.api, store, COMMANDS)).rejects.toThrow(CommandRegistrationError);
    expect(reg.created).toEqual([]);
    expect(reg.edited).toEqual([]);
    store.close();
  });

  it("旧サーバー一覧取得失敗・所有アプリ ID 欠落・保存種別不一致・読み戻し検証失敗では停止する（M-12・M-13）", async () => {
    const store = openState(":memory:");

    // 1. 旧サーバー一覧取得失敗
    const regGuildErr = mockRegistry([], [], {
      fetchGuildCommands: async () => {
        throw new Error("Missing Access");
      },
    });
    await expect(syncGlobalCommands(regGuildErr.api, store, COMMANDS)).rejects.toThrow(CommandRegistrationError);
    expect(regGuildErr.created).toEqual([]);

    // 2. 所有アプリ ID 欠落（記録済み ID でも停止）
    store.setManagedCommand(APP_ID, "start", "cmd-no-app", ApplicationCommandType.ChatInput);
    const regNoApp = mockRegistry([
      {
        id: "cmd-no-app",
        name: "start",
        description: COMMANDS[0].description,
        type: ApplicationCommandType.ChatInput,
        applicationId: null,
        integrationTypes: [ApplicationIntegrationType.UserInstall],
        contexts: [InteractionContextType.BotDM],
      },
    ]);
    await expect(syncGlobalCommands(regNoApp.api, store, COMMANDS)).rejects.toThrow(CommandRegistrationError);

    // 3. 保存種別不一致
    store.setManagedCommand(APP_ID, "start", "cmd-bad-type", ApplicationCommandType.User);
    const regSavedType = mockRegistry([]);
    await expect(syncGlobalCommands(regSavedType.api, store, COMMANDS)).rejects.toThrow(CommandRegistrationError);

    // 4. 読み戻し検証失敗
    const store2 = openState(":memory:");
    const regReadbackFail = mockRegistry([], [], {
      fetchGlobalCommand: async () => null,
    });
    await expect(syncGlobalCommands(regReadbackFail.api, store2, COMMANDS)).rejects.toThrow(CommandRegistrationError);
    store.close();
    store2.close();
  });
});
