// Where the database, its snapshots and the log live: a per-user data folder,
// never next to the program, so deleting a download folder or cleaning a
// checkout can't take every board with it.
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";
import { takeSnapshot } from "./snapshots";

export const DB_FILE = "evelane.db";
export const SNAPSHOT_FOLDER = "snapshots";
export const LOG_FILE = "evelane.log";

// The data folder: EVELANE_DATA_DIR if set; otherwise $XDG_DATA_HOME/evelane
// (~/.local/share/evelane) on Linux, %LOCALAPPDATA%\Evelane on Windows (Local,
// not Roaming: a live SQLite file must not be synced), and
// ~/Library/Application Support/Evelane on macOS.
export function dataDir(env: Record<string, string | undefined>, platform: string, home: string): string {
  if (env.EVELANE_DATA_DIR?.trim()) return resolve(env.EVELANE_DATA_DIR.trim());
  if (platform === "win32") {
    const local = env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local");
    return win32.join(local, "Evelane");
  }
  if (platform === "darwin") return posix.join(home, "Library", "Application Support", "Evelane");
  const xdg = env.XDG_DATA_HOME?.trim();
  // The spec says to ignore a relative XDG_DATA_HOME.
  return posix.join(xdg && isAbsolute(xdg) ? xdg : posix.join(home, ".local", "share"), "evelane");
}

// Moves a database left next to the program by an older Evelane into the data
// folder, once: the first start that finds one there and none in the data
// folder. Its snapshots are copied along, the old database is snapshotted, the copy is checked before anything is renamed, and the old file
// becomes evelane.db.moved, so nothing is deleted. Returns what it did, for
// the log; empty when there was nothing to move.
export function moveLegacyData(legacyDir: string, dir: string): string[] {
  const oldDb = join(legacyDir, DB_FILE);
  const newDb = join(dir, DB_FILE);
  if (resolve(oldDb) === resolve(newDb) || !existsSync(oldDb) || statSync(oldDb).size === 0) return [];
  if (existsSync(newDb)) {
    return [`an older ${oldDb} is not used: the database is ${newDb}`];
  }
  mkdirSync(dir, { recursive: true });
  const oldSnapshots = join(legacyDir, SNAPSHOT_FOLDER);
  const newSnapshots = join(dir, SNAPSHOT_FOLDER);
  const tmp = `${newDb}.moving`;
  const old = new Database(oldDb);
  try {
    // The old snapshots first, as they are (taking one prunes its folder),
    // then a snapshot of the old database straight into the new folder.
    mkdirSync(newSnapshots, { recursive: true });
    const oldNames = existsSync(oldSnapshots) ? readdirSync(oldSnapshots) : [];
    for (const name of oldNames) {
      if (name.endsWith(".db") && !existsSync(join(newSnapshots, name))) {
        copyFileSync(join(oldSnapshots, name), join(newSnapshots, name));
      }
    }
    takeSnapshot(old, newSnapshots, "move");
    // VACUUM INTO: a consistent single-file copy, the WAL included.
    if (existsSync(tmp)) unlinkSync(tmp);
    old.query("VACUUM INTO ?").run(tmp);
    const count = (db: Database) =>
      db.query("SELECT (SELECT COUNT(*) FROM boards) || '/' || (SELECT COUNT(*) FROM cards) AS n").get() as { n: string };
    const copy = new Database(tmp, { readonly: true });
    try {
      const check = copy.query("PRAGMA quick_check").get() as { quick_check: string };
      if (check.quick_check !== "ok") throw new Error(`the copy failed its check: ${check.quick_check}`);
      if (count(copy).n !== count(old).n) throw new Error("the copy doesn't hold every board and card");
    } finally {
      copy.close();
    }
  } catch (err) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw err;
  } finally {
    old.close();
  }
  renameSync(tmp, newDb);
  renameSync(oldDb, `${oldDb}.moved`);
  // Closing the last connection normally merges and deletes these.
  if (existsSync(`${oldDb}-wal`)) renameSync(`${oldDb}-wal`, `${oldDb}.moved-wal`);
  if (existsSync(`${oldDb}-shm`)) unlinkSync(`${oldDb}-shm`);
  return [
    `moved the database to ${newDb}; the old file is now ${oldDb}.moved`,
    `copied the snapshots to ${newSnapshots}; those in ${oldSnapshots} can be deleted`,
  ];
}
