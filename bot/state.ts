/**
 * 状態ストア（Discord DM 専用設計 §3・§4・§5・§6）。
 * node:sqlite で 1 ファイル（既定 data/state.sqlite）に持つ。
 *
 * - DDL・スキーマ移行は単一トランザクション＋ PRAGMA user_version で管理する
 * - dm_binding：接続先識別子（botId・ownerUserId・dmChannelId・setlogAccountId・conversationId・chatConversationId）と状態
 * - processed_messages：処理済み setlog メッセージ（重複排除は全行、返信・リアクション照合は現在 binding・DM・会話一致のみ）
 * - sent_messages：最初の確定成功分のみ保持（binding_id・dm_channel_id 付き）
 * - send_executions / send_parts：Discord メッセージ ID 単位の送信実行権と厳格な状態遷移（本文・ファイル・URL・トークン非保存）
 * - account_conversation_state：(conversation_id, setlog_account_id) 複合キーで監視開始・カーソル・移行状態・補完未完了範囲を管理
 * - managed_commands：(application_id, name) 複合キーでグローバル管理コマンド ID と種別を保持
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type MessageKind = "clip" | "text";
export type ProcessResult = "posted" | "skipped" | "failed";
export type BindingStatus = "unbound" | "active" | "paused";
export type SendPartKind = "text" | "image" | "video";
export type SendPartStatus = "queued" | "pending" | "succeeded" | "failed" | "unknown" | "skipped";
export type SendExecutionStatus = "running" | "completed" | "partial" | "failed" | "unknown";
export type MigrationStatus = "none" | "pending" | "completed" | "not_applicable";

export type BindingIdentity = {
  botId: string;
  ownerUserId: string;
  setlogAccountId: string;
  conversationId: string;
  chatConversationId: string;
};

export type DmBinding = BindingIdentity & {
  bindingId: string;
  status: BindingStatus;
  dmChannelId: string | null;
  activatedAt: number | null;
  pausedAt: number | null;
  pauseReason: string | null;
  pauseNoticePending: boolean;
  updatedAt: number;
};

export type BindingScope = {
  bindingId: string;
  dmChannelId: string;
};

export type ConversationLookupScope = BindingScope & {
  conversationId: string;
};

export type ProcessedRecord = {
  messageId: string;
  conversationId: string;
  kind: MessageKind;
  timestamp: number;
  result: ProcessResult;
  discordMessageId?: string;
  dmChannelId?: string;
  bindingId?: string;
  setlogAccountId?: string;
};

export type DiscordMessageLookup =
  | { status: "current"; discordMessageId: string; conversationId: string }
  | { status: "legacy" }
  | { status: "none" };

export type SendPartRecord = {
  partIndex: number;
  partKind: SendPartKind;
  status: SendPartStatus;
  setlogMessageId: string | null;
  errorCode: string | null;
};

export type SendExecutionRecord = {
  discordMessageId: string;
  bindingId: string;
  ownerUserId: string;
  dmChannelId: string;
  conversationId: string;
  parentSetlogId: string | null;
  status: SendExecutionStatus;
  notified: boolean;
  parts: SendPartRecord[];
};

export type BackfillStateRecord = {
  conversationId: string;
  setlogAccountId: string;
  migrationStatus: MigrationStatus;
  migrationSince: number | null;
  incompleteClipSince: number | null;
  incompleteTextSince: number | null;
};

export type ManagedCommandRecord = {
  applicationId: string;
  name: string;
  commandId: string;
  commandType: number;
};

export class StateTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateTransitionError";
  }
}

export type StateStore = {
  // --- 接続状態 ---
  getBinding(): DmBinding | null;
  reconcileBinding(identity: BindingIdentity, at?: number): { binding: DmBinding; changed: boolean };
  activateBinding(identity: BindingIdentity, dmChannelId: string, at?: number): DmBinding;
  invalidateBinding(identity: BindingIdentity, at?: number): DmBinding;
  pauseBinding(reason: string, at?: number): DmBinding | null;

  // --- 受信・対応表 ---
  isProcessed(messageId: string, setlogAccountId?: string): boolean;
  recordProcessed(r: ProcessedRecord): void;
  getCursor(conversationId: string, setlogAccountId?: string): number | null;
  hasProcessedKind(conversationId: string, kind: MessageKind, setlogAccountId?: string): boolean;
  firstProcessedTimestamp(conversationId: string, kind: MessageKind, setlogAccountId?: string): number | null;
  watchStart(conversationId: string, setlogAccountId?: string): number | null;
  ensureWatchStart(conversationId: string, at: number, setlogAccountId?: string): void;

  /**
   * setlog のメッセージ ID から現在の DM 上の Discord メッセージ ID を逆引きする。
   * 現在の接続・DM・会話 ID に一致すれば current、同一会話の旧接続にしかなければ legacy、無ければ none。
   */
  lookupDiscordMessage(setlogMessageId: string, scope: ConversationLookupScope): DiscordMessageLookup;
  /**
   * Discord のメッセージ ID から setlog メッセージを引く（本人返信の親解決）。
   * 現在の接続・DM に一致する友達投稿（posted）または確定成功した本人送信（sent_messages）のみ返す。
   */
  setlogMessageOf(discordMessageId: string, scope: BindingScope): { messageId: string; conversationId: string } | undefined;
  /**
   * 現在の接続・DM で Bot が投稿した友達のメッセージ（posted）のみ引く（リアクション同期用）。
   */
  postedMessageOf(discordMessageId: string, scope: BindingScope): { messageId: string; conversationId: string } | undefined;

  // --- 送信実行記録と重複防止 ---
  claimSendExecution(req: {
    discordMessageId: string;
    bindingId: string;
    ownerUserId: string;
    dmChannelId: string;
    conversationId: string;
    parentSetlogId?: string;
    parts: SendPartKind[];
    at?: number;
  }): boolean;
  /** queued -> pending の厳格遷移。対象なし・状態不正なら StateTransitionError。 */
  markPartPending(discordMessageId: string, partIndex: number): void;
  /** pending -> succeeded（または同一 ID の冪等再記録）と sent_messages 保存を 1 トランザクションで行う。 */
  recordPartSucceeded(req: {
    discordMessageId: string;
    partIndex: number;
    setlogMessageId: string;
    conversationId: string;
    dmChannelId: string;
    bindingId: string;
    at?: number;
  }): void;
  markPartOutcome(
    discordMessageId: string,
    partIndex: number,
    status: "failed" | "unknown" | "skipped",
    errorCode?: string,
  ): void;
  skipRemainingParts(discordMessageId: string, fromPartIndex: number): void;
  finalizeSendExecution(discordMessageId: string, status: Exclude<SendExecutionStatus, "running">, notified: boolean, at?: number): void;
  recoverInterruptedSends(at?: number): number;
  getSendExecution(discordMessageId: string): SendExecutionRecord | null;
  pendingSendNotifications(scope: { bindingId: string; ownerUserId: string; dmChannelId: string }): SendExecutionRecord[];
  markExecutionNotified(discordMessageId: string, at?: number): void;

  // --- 補完・移行状態（アカウント＋会話単位） ---
  getBackfillState(conversationId: string, setlogAccountId: string): BackfillStateRecord | null;
  /**
   * WS 購読・補完の開始前に 1 回だけ呼ぶ。
   * 旧版 DB の未帰属履歴は legacyOwnerAccountId === setlogAccountId の明示証明があるときだけ継承する（H-04）。
   * 新規会話や帰属不明の履歴は 'not_applicable' として永続化する。
   */
  prepareConversationMigration(
    conversationId: string,
    setlogAccountId: string,
    opts?: { migrationSince?: number; legacyOwnerAccountId?: string },
    at?: number,
  ): BackfillStateRecord;
  /** 補完開始時または失敗時に種別ごとの未完了下限を永続化する（より古い範囲を維持。H-05）。 */
  setBackfillIncomplete(
    conversationId: string,
    setlogAccountId: string,
    bounds: { clipSince: number; textSince: number },
    at?: number,
  ): void;
  /**
   * 補完完了時に種別ごとの未完了状態を解除し、pending だった移行を completed に確定する。
   */
  completeBackfill(
    conversationId: string,
    setlogAccountId: string,
    covered: { clipSince: number; textSince: number },
    at?: number,
  ): void;

  // --- 管理コマンド ID（アプリケーション別） ---
  getManagedCommands(applicationId: string): Map<string, ManagedCommandRecord>;
  setManagedCommand(applicationId: string, name: string, commandId: string, commandType: number, at?: number): void;

  // --- setlog → Discord リアクション追跡 ---
  recordIncomingReaction(req: {
    bindingId: string;
    messageId: string;
    emoji: string;
    reactorKey: string;
    at?: number;
  }): number;
  removeIncomingReaction(req: {
    bindingId: string;
    messageId: string;
    emoji: string;
    reactorKey?: string;
  }): number;
  listIncomingReactions(
    bindingId: string,
    messageId: string,
  ): { emoji: string; reactorKey: string; updatedAt: number }[];
  getReactionCardMessageId(bindingId: string, messageId: string): string | undefined;
  setReactionCardMessageId(bindingId: string, messageId: string, discordCardMessageId: string, at?: number): void;
  deleteReactionCardMessageId(bindingId: string, messageId: string): void;

  close(): void;
};

const CURRENT_SCHEMA_VERSION = 5;

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS processed_messages (
  message_id         TEXT PRIMARY KEY,
  conversation_id    TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('clip', 'text')),
  timestamp          INTEGER NOT NULL,
  discord_message_id TEXT,
  result             TEXT NOT NULL CHECK (result IN ('posted', 'skipped', 'failed')),
  processed_at       INTEGER NOT NULL,
  dm_channel_id      TEXT,
  binding_id         TEXT,
  setlog_account_id  TEXT
);
CREATE TABLE IF NOT EXISTS sent_messages (
  discord_message_id TEXT PRIMARY KEY,
  setlog_message_id  TEXT NOT NULL,
  conversation_id    TEXT NOT NULL,
  sent_at            INTEGER NOT NULL,
  dm_channel_id      TEXT,
  binding_id         TEXT
);
CREATE TABLE IF NOT EXISTS watched_conversations (
  conversation_id TEXT PRIMARY KEY,
  since           INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cursors (
  conversation_id TEXT PRIMARY KEY,
  last_timestamp  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dm_binding (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  binding_id           TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('unbound', 'active', 'paused')),
  bot_id               TEXT NOT NULL,
  owner_user_id        TEXT NOT NULL,
  dm_channel_id        TEXT,
  setlog_account_id    TEXT NOT NULL,
  conversation_id      TEXT NOT NULL,
  chat_conversation_id TEXT NOT NULL,
  activated_at         INTEGER,
  paused_at            INTEGER,
  pause_reason         TEXT,
  pause_notice_pending INTEGER NOT NULL DEFAULT 0,
  updated_at           INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS send_executions (
  discord_message_id TEXT PRIMARY KEY,
  binding_id         TEXT NOT NULL,
  owner_user_id      TEXT NOT NULL,
  dm_channel_id      TEXT NOT NULL,
  conversation_id    TEXT NOT NULL,
  parent_setlog_id   TEXT,
  status             TEXT NOT NULL CHECK (status IN ('running', 'completed', 'partial', 'failed', 'unknown')),
  notified           INTEGER NOT NULL DEFAULT 0,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS send_parts (
  discord_message_id TEXT NOT NULL,
  part_index         INTEGER NOT NULL,
  part_kind          TEXT NOT NULL CHECK (part_kind IN ('text', 'image', 'video')),
  status             TEXT NOT NULL CHECK (status IN ('queued', 'pending', 'succeeded', 'failed', 'unknown', 'skipped')),
  setlog_message_id  TEXT,
  error_code         TEXT,
  PRIMARY KEY (discord_message_id, part_index)
);
CREATE TABLE IF NOT EXISTS account_conversation_state (
  conversation_id       TEXT NOT NULL,
  setlog_account_id     TEXT NOT NULL,
  watch_start           INTEGER,
  cursor_ts             INTEGER,
  migration_status      TEXT NOT NULL DEFAULT 'none' CHECK (migration_status IN ('none', 'pending', 'completed', 'not_applicable')),
  migration_since       INTEGER,
  incomplete_clip_since INTEGER,
  incomplete_text_since INTEGER,
  updated_at            INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, setlog_account_id)
);
CREATE TABLE IF NOT EXISTS legacy_history_claims (
  conversation_id   TEXT PRIMARY KEY,
  setlog_account_id TEXT NOT NULL,
  claimed_at        INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS managed_commands_v2 (
  application_id TEXT NOT NULL,
  name           TEXT NOT NULL,
  command_id     TEXT NOT NULL,
  command_type   INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (application_id, name)
);
CREATE TABLE IF NOT EXISTS incoming_reactions (
  binding_id  TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  emoji       TEXT NOT NULL,
  reactor_key TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (binding_id, message_id, emoji, reactor_key)
);
CREATE TABLE IF NOT EXISTS reaction_cards (
  binding_id              TEXT NOT NULL,
  message_id              TEXT NOT NULL,
  discord_card_message_id TEXT NOT NULL,
  updated_at              INTEGER NOT NULL,
  PRIMARY KEY (binding_id, message_id)
);
`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS processed_messages_discord ON processed_messages (discord_message_id);
CREATE INDEX IF NOT EXISTS processed_messages_scope ON processed_messages (binding_id, dm_channel_id, discord_message_id);
CREATE INDEX IF NOT EXISTS processed_messages_conv_lookup ON processed_messages (message_id, conversation_id, result, binding_id, dm_channel_id);
CREATE INDEX IF NOT EXISTS sent_messages_setlog ON sent_messages (setlog_message_id);
CREATE INDEX IF NOT EXISTS sent_messages_scope ON sent_messages (binding_id, dm_channel_id, setlog_message_id);
CREATE INDEX IF NOT EXISTS send_parts_setlog ON send_parts (setlog_message_id);
CREATE INDEX IF NOT EXISTS send_executions_notify ON send_executions (binding_id, owner_user_id, dm_channel_id, notified);
`;

function ensureColumn(db: DatabaseSync, table: string, column: string, def: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
}

function migrateSchema(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(BASE_SCHEMA);
    ensureColumn(db, "processed_messages", "dm_channel_id", "TEXT");
    ensureColumn(db, "processed_messages", "binding_id", "TEXT");
    ensureColumn(db, "processed_messages", "setlog_account_id", "TEXT");
    ensureColumn(db, "sent_messages", "dm_channel_id", "TEXT");
    ensureColumn(db, "sent_messages", "binding_id", "TEXT");
    ensureColumn(db, "account_conversation_state", "incomplete_clip_since", "INTEGER");
    ensureColumn(db, "account_conversation_state", "incomplete_text_since", "INTEGER");
    db.exec(INDEXES);
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function sameIdentity(a: BindingIdentity, b: BindingIdentity): boolean {
  return (
    a.botId === b.botId &&
    a.ownerUserId === b.ownerUserId &&
    a.setlogAccountId === b.setlogAccountId &&
    a.conversationId === b.conversationId &&
    a.chatConversationId === b.chatConversationId
  );
}

type RawBindingRow = {
  binding_id: string;
  status: BindingStatus;
  bot_id: string;
  owner_user_id: string;
  dm_channel_id: string | null;
  setlog_account_id: string;
  conversation_id: string;
  chat_conversation_id: string;
  activated_at: number | null;
  paused_at: number | null;
  pause_reason: string | null;
  pause_notice_pending: number;
  updated_at: number;
};

function mapBinding(row: RawBindingRow): DmBinding {
  return {
    bindingId: row.binding_id,
    status: row.status,
    botId: row.bot_id,
    ownerUserId: row.owner_user_id,
    dmChannelId: row.dm_channel_id,
    setlogAccountId: row.setlog_account_id,
    conversationId: row.conversation_id,
    chatConversationId: row.chat_conversation_id,
    activatedAt: row.activated_at === null ? null : Number(row.activated_at),
    pausedAt: row.paused_at === null ? null : Number(row.paused_at),
    pauseReason: row.pause_reason,
    pauseNoticePending: Boolean(row.pause_notice_pending),
    updatedAt: Number(row.updated_at),
  };
}

export function deriveExecutionStatus(parts: readonly { status: SendPartStatus }[]): Exclude<SendExecutionStatus, "running"> {
  if (parts.length > 0 && parts.every((p) => p.status === "succeeded")) return "completed";
  if (parts.some((p) => p.status === "unknown")) return "unknown";
  if (parts.some((p) => p.status === "succeeded")) return "partial";
  return "failed";
}

export function openState(path: string): StateStore {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  migrateSchema(db);

  // --- Prepared statements ---
  const selectBinding = db.prepare("SELECT * FROM dm_binding WHERE id = 1");
  const upsertBinding = db.prepare(`
    INSERT INTO dm_binding (
      id, binding_id, status, bot_id, owner_user_id, dm_channel_id,
      setlog_account_id, conversation_id, chat_conversation_id,
      activated_at, paused_at, pause_reason, pause_notice_pending, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      binding_id = excluded.binding_id,
      status = excluded.status,
      bot_id = excluded.bot_id,
      owner_user_id = excluded.owner_user_id,
      dm_channel_id = excluded.dm_channel_id,
      setlog_account_id = excluded.setlog_account_id,
      conversation_id = excluded.conversation_id,
      chat_conversation_id = excluded.chat_conversation_id,
      activated_at = excluded.activated_at,
      paused_at = excluded.paused_at,
      pause_reason = excluded.pause_reason,
      pause_notice_pending = excluded.pause_notice_pending,
      updated_at = excluded.updated_at
  `);

  const selectProcessed = db.prepare("SELECT 1 FROM processed_messages WHERE message_id = ?");
  const selectProcessedForAccount = db.prepare(
    `SELECT pm.setlog_account_id, pm.conversation_id, lhc.setlog_account_id AS claimed_by
     FROM processed_messages pm
     LEFT JOIN legacy_history_claims lhc ON lhc.conversation_id = pm.conversation_id
     WHERE pm.message_id = ?`,
  );
  const insertProcessed = db.prepare(
    `INSERT OR IGNORE INTO processed_messages
       (message_id, conversation_id, kind, timestamp, discord_message_id, result, processed_at, dm_channel_id, binding_id, setlog_account_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const upsertLegacyCursor = db.prepare(
    `INSERT INTO cursors (conversation_id, last_timestamp) VALUES (?, ?)
     ON CONFLICT (conversation_id) DO UPDATE SET last_timestamp = MAX(last_timestamp, excluded.last_timestamp)`,
  );
  const selectLegacyCursor = db.prepare("SELECT last_timestamp FROM cursors WHERE conversation_id = ?");
  const selectLegacyWatch = db.prepare("SELECT since FROM watched_conversations WHERE conversation_id = ?");
  const insertLegacyWatch = db.prepare("INSERT OR IGNORE INTO watched_conversations (conversation_id, since) VALUES (?, ?)");
  const selectLegacyProcessedForConv = db.prepare(
    "SELECT 1 FROM processed_messages WHERE conversation_id = ? AND setlog_account_id IS NULL LIMIT 1",
  );
  const selectLegacyClaim = db.prepare("SELECT setlog_account_id FROM legacy_history_claims WHERE conversation_id = ?");
  const insertLegacyClaim = db.prepare(
    "INSERT OR IGNORE INTO legacy_history_claims (conversation_id, setlog_account_id, claimed_at) VALUES (?, ?, ?)",
  );

  const selectAccountConv = db.prepare(
    `SELECT conversation_id, setlog_account_id, watch_start, cursor_ts, migration_status, migration_since, incomplete_clip_since, incomplete_text_since
     FROM account_conversation_state WHERE conversation_id = ? AND setlog_account_id = ?`,
  );
  const upsertAccountConv = db.prepare(`
    INSERT INTO account_conversation_state
      (conversation_id, setlog_account_id, watch_start, cursor_ts, migration_status, migration_since, incomplete_clip_since, incomplete_text_since, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (conversation_id, setlog_account_id) DO UPDATE SET
      watch_start = COALESCE(account_conversation_state.watch_start, excluded.watch_start),
      cursor_ts = CASE
        WHEN account_conversation_state.cursor_ts IS NULL THEN excluded.cursor_ts
        WHEN excluded.cursor_ts IS NULL THEN account_conversation_state.cursor_ts
        ELSE MAX(account_conversation_state.cursor_ts, excluded.cursor_ts)
      END,
      migration_status = excluded.migration_status,
      migration_since = excluded.migration_since,
      incomplete_clip_since = excluded.incomplete_clip_since,
      incomplete_text_since = excluded.incomplete_text_since,
      updated_at = excluded.updated_at
  `);
  const upsertAccountCursor = db.prepare(`
    INSERT INTO account_conversation_state
      (conversation_id, setlog_account_id, cursor_ts, migration_status, updated_at)
    VALUES (?, ?, ?, 'none', ?)
    ON CONFLICT (conversation_id, setlog_account_id) DO UPDATE SET
      cursor_ts = CASE
        WHEN account_conversation_state.cursor_ts IS NULL THEN excluded.cursor_ts
        ELSE MAX(account_conversation_state.cursor_ts, excluded.cursor_ts)
      END,
      updated_at = excluded.updated_at
  `);
  const upsertAccountWatch = db.prepare(`
    INSERT INTO account_conversation_state
      (conversation_id, setlog_account_id, watch_start, migration_status, updated_at)
    VALUES (?, ?, ?, 'none', ?)
    ON CONFLICT (conversation_id, setlog_account_id) DO UPDATE SET
      watch_start = COALESCE(account_conversation_state.watch_start, excluded.watch_start),
      updated_at = excluded.updated_at
  `);

  const selectKind = db.prepare("SELECT 1 FROM processed_messages WHERE conversation_id = ? AND kind = ? LIMIT 1");
  const selectKindForAccount = db.prepare(
    "SELECT 1 FROM processed_messages WHERE conversation_id = ? AND kind = ? AND (setlog_account_id = ? OR setlog_account_id IS NULL) LIMIT 1",
  );
  const selectFirst = db.prepare("SELECT MIN(timestamp) AS first FROM processed_messages WHERE conversation_id = ? AND kind = ?");
  const selectFirstForAccount = db.prepare(
    "SELECT MIN(timestamp) AS first FROM processed_messages WHERE conversation_id = ? AND kind = ? AND (setlog_account_id = ? OR setlog_account_id IS NULL)",
  );

  // 会話 ID を含めた逆引き（H-12 / DS-High-2）
  const selectProcessedDiscordInScope = db.prepare(
    `SELECT discord_message_id, conversation_id FROM processed_messages
     WHERE message_id = ? AND conversation_id = ? AND result = 'posted' AND binding_id = ? AND dm_channel_id = ?`,
  );
  const selectSentDiscordInScope = db.prepare(
    `SELECT discord_message_id, conversation_id FROM sent_messages
     WHERE setlog_message_id = ? AND conversation_id = ? AND binding_id = ? AND dm_channel_id = ?`,
  );
  const selectPartDiscordInScope = db.prepare(
    `SELECT sp.discord_message_id, se.conversation_id
     FROM send_parts sp
     JOIN send_executions se ON se.discord_message_id = sp.discord_message_id
     WHERE sp.setlog_message_id = ? AND se.conversation_id = ? AND sp.status = 'succeeded' AND se.binding_id = ? AND se.dm_channel_id = ?
     LIMIT 1`,
  );
  const selectProcessedLegacyInConv = db.prepare(
    "SELECT 1 FROM processed_messages WHERE message_id = ? AND conversation_id = ? AND result = 'posted' LIMIT 1",
  );
  const selectSentLegacyInConv = db.prepare(
    "SELECT 1 FROM sent_messages WHERE setlog_message_id = ? AND conversation_id = ? LIMIT 1",
  );
  const selectPartLegacyInConv = db.prepare(
    `SELECT 1 FROM send_parts sp
     JOIN send_executions se ON se.discord_message_id = sp.discord_message_id
     WHERE sp.setlog_message_id = ? AND se.conversation_id = ? AND sp.status = 'succeeded' LIMIT 1`,
  );

  const selectPostedByDiscordInScope = db.prepare(
    `SELECT message_id, conversation_id FROM processed_messages
     WHERE discord_message_id = ? AND result = 'posted' AND binding_id = ? AND dm_channel_id = ?`,
  );
  const selectSentByDiscordInScope = db.prepare(
    `SELECT setlog_message_id, conversation_id FROM sent_messages
     WHERE discord_message_id = ? AND binding_id = ? AND dm_channel_id = ?`,
  );

  const insertExecution = db.prepare(
    `INSERT OR IGNORE INTO send_executions
       (discord_message_id, binding_id, owner_user_id, dm_channel_id, conversation_id, parent_setlog_id, status, notified, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'running', 0, ?, ?)`,
  );
  const insertPart = db.prepare(
    `INSERT INTO send_parts (discord_message_id, part_index, part_kind, status, setlog_message_id, error_code)
     VALUES (?, ?, ?, 'queued', NULL, NULL)`,
  );
  // 厳格な状態遷移（M-11）
  const updatePartQueuedToPending = db.prepare(
    `UPDATE send_parts SET status = 'pending', error_code = NULL
     WHERE discord_message_id = ? AND part_index = ? AND status = 'queued'`,
  );
  const updatePartPendingToSucceeded = db.prepare(
    `UPDATE send_parts SET status = 'succeeded', setlog_message_id = ?, error_code = NULL
     WHERE discord_message_id = ? AND part_index = ?
       AND (status = 'pending' OR (status = 'succeeded' AND setlog_message_id = ?))`,
  );
  const updatePartOutcome = db.prepare(
    `UPDATE send_parts SET status = ?, error_code = ?
     WHERE discord_message_id = ? AND part_index = ? AND status IN ('queued', 'pending')`,
  );
  const insertSent = db.prepare(
    `INSERT OR IGNORE INTO sent_messages (discord_message_id, setlog_message_id, conversation_id, sent_at, dm_channel_id, binding_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const skipPartsFrom = db.prepare(
    `UPDATE send_parts SET status = 'skipped' WHERE discord_message_id = ? AND part_index >= ? AND status = 'queued'`,
  );
  const updateExecution = db.prepare(
    `UPDATE send_executions SET status = ?, notified = ?, updated_at = ? WHERE discord_message_id = ?`,
  );
  const selectRunningExecutions = db.prepare("SELECT discord_message_id FROM send_executions WHERE status = 'running'");
  const recoverPendingParts = db.prepare(
    `UPDATE send_parts SET status = 'unknown', error_code = COALESCE(error_code, 'interrupted')
     WHERE discord_message_id = ? AND status = 'pending'`,
  );
  const recoverQueuedParts = db.prepare(
    `UPDATE send_parts SET status = 'skipped' WHERE discord_message_id = ? AND status = 'queued'`,
  );
  const selectExecutionById = db.prepare("SELECT * FROM send_executions WHERE discord_message_id = ?");
  const selectPartsByExec = db.prepare(
    `SELECT part_index, part_kind, status, setlog_message_id, error_code
     FROM send_parts WHERE discord_message_id = ? ORDER BY part_index ASC`,
  );
  const selectPendingNotifications = db.prepare(
    `SELECT * FROM send_executions
     WHERE binding_id = ? AND owner_user_id = ? AND dm_channel_id = ? AND notified = 0 AND status != 'running' AND status != 'completed'
     ORDER BY created_at ASC`,
  );
  const markNotifiedStmt = db.prepare("UPDATE send_executions SET notified = 1, updated_at = ? WHERE discord_message_id = ?");

  const selectManagedCommands = db.prepare(
    "SELECT application_id, name, command_id, command_type FROM managed_commands_v2 WHERE application_id = ?",
  );
  const upsertManagedCommand = db.prepare(`
    INSERT INTO managed_commands_v2 (application_id, name, command_id, command_type, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (application_id, name) DO UPDATE SET
      command_id = excluded.command_id,
      command_type = excluded.command_type,
      updated_at = excluded.updated_at
  `);
  const upsertIncomingReaction = db.prepare(`
    INSERT INTO incoming_reactions (binding_id, message_id, emoji, reactor_key, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (binding_id, message_id, emoji, reactor_key) DO UPDATE SET
      updated_at = excluded.updated_at
  `);
  const deleteIncomingReactionByKey = db.prepare(
    "DELETE FROM incoming_reactions WHERE binding_id = ? AND message_id = ? AND emoji = ? AND reactor_key = ?",
  );
  const deleteIncomingReactionAll = db.prepare(
    "DELETE FROM incoming_reactions WHERE binding_id = ? AND message_id = ? AND emoji = ?",
  );
  const countIncomingReactions = db.prepare(
    "SELECT COUNT(*) AS cnt FROM incoming_reactions WHERE binding_id = ? AND message_id = ? AND emoji = ?",
  );
  const selectIncomingReactions = db.prepare(
    `SELECT emoji, reactor_key, updated_at FROM incoming_reactions
     WHERE binding_id = ? AND message_id = ?
     ORDER BY updated_at ASC, emoji ASC, reactor_key ASC`,
  );
  const selectReactionCard = db.prepare(
    "SELECT discord_card_message_id FROM reaction_cards WHERE binding_id = ? AND message_id = ?",
  );
  const upsertReactionCard = db.prepare(`
    INSERT INTO reaction_cards (binding_id, message_id, discord_card_message_id, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (binding_id, message_id) DO UPDATE SET
      discord_card_message_id = excluded.discord_card_message_id,
      updated_at = excluded.updated_at
  `);
  const deleteReactionCard = db.prepare(
    "DELETE FROM reaction_cards WHERE binding_id = ? AND message_id = ?",
  );

  function saveBinding(b: DmBinding): DmBinding {
    upsertBinding.run(
      b.bindingId,
      b.status,
      b.botId,
      b.ownerUserId,
      b.dmChannelId,
      b.setlogAccountId,
      b.conversationId,
      b.chatConversationId,
      b.activatedAt,
      b.pausedAt,
      b.pauseReason,
      b.pauseNoticePending ? 1 : 0,
      b.updatedAt,
    );
    return b;
  }

  function loadParts(discordMessageId: string): SendPartRecord[] {
    const rows = selectPartsByExec.all(discordMessageId) as {
      part_index: number;
      part_kind: SendPartKind;
      status: SendPartStatus;
      setlog_message_id: string | null;
      error_code: string | null;
    }[];
    return rows.map((r) => ({
      partIndex: Number(r.part_index),
      partKind: r.part_kind,
      status: r.status,
      setlogMessageId: r.setlog_message_id,
      errorCode: r.error_code,
    }));
  }

  function mapExecution(row: {
    discord_message_id: string;
    binding_id: string;
    owner_user_id: string;
    dm_channel_id: string;
    conversation_id: string;
    parent_setlog_id: string | null;
    status: SendExecutionStatus;
    notified: number;
  }): SendExecutionRecord {
    return {
      discordMessageId: row.discord_message_id,
      bindingId: row.binding_id,
      ownerUserId: row.owner_user_id,
      dmChannelId: row.dm_channel_id,
      conversationId: row.conversation_id,
      parentSetlogId: row.parent_setlog_id,
      status: row.status,
      notified: Boolean(row.notified),
      parts: loadParts(row.discord_message_id),
    };
  }

  type RawAccountConv = {
    conversation_id: string;
    setlog_account_id: string;
    watch_start: number | null;
    cursor_ts: number | null;
    migration_status: MigrationStatus;
    migration_since: number | null;
    incomplete_clip_since: number | null;
    incomplete_text_since: number | null;
  };

  function getAccountConvRow(conversationId: string, setlogAccountId: string): RawAccountConv | undefined {
    return selectAccountConv.get(conversationId, setlogAccountId) as RawAccountConv | undefined;
  }

  /** 明示的にこのアカウントへ帰属証明された旧履歴だけを読み取り許可する（H-04）。 */
  function isLegacyClaimedByAccount(conversationId: string, setlogAccountId: string): boolean {
    const claim = selectLegacyClaim.get(conversationId) as { setlog_account_id: string } | undefined;
    return claim?.setlog_account_id === setlogAccountId;
  }

  function legacyClaimOwner(conversationId: string): string | null {
    const claim = selectLegacyClaim.get(conversationId) as { setlog_account_id: string } | undefined;
    return claim?.setlog_account_id ?? null;
  }

  function hasLegacyHistory(conversationId: string): boolean {
    if (selectLegacyWatch.get(conversationId) !== undefined) return true;
    if (selectLegacyCursor.get(conversationId) !== undefined) return true;
    if (selectLegacyProcessedForConv.get(conversationId) !== undefined) return true;
    return false;
  }

  function toBackfillState(row: RawAccountConv): BackfillStateRecord {
    return {
      conversationId: row.conversation_id,
      setlogAccountId: row.setlog_account_id,
      migrationStatus: row.migration_status,
      migrationSince: row.migration_since === null ? null : Number(row.migration_since),
      incompleteClipSince: row.incomplete_clip_since === null ? null : Number(row.incomplete_clip_since),
      incompleteTextSince: row.incomplete_text_since === null ? null : Number(row.incomplete_text_since),
    };
  }

  return {
    getBinding() {
      const row = selectBinding.get() as RawBindingRow | undefined;
      return row ? mapBinding(row) : null;
    },

    reconcileBinding(identity, at = Date.now()) {
      const existing = this.getBinding();
      if (existing && sameIdentity(existing, identity)) {
        return { binding: existing, changed: false };
      }
      const next: DmBinding = {
        ...identity,
        bindingId: randomUUID(),
        status: "unbound",
        dmChannelId: null,
        activatedAt: null,
        pausedAt: null,
        pauseReason: null,
        pauseNoticePending: false,
        updatedAt: at,
      };
      return { binding: saveBinding(next), changed: true };
    },

    activateBinding(identity, dmChannelId, at = Date.now()) {
      const existing = this.getBinding();
      const sameId = existing && sameIdentity(existing, identity);
      const dmChanged = sameId && existing.dmChannelId !== null && existing.dmChannelId !== dmChannelId;
      const bindingId = sameId && !dmChanged ? existing.bindingId : randomUUID();
      const next: DmBinding = {
        ...identity,
        bindingId,
        status: "active",
        dmChannelId,
        activatedAt: at,
        pausedAt: null,
        pauseReason: null,
        pauseNoticePending: false,
        updatedAt: at,
      };
      return saveBinding(next);
    },

    invalidateBinding(identity, at = Date.now()) {
      const next: DmBinding = {
        ...identity,
        bindingId: randomUUID(),
        status: "unbound",
        dmChannelId: null,
        activatedAt: null,
        pausedAt: null,
        pauseReason: null,
        pauseNoticePending: false,
        updatedAt: at,
      };
      return saveBinding(next);
    },

    pauseBinding(reason, at = Date.now()) {
      const existing = this.getBinding();
      if (!existing) return null;
      const next: DmBinding = {
        ...existing,
        status: "paused",
        pausedAt: at,
        pauseReason: reason,
        // 一度も有効化されていない初回 /start の失敗では「休止中に未送信あり」フラグを立てない（DS-Low-3）
        pauseNoticePending: existing.activatedAt !== null || existing.pauseNoticePending,
        updatedAt: at,
      };
      return saveBinding(next);
    },

    isProcessed(messageId, setlogAccountId) {
      if (!setlogAccountId) return selectProcessed.get(messageId) !== undefined;
      const row = selectProcessedForAccount.get(messageId) as
        | { setlog_account_id: string | null; conversation_id: string; claimed_by: string | null }
        | undefined;
      if (!row) return false;
      if (row.setlog_account_id === setlogAccountId) return true;
      // 旧版未帰属行（setlog_account_id IS NULL）はこのアカウントに帰属証明された会話のみ重複排除対象にする
      return row.setlog_account_id === null && row.claimed_by === setlogAccountId;
    },

    recordProcessed(r) {
      const now = Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        insertProcessed.run(
          r.messageId,
          r.conversationId,
          r.kind,
          r.timestamp,
          r.discordMessageId ?? null,
          r.result,
          now,
          r.dmChannelId ?? null,
          r.bindingId ?? null,
          r.setlogAccountId ?? null,
        );
        if (r.setlogAccountId) {
          upsertAccountCursor.run(r.conversationId, r.setlogAccountId, r.timestamp, now);
        } else {
          upsertLegacyCursor.run(r.conversationId, r.timestamp);
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    getCursor(conversationId, setlogAccountId) {
      if (setlogAccountId) {
        const row = getAccountConvRow(conversationId, setlogAccountId);
        if (row?.cursor_ts !== null && row?.cursor_ts !== undefined) return Number(row.cursor_ts);
        if (!isLegacyClaimedByAccount(conversationId, setlogAccountId)) return null;
      }
      const legacy = selectLegacyCursor.get(conversationId) as { last_timestamp: number } | undefined;
      return legacy ? Number(legacy.last_timestamp) : null;
    },

    hasProcessedKind(conversationId, kind, setlogAccountId) {
      if (setlogAccountId) {
        if (isLegacyClaimedByAccount(conversationId, setlogAccountId)) {
          return selectKindForAccount.get(conversationId, kind, setlogAccountId) !== undefined;
        }
        const row = db
          .prepare("SELECT 1 FROM processed_messages WHERE conversation_id = ? AND kind = ? AND setlog_account_id = ? LIMIT 1")
          .get(conversationId, kind, setlogAccountId);
        return row !== undefined;
      }
      return selectKind.get(conversationId, kind) !== undefined;
    },

    firstProcessedTimestamp(conversationId, kind, setlogAccountId) {
      if (setlogAccountId) {
        if (isLegacyClaimedByAccount(conversationId, setlogAccountId)) {
          const row = selectFirstForAccount.get(conversationId, kind, setlogAccountId) as { first: number | null } | undefined;
          return row?.first == null ? null : Number(row.first);
        }
        const row = db
          .prepare("SELECT MIN(timestamp) AS first FROM processed_messages WHERE conversation_id = ? AND kind = ? AND setlog_account_id = ?")
          .get(conversationId, kind, setlogAccountId) as { first: number | null } | undefined;
        return row?.first == null ? null : Number(row.first);
      }
      const row = selectFirst.get(conversationId, kind) as { first: number | null } | undefined;
      return row?.first == null ? null : Number(row.first);
    },

    watchStart(conversationId, setlogAccountId) {
      if (setlogAccountId) {
        const row = getAccountConvRow(conversationId, setlogAccountId);
        if (row?.watch_start !== null && row?.watch_start !== undefined) return Number(row.watch_start);
        if (!isLegacyClaimedByAccount(conversationId, setlogAccountId)) return null;
      }
      const legacy = selectLegacyWatch.get(conversationId) as { since: number } | undefined;
      return legacy ? Number(legacy.since) : null;
    },

    ensureWatchStart(conversationId, at, setlogAccountId) {
      if (setlogAccountId) {
        upsertAccountWatch.run(conversationId, setlogAccountId, at, Date.now());
        return;
      }
      insertLegacyWatch.run(conversationId, at);
    },

    lookupDiscordMessage(setlogMessageId, scope) {
      const p = selectProcessedDiscordInScope.get(
        setlogMessageId,
        scope.conversationId,
        scope.bindingId,
        scope.dmChannelId,
      ) as { discord_message_id: string | null; conversation_id: string } | undefined;
      if (p?.discord_message_id) {
        return { status: "current", discordMessageId: p.discord_message_id, conversationId: p.conversation_id };
      }

      const s = selectSentDiscordInScope.get(
        setlogMessageId,
        scope.conversationId,
        scope.bindingId,
        scope.dmChannelId,
      ) as { discord_message_id: string; conversation_id: string } | undefined;
      if (s?.discord_message_id) {
        return { status: "current", discordMessageId: s.discord_message_id, conversationId: s.conversation_id };
      }

      const sp = selectPartDiscordInScope.get(
        setlogMessageId,
        scope.conversationId,
        scope.bindingId,
        scope.dmChannelId,
      ) as { discord_message_id: string; conversation_id: string } | undefined;
      if (sp?.discord_message_id) {
        return { status: "current", discordMessageId: sp.discord_message_id, conversationId: sp.conversation_id };
      }

      if (
        selectProcessedLegacyInConv.get(setlogMessageId, scope.conversationId) !== undefined ||
        selectSentLegacyInConv.get(setlogMessageId, scope.conversationId) !== undefined ||
        selectPartLegacyInConv.get(setlogMessageId, scope.conversationId) !== undefined
      ) {
        return { status: "legacy" };
      }
      return { status: "none" };
    },

    setlogMessageOf(discordMessageId, scope) {
      const row = selectPostedByDiscordInScope.get(discordMessageId, scope.bindingId, scope.dmChannelId) as
        | { message_id: string; conversation_id: string }
        | undefined;
      if (row) return { messageId: row.message_id, conversationId: row.conversation_id };
      const sent = selectSentByDiscordInScope.get(discordMessageId, scope.bindingId, scope.dmChannelId) as
        | { setlog_message_id: string; conversation_id: string }
        | undefined;
      return sent ? { messageId: sent.setlog_message_id, conversationId: sent.conversation_id } : undefined;
    },

    postedMessageOf(discordMessageId, scope) {
      const row = selectPostedByDiscordInScope.get(discordMessageId, scope.bindingId, scope.dmChannelId) as
        | { message_id: string; conversation_id: string }
        | undefined;
      return row ? { messageId: row.message_id, conversationId: row.conversation_id } : undefined;
    },

    claimSendExecution(req) {
      const now = req.at ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = insertExecution.run(
          req.discordMessageId,
          req.bindingId,
          req.ownerUserId,
          req.dmChannelId,
          req.conversationId,
          req.parentSetlogId ?? null,
          now,
          now,
        );
        if (Number(res.changes) === 0) {
          db.exec("COMMIT");
          return false;
        }
        req.parts.forEach((kind, idx) => {
          insertPart.run(req.discordMessageId, idx, kind);
        });
        db.exec("COMMIT");
        return true;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    markPartPending(discordMessageId, partIndex) {
      const res = updatePartQueuedToPending.run(discordMessageId, partIndex);
      if (Number(res.changes) === 0) {
        throw new StateTransitionError(`queued から pending へ遷移できません (part=${partIndex})`);
      }
    },

    recordPartSucceeded(req) {
      const now = req.at ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = updatePartPendingToSucceeded.run(
          req.setlogMessageId,
          req.discordMessageId,
          req.partIndex,
          req.setlogMessageId,
        );
        if (Number(res.changes) === 0) {
          throw new StateTransitionError(`pending から succeeded へ遷移できません (part=${req.partIndex})`);
        }
        insertSent.run(
          req.discordMessageId,
          req.setlogMessageId,
          req.conversationId,
          now,
          req.dmChannelId,
          req.bindingId,
        );
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    markPartOutcome(discordMessageId, partIndex, status, errorCode) {
      const res = updatePartOutcome.run(status, errorCode ?? null, discordMessageId, partIndex);
      if (Number(res.changes) === 0) {
        throw new StateTransitionError(`part=${partIndex} を ${status} に更新できません`);
      }
    },

    skipRemainingParts(discordMessageId, fromPartIndex) {
      skipPartsFrom.run(discordMessageId, fromPartIndex);
    },

    finalizeSendExecution(discordMessageId, status, notified, at = Date.now()) {
      const res = updateExecution.run(status, notified ? 1 : 0, at, discordMessageId);
      if (Number(res.changes) === 0) {
        throw new StateTransitionError("送信実行レコードが見つかりません");
      }
    },

    recoverInterruptedSends(at = Date.now()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const running = selectRunningExecutions.all() as { discord_message_id: string }[];
        for (const { discord_message_id: id } of running) {
          recoverPendingParts.run(id);
          recoverQueuedParts.run(id);
          const parts = loadParts(id);
          const status = deriveExecutionStatus(parts);
          const notified = status === "completed" ? 1 : 0;
          updateExecution.run(status, notified, at, id);
        }
        db.exec("COMMIT");
        return running.length;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    getSendExecution(discordMessageId) {
      const row = selectExecutionById.get(discordMessageId) as
        | {
            discord_message_id: string;
            binding_id: string;
            owner_user_id: string;
            dm_channel_id: string;
            conversation_id: string;
            parent_setlog_id: string | null;
            status: SendExecutionStatus;
            notified: number;
          }
        | undefined;
      return row ? mapExecution(row) : null;
    },

    pendingSendNotifications(scope) {
      const rows = selectPendingNotifications.all(scope.bindingId, scope.ownerUserId, scope.dmChannelId) as {
        discord_message_id: string;
        binding_id: string;
        owner_user_id: string;
        dm_channel_id: string;
        conversation_id: string;
        parent_setlog_id: string | null;
        status: SendExecutionStatus;
        notified: number;
      }[];
      return rows.map(mapExecution);
    },

    markExecutionNotified(discordMessageId, at = Date.now()) {
      markNotifiedStmt.run(at, discordMessageId);
    },

    getBackfillState(conversationId, setlogAccountId) {
      const row = getAccountConvRow(conversationId, setlogAccountId);
      return row ? toBackfillState(row) : null;
    },

    prepareConversationMigration(conversationId, setlogAccountId, opts = {}, at = Date.now()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const existing = getAccountConvRow(conversationId, setlogAccountId);
        if (existing && existing.migration_status !== "none") {
          db.exec("COMMIT");
          return toBackfillState(existing);
        }

        const hasAccountHistory =
          (existing?.watch_start !== null && existing?.watch_start !== undefined) ||
          (existing?.cursor_ts !== null && existing?.cursor_ts !== undefined);

        // 旧版未帰属履歴の継承は、既に同一アカウント帰属済みか、legacyOwnerAccountId === setlogAccountId の明示証明があるときだけ許可（H-04）
        const claimedBy = legacyClaimOwner(conversationId);
        const legacyProved =
          hasLegacyHistory(conversationId) &&
          (claimedBy === setlogAccountId ||
            (claimedBy === null && opts.legacyOwnerAccountId === setlogAccountId));

        let inheritedWatch: number | null = existing?.watch_start ?? null;
        let inheritedCursor: number | null = existing?.cursor_ts ?? null;
        if (legacyProved) {
          insertLegacyClaim.run(conversationId, setlogAccountId, at);
          const lw = selectLegacyWatch.get(conversationId) as { since: number } | undefined;
          const lc = selectLegacyCursor.get(conversationId) as { last_timestamp: number } | undefined;
          if (inheritedWatch === null && lw) inheritedWatch = Number(lw.since);
          if (inheritedCursor === null && lc) inheritedCursor = Number(lc.last_timestamp);
        }

        const isInherited = hasAccountHistory || legacyProved;
        let migrationStatus: MigrationStatus = "not_applicable";
        let persistedMigrationSince: number | null = null;
        if (opts.migrationSince !== undefined && isInherited) {
          migrationStatus = "pending";
          persistedMigrationSince = opts.migrationSince;
        }

        upsertAccountConv.run(
          conversationId,
          setlogAccountId,
          inheritedWatch,
          inheritedCursor,
          migrationStatus,
          persistedMigrationSince,
          existing?.incomplete_clip_since ?? null,
          existing?.incomplete_text_since ?? null,
          at,
        );
        const saved = getAccountConvRow(conversationId, setlogAccountId)!;
        db.exec("COMMIT");
        return toBackfillState(saved);
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    setBackfillIncomplete(conversationId, setlogAccountId, bounds, at = Date.now()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const existing = getAccountConvRow(conversationId, setlogAccountId);
        const nextClip =
          existing?.incomplete_clip_since !== null && existing?.incomplete_clip_since !== undefined
            ? Math.min(Number(existing.incomplete_clip_since), bounds.clipSince)
            : bounds.clipSince;
        const nextText =
          existing?.incomplete_text_since !== null && existing?.incomplete_text_since !== undefined
            ? Math.min(Number(existing.incomplete_text_since), bounds.textSince)
            : bounds.textSince;
        upsertAccountConv.run(
          conversationId,
          setlogAccountId,
          existing?.watch_start ?? null,
          existing?.cursor_ts ?? null,
          existing?.migration_status ?? "none",
          existing?.migration_since ?? null,
          nextClip,
          nextText,
          at,
        );
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    completeBackfill(conversationId, setlogAccountId, covered, at = Date.now()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const existing = getAccountConvRow(conversationId, setlogAccountId);
        if (!existing) {
          db.exec("COMMIT");
          return;
        }
        // 種別ごとに、より古い未完了範囲が記録されている場合は残す（H-05）
        const nextClip =
          existing.incomplete_clip_since !== null && Number(existing.incomplete_clip_since) < covered.clipSince
            ? Number(existing.incomplete_clip_since)
            : null;
        const nextText =
          existing.incomplete_text_since !== null && Number(existing.incomplete_text_since) < covered.textSince
            ? Number(existing.incomplete_text_since)
            : null;
        const nextStatus: MigrationStatus =
          existing.migration_status === "pending" &&
          nextClip === null &&
          nextText === null &&
          (existing.migration_since === null ||
            (covered.clipSince <= Number(existing.migration_since) && covered.textSince <= Number(existing.migration_since)))
            ? "completed"
            : existing.migration_status;
        upsertAccountConv.run(
          conversationId,
          setlogAccountId,
          existing.watch_start,
          existing.cursor_ts,
          nextStatus,
          existing.migration_since,
          nextClip,
          nextText,
          at,
        );
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    getManagedCommands(applicationId) {
      const rows = selectManagedCommands.all(applicationId) as {
        application_id: string;
        name: string;
        command_id: string;
        command_type: number;
      }[];
      return new Map(
        rows.map((r) => [
          r.name,
          {
            applicationId: r.application_id,
            name: r.name,
            commandId: r.command_id,
            commandType: Number(r.command_type),
          },
        ]),
      );
    },

    setManagedCommand(applicationId, name, commandId, commandType, at = Date.now()) {
      upsertManagedCommand.run(applicationId, name, commandId, commandType, at);
    },

    recordIncomingReaction(req) {
      const at = req.at ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        upsertIncomingReaction.run(req.bindingId, req.messageId, req.emoji, req.reactorKey, at);
        const row = countIncomingReactions.get(req.bindingId, req.messageId, req.emoji) as { cnt: number };
        db.exec("COMMIT");
        return Number(row.cnt);
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    removeIncomingReaction(req) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (req.reactorKey !== undefined) {
          deleteIncomingReactionByKey.run(req.bindingId, req.messageId, req.emoji, req.reactorKey);
        } else {
          deleteIncomingReactionAll.run(req.bindingId, req.messageId, req.emoji);
        }
        const row = countIncomingReactions.get(req.bindingId, req.messageId, req.emoji) as { cnt: number };
        db.exec("COMMIT");
        return Number(row.cnt);
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    listIncomingReactions(bindingId, messageId) {
      const rows = selectIncomingReactions.all(bindingId, messageId) as {
        emoji: string;
        reactor_key: string;
        updated_at: number;
      }[];
      return rows.map((r) => ({
        emoji: r.emoji,
        reactorKey: r.reactor_key,
        updatedAt: Number(r.updated_at),
      }));
    },

    getReactionCardMessageId(bindingId, messageId) {
      const row = selectReactionCard.get(bindingId, messageId) as { discord_card_message_id: string } | undefined;
      return row?.discord_card_message_id;
    },

    setReactionCardMessageId(bindingId, messageId, discordCardMessageId, at = Date.now()) {
      upsertReactionCard.run(bindingId, messageId, discordCardMessageId, at);
    },

    deleteReactionCardMessageId(bindingId, messageId) {
      deleteReactionCard.run(bindingId, messageId);
    },

    close: () => db.close(),
  };
}
