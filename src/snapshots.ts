// Snapshots: point-in-time copies of the whole database, one file each in a
// folder next to it, to recover from a bad mistake. Taken with VACUUM INTO,
// which is consistent while the server runs (WAL included) and writes an
// ordinary single-file database.
//
// A file is named `<time>_<reason>.db`, the time in UTC with `-` for `:` and
// `.`, so the name alone says when and why it was taken; it is the snapshot's
// id without `.db`.
import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve, isAbsolute } from "node:path";
import { SCHEMA_VERSION } from "./db/migrations";

export const SNAPSHOT_REASONS = [
  "start", // server start, when something changed since the latest snapshot
  "migrate", // server start, before migrating the database to a newer schema
  "hourly", // once an hour, when something changed
  "manual", // asked for from the UI or the API
  "delete-board",
  "delete-column",
  "delete-tag",
  "archive", // bulk archive
  "restore", // before restoring a board
  "cli-restore", // before restoring the whole database from the command line
  "move", // before moving the database into the data folder (src/datadir.ts)
  "update", // before installing a new version (src/update.ts)
] as const;
export type SnapshotReason = (typeof SNAPSHOT_REASONS)[number];

export interface SnapshotBoard {
  id: number;
  name: string;
  cards: number; // on the board, archived cards left out
}
// The outcome of the server's latest attempt to take a snapshot, of any
// reason: a failure is reported by GET /api/snapshots and shown in History.
export interface SnapshotAttempt {
  at: string; // UTC ISO 8601
  reason: SnapshotReason;
  id: string | null; // the snapshot taken; null when it failed
  error: string | null; // why it failed; null when it worked
}

export interface SnapshotInfo {
  id: string;
  created_at: string; // UTC ISO 8601, milliseconds included
  reason: SnapshotReason;
  size: number; // bytes
  boards: SnapshotBoard[];
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// Retention: every snapshot for 2 days, then the newest of each UTC day for 30.
export const KEEP_ALL_MS = 2 * DAY_MS;
export const KEEP_DAILY_MS = 30 * DAY_MS;
export const SNAPSHOT_INTERVAL_MS = HOUR_MS;

const ID_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_([a-z-]+)$/;

function parseId(id: string): { created_at: string; reason: SnapshotReason } | null {
  const m = ID_RE.exec(id);
  if (!m || !(SNAPSHOT_REASONS as readonly string[]).includes(m[6])) return null;
  const created_at = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
  if (Number.isNaN(Date.parse(created_at))) return null;
  return { created_at, reason: m[6] as SnapshotReason };
}

function stamp(time: Date): string {
  return time.toISOString().replace(/[:.]/g, "-");
}

// The file of a snapshot id, or null if the id is not a snapshot's (this also
// keeps an id from naming a path outside the folder).
export function snapshotFile(dir: string, id: string): string | null {
  if (!parseId(id)) return null;
  const file = join(dir, `${id}.db`);
  try {
    return statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

function readBoards(file: string): SnapshotBoard[] {
  const db = new Database(file, { readonly: true });
  try {
    try {
      return db
        .query(
          `SELECT b.id, b.name,
             (SELECT COUNT(*) FROM cards c WHERE c.board_id = b.id AND c.archived_at IS NULL) AS cards
           FROM boards b ORDER BY b.id`,
        )
        .all() as SnapshotBoard[];
    } catch {
      // A database from before cards could be archived.
      return db
        .query("SELECT b.id, b.name, (SELECT COUNT(*) FROM cards c WHERE c.board_id = b.id) AS cards FROM boards b ORDER BY b.id")
        .all() as SnapshotBoard[];
    }
  } finally {
    db.close();
  }
}

// One snapshot, or null if there is none with that id or it can't be read.
export function snapshotInfo(dir: string, id: string): SnapshotInfo | null {
  const parsed = parseId(id);
  if (!parsed) return null;
  const file = join(dir, `${id}.db`);
  try {
    return { id, ...parsed, size: statSync(file).size, boards: readBoards(file) };
  } catch {
    return null; // unreadable: not listed, and never restored from
  }
}

function ids(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".db"))
    .map((n) => n.slice(0, -3))
    .filter((id) => parseId(id) !== null)
    .sort()
    .reverse();
}

// The newest snapshot's id, or null when there is none.
export function latestSnapshotId(dir: string): string | null {
  return ids(dir)[0] ?? null;
}

// Every snapshot in the folder, newest first.
export function listSnapshots(dir: string): SnapshotInfo[] {
  return ids(dir)
    .map((id) => snapshotInfo(dir, id))
    .filter((s): s is SnapshotInfo => s !== null);
}

// Copies the database into a new snapshot, then thins out the old ones.
export function takeSnapshot(db: Database, dir: string, reason: SnapshotReason, now = new Date()): SnapshotInfo {
  mkdirSync(dir, { recursive: true });
  // Two snapshots in the same millisecond: the later one moves on a
  // millisecond, so times stay unique and order the snapshots.
  const taken = new Set(ids(dir).map((id) => id.split("_")[0]));
  let time = now.getTime();
  while (taken.has(stamp(new Date(time)))) time++;
  const id = `${stamp(new Date(time))}_${reason}`;
  db.query("VACUUM INTO ?").run(join(dir, `${id}.db`));
  pruneSnapshots(dir, now);
  return snapshotInfo(dir, id)!;
}

// The folder's real path (links followed; case folded on Windows, where names
// are case-insensitive); a folder that doesn't exist yet is resolved as given.
function realDir(dir: string): string {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    real = resolve(dir);
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

// Whether `dir` is `parent` or inside it, links followed.
function sameOrInside(dir: string, parent: string): boolean {
  const rel = relative(realDir(parent), realDir(dir));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// A backup folder must not be the snapshots folder or inside it: each copy
// prunes the folder it lands in, which there would delete real snapshots. A
// backup folder holding the snapshots folder deeper down is fine: pruning
// only looks at the files directly in it.
export function backupDirClash(backupDir: string, snapshotDir: string): boolean {
  return sameOrInside(backupDir, snapshotDir);
}

// Creates the backup folder if needed and checks that a file can be written
// there; throws with the reason when not.
export function checkBackupDir(backupDir: string): void {
  mkdirSync(backupDir, { recursive: true });
  const probe = join(backupDir, `.evelane-write-check-${crypto.randomUUID()}.tmp`);
  writeFileSync(probe, "");
  unlinkSync(probe);
}

// Copies a snapshot to the backup folder (the backup_dir setting: another
// disk, a NAS, a synced folder), where it replaces that UTC day's earlier copy, so the
// folder holds the latest snapshot of each day, for as long as retention keeps
// daily snapshots.
export function backupSnapshot(dir: string, id: string, backupDir: string, now = new Date()): void {
  if (backupDirClash(backupDir, dir)) throw new Error("the backup folder overlaps the snapshots folder");
  mkdirSync(backupDir, { recursive: true });
  const tmp = join(backupDir, `.${id}.db.tmp`);
  copyFileSync(join(dir, `${id}.db`), tmp);
  renameSync(tmp, join(backupDir, `${id}.db`));
  const day = id.slice(0, 10);
  for (const other of ids(backupDir)) {
    if (other !== id && other.startsWith(day)) unlinkSync(join(backupDir, `${other}.db`));
  }
  pruneSnapshots(backupDir, now);
}

// Deletes the snapshots retention no longer keeps; returns their ids.
export function pruneSnapshots(dir: string, now = new Date()): string[] {
  const deleted: string[] = [];
  const keptDays = new Set<string>();
  for (const id of ids(dir)) {
    // newest first, so the first one seen of a day is the one kept
    const { created_at } = parseId(id)!;
    const age = now.getTime() - Date.parse(created_at);
    if (age < KEEP_ALL_MS) continue;
    const day = created_at.slice(0, 10);
    if (age < KEEP_DAILY_MS && !keptDays.has(day)) {
      keptDays.add(day);
      continue;
    }
    try {
      unlinkSync(join(dir, `${id}.db`));
      deleted.push(id);
    } catch {
      // already gone
    }
    for (const side of ["-wal", "-shm"]) {
      try {
        unlinkSync(join(dir, `${id}.db${side}`));
      } catch {
        // none: the usual case
      }
    }
  }
  return deleted;
}

// The schema version (src/db/migrations.ts) of a database file.
export function fileSchemaVersion(file: string): number {
  const db = new Database(file, { readonly: true });
  try {
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

// The newest snapshot a database at schema version `known` or older can be
// restored from: what to go back to when the database is newer than this
// Evelane. Null if there is none.
export function newestSnapshotUpTo(dir: string, known: number): SnapshotInfo | null {
  for (const id of ids(dir)) {
    try {
      if (fileSchemaVersion(join(dir, `${id}.db`)) > known) continue;
    } catch {
      continue; // unreadable
    }
    const info = snapshotInfo(dir, id);
    if (info) return info;
  }
  return null;
}

// Tables whose changes don't count as a change to the boards: request stats
// are written by every agent request, reads included.
const UNTRACKED_TABLES = new Set(["api_requests"]);

// Whether the database holds the same data as the newest snapshot, request
// stats aside: then a start snapshot would only repeat it. False when there
// is no snapshot or it can't be compared (another schema, unreadable).
export function unchangedSinceLatest(db: Database, dir: string): boolean {
  const latest = ids(dir)[0];
  if (!latest) return false;
  let snap: Database;
  try {
    snap = new Database(join(dir, `${latest}.db`), { readonly: true });
  } catch {
    return false;
  }
  try {
    const version = (d: Database) => (d.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version(db) !== version(snap)) return false;
    const schema = (d: Database) =>
      d
        .query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
        .all() as { type: string; name: string; sql: string | null }[];
    const ours = schema(db);
    if (JSON.stringify(ours) !== JSON.stringify(schema(snap))) return false;
    for (const { type, name } of ours) {
      if (type !== "table" || UNTRACKED_TABLES.has(name)) continue;
      const sql = `SELECT * FROM "${name.replace(/"/g, '""')}" ORDER BY rowid`;
      // Prepared, not cached, and finalized: a statement left mid-way would
      // block the VACUUM INTO of the snapshot taken next.
      const sa = db.prepare(sql);
      const sb = snap.prepare(sql);
      try {
        const a = sa.iterate() as IterableIterator<unknown>;
        const b = sb.iterate() as IterableIterator<unknown>;
        for (;;) {
          const x = a.next();
          const y = b.next();
          if (x.done || y.done) {
            if (x.done !== y.done) return false;
            break;
          }
          if (JSON.stringify(x.value) !== JSON.stringify(y.value)) return false;
        }
      } finally {
        sa.finalize();
        sb.finalize();
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    snap.close();
  }
}

// Replaces the whole database with a snapshot (an id in the folder) or any
// database file, for when the server will not start; the caller holds the
// data folder's lock (src/lock.ts), so no server is running. The database it replaces is kept as a snapshot first: a VACUUM INTO
// copy, or the raw file if it is too damaged for that. Returns where it
// restored from and where the old database went (null if there was none).
export function restoreDatabase(dbPath: string, dir: string, source: string): { from: string; saved: string | null } {
  if (!source) throw new Error("give a snapshot id or a database file");
  const from = snapshotFile(dir, source) ?? source;
  if (!existsSync(from)) throw new Error(`no snapshot or file named ${source}`);
  if (resolve(from) === resolve(dbPath)) throw new Error("that is the database itself");
  // Refuse anything that isn't an Evelane database, or that this one is too old to open.
  const check = new Database(from, { readonly: true });
  let version: number;
  try {
    check.query("SELECT id, name FROM boards LIMIT 1").all();
    version = (check.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } catch {
    throw new Error(`${from} is not an Evelane database`);
  } finally {
    check.close();
  }
  if (version > SCHEMA_VERSION) {
    throw new Error(`${from} is from a newer Evelane (schema version ${version}; this one knows up to ${SCHEMA_VERSION})`);
  }
  let saved: string | null = null;
  if (existsSync(dbPath)) {
    try {
      const old = new Database(dbPath);
      try {
        saved = join(dir, `${takeSnapshot(old, dir, "cli-restore").id}.db`);
      } finally {
        old.close();
      }
    } catch {
      mkdirSync(dir, { recursive: true });
      saved = join(dir, `${stamp(new Date())}_cli-restore.db`);
      copyFileSync(dbPath, saved);
      if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, `${saved}-wal`);
    }
  }
  // A WAL left over from the old database would be replayed onto the new one.
  for (const f of [`${dbPath}-wal`, `${dbPath}-shm`]) if (existsSync(f)) unlinkSync(f);
  // Copied next to it, then renamed over it: never a half-written database.
  const tmp = `${dbPath}.restoring`;
  copyFileSync(from, tmp);
  renameSync(tmp, dbPath);
  return { from, saved };
}
