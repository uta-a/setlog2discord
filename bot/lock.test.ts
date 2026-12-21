import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProcessLockError, acquireProcessLock, createSerialQueue } from "./lock";

describe("acquireProcessLock（§3 OS 排他ロック / H-01・H-R2）", () => {
  it("排他ロックを取得し、同一プロセス二重取得を拒否し、解放後に再取得できる", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-test-"));
    try {
      const lockPath = join(dir, "state.sqlite.lock");
      const lock = acquireProcessLock(lockPath, process.pid);
      expect(() => acquireProcessLock(lockPath, process.pid)).toThrow(ProcessLockError);
      lock.release();

      const lock2 = acquireProcessLock(lockPath, process.pid);
      lock2.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("破損したロックファイル（非 SQLite）は安全側に拒否する", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-corrupt-"));
    try {
      const lockPath = join(dir, "state.sqlite.lock");
      writeFileSync(lockPath, "not-a-valid-sqlite-lock-file");
      expect(() => acquireProcessLock(lockPath, process.pid)).toThrow(ProcessLockError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("別プロセスがロック保持中は子プロセスから取得できず、解放後（またはプロセス終了後）は子プロセスが取得できる", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-child-"));
    try {
      const lockPath = join(dir, "state.sqlite.lock");
      const lock = acquireProcessLock(lockPath, process.pid);
      let blocked = false;
      try {
        execFileSync(
          process.execPath,
          [
            "--import",
            "tsx",
            "-e",
            `import { acquireProcessLock } from "./bot/lock.ts"; const l = acquireProcessLock(${JSON.stringify(lockPath)}); l.release();`,
          ],
          { stdio: "pipe" },
        );
      } catch {
        blocked = true;
      }
      expect(blocked).toBe(true);
      lock.release();

      // 解放後は子プロセスが取得・終了できる
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "-e",
          `import { acquireProcessLock } from "./bot/lock.ts"; const l = acquireProcessLock(${JSON.stringify(lockPath)}); l.release();`,
        ],
        { stdio: "pipe" },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createSerialQueue", () => {
  it("並行投入された非同期処理を順番どおり直列に実行する", async () => {
    const q = createSerialQueue();
    const order: string[] = [];
    const p1 = q.run(async () => {
      order.push("start-1");
      await new Promise((r) => setTimeout(r, 20));
      order.push("end-1");
      return 1;
    });
    const p2 = q.run(async () => {
      order.push("start-2");
      order.push("end-2");
      return 2;
    });
    expect(await Promise.all([p1, p2])).toEqual([1, 2]);
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
  });
});
