// One server per data folder. The running server holds an exclusive SQLite
// lock on evelane.lock (an OS file lock: it goes away with the process, even
// on a crash, so it never goes stale) and writes its pid to evelane.pid for
// scripts. `evelane restore` takes the same lock, so it can't replace the
// database under a running server.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LOCK_FILE = "evelane.lock";
export const PID_FILE = "evelane.pid";

export interface DataLock {
  release(): void;
}

// The lock on the data folder, or null if another process holds it.
// `writePid` is for the server; a restore takes the lock without it.
export function acquireLock(dir: string, opts: { writePid?: boolean } = {}): DataLock | null {
  const db = new Database(join(dir, LOCK_FILE), { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA journal_mode = MEMORY"); // no evelane.lock-journal beside it
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE");
  } catch {
    db.close();
    return null;
  }
  const pidFile = join(dir, PID_FILE);
  if (opts.writePid) writeFileSync(pidFile, `${process.pid}\n`);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      if (opts.writePid) {
        try {
          unlinkSync(pidFile);
        } catch {
          // already gone
        }
      }
      db.close();
    },
  };
}

// The pid in evelane.pid, if any: who holds the lock, for messages.
export function lockHolder(dir: string): number | null {
  const file = join(dir, PID_FILE);
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}
