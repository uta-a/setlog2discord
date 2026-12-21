/**
 * 単一プロセスロックとプロセス内直列化キュー（Discord DM 専用設計 §3）。
 *
 * - SQLite の `PRAGMA locking_mode = EXCLUSIVE` + `BEGIN EXCLUSIVE` により OS カーネルの排他ファイルロックを取得する
 * - OS カーネルがプロセス終了（SIGKILL 含む）時に自動でロックを解放するため、stale ロック回収の競合窓が存在しない
 * - 同一プロセス内の二重取得はインメモリ集合（heldPaths）で即時拒否する
 */
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class ProcessLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProcessLockError";
  }
}

export type ProcessLock = {
  readonly path: string;
  release(): void;
};

const heldPaths = new Set<string>();

/**
 * OS カーネル排他ロックによる単一プロセスロックを取得する。
 */
export function acquireProcessLock(lockPath: string, pid = process.pid): ProcessLock {
  const canonical = resolve(lockPath);
  if (heldPaths.has(canonical)) {
    throw new ProcessLockError(`同一プロセスで既にロックを取得済みです (pid=${pid}, lock=${lockPath})`);
  }

  mkdirSync(dirname(canonical), { recursive: true, mode: 0o700 });

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(canonical);
    db.exec("PRAGMA busy_timeout = 0;");
    db.exec("PRAGMA journal_mode = DELETE;");
    // EXCLUSIVE モードでは書き込みトランザクション完了後もコネクションが閉じるまで OS 排他ロックを保持し続ける
    db.exec("PRAGMA locking_mode = EXCLUSIVE;");
    db.exec("BEGIN EXCLUSIVE;");
    db.exec("CREATE TABLE IF NOT EXISTS lock_owner (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, acquired_at INTEGER NOT NULL);");
    db.prepare("INSERT OR REPLACE INTO lock_owner (id, pid, acquired_at) VALUES (1, ?, ?)").run(pid, Date.now());
    db.exec("COMMIT;");
  } catch (e) {
    try {
      db?.close();
    } catch {
      // ignore
    }
    const code = (e as { errcode?: unknown; code?: unknown })?.code ?? (e as { errcode?: unknown })?.errcode;
    throw new ProcessLockError(
      `別の setlog2discord プロセスが稼働中かロックを取得できません (code=${String(code ?? "busy")}, lock=${lockPath})`,
    );
  }

  heldPaths.add(canonical);
  let released = false;
  const lockedDb = db;

  const release = () => {
    if (released) return;
    released = true;
    heldPaths.delete(canonical);
    try {
      lockedDb.close();
    } catch {
      // ignore
    }
  };

  return { path: lockPath, release };
}

export type SerialQueue = {
  run<T>(fn: () => Promise<T>): Promise<T>;
};

/** 状態遷移（起動・/start・休止・停止）を 1 本ずつ直列実行する。 */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      const next = tail.then(fn, fn);
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}
