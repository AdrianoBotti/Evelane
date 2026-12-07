// The data folder (src/datadir.ts), the lock on it (src/lock.ts) and the
// backup copies of snapshots.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { createApp, createDb } from "./server";
import { dataDir, moveLegacyData } from "./datadir";
import { acquireLock, lockHolder } from "./lock";
import { backupSnapshot, takeSnapshot } from "./snapshots";

function tempDir(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "evelane-data-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

// A database with one board and `cards` cards, at `path`.
function makeDb(path: string, cards = 2) {
  const db = createDb(path);
  db.query("INSERT INTO boards (name, next_card_number) VALUES ('Old', ?)").run(cards + 1);
  db.query("INSERT INTO columns (id, board_id, title, position, color) VALUES ('todo', 1, 'To Do', 0, '#888888')").run();
  for (let i = 1; i <= cards; i++) {
    db.query("INSERT INTO cards (board_id, number, column_id, title) VALUES (1, ?, 'todo', ?)").run(i, `Card ${i}`);
  }
  return db;
}

describe("data folder", () => {
  test("follows each platform's convention, and EVELANE_DATA_DIR wins", () => {
    expect(dataDir({}, "linux", "/home/u")).toBe("/home/u/.local/share/evelane");
    expect(dataDir({ XDG_DATA_HOME: "/data" }, "linux", "/home/u")).toBe("/data/evelane");
    expect(dataDir({ XDG_DATA_HOME: "relative" }, "linux", "/home/u")).toBe("/home/u/.local/share/evelane");
    expect(dataDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32", "C:\\Users\\u")).toBe(
      "C:\\Users\\u\\AppData\\Local\\Evelane",
    );
    expect(dataDir({}, "win32", "C:\\Users\\u")).toBe("C:\\Users\\u\\AppData\\Local\\Evelane");
    expect(dataDir({}, "darwin", "/Users/u")).toBe("/Users/u/Library/Application Support/Evelane");
    expect(dataDir({ EVELANE_DATA_DIR: "/srv/evelane", XDG_DATA_HOME: "/data" }, "linux", "/home/u")).toBe(
      resolve("/srv/evelane"),
    );
  });

  test("an old database next to the program moves in once, with its snapshots", () => {
    const { dir, done } = tempDir();
    const legacy = join(dir, "repo");
    const data = join(dir, "data");
    mkdirSync(join(legacy, "snapshots"), { recursive: true });
    const old = makeDb(join(legacy, "evelane.db"), 3);
    const earlier = takeSnapshot(old, join(legacy, "snapshots"), "manual");
    old.close();

    const lines = moveLegacyData(legacy, data);
    expect(lines[0]).toContain("moved the database");
    const moved = new Database(join(data, "evelane.db"), { readonly: true });
    expect((moved.query("SELECT COUNT(*) AS n FROM cards").get() as { n: number }).n).toBe(3);
    moved.close();
    // Nothing deleted: the old file is renamed, the snapshots copied, one more taken first.
    expect(existsSync(join(legacy, "evelane.db"))).toBe(false);
    expect(existsSync(join(legacy, "evelane.db.moved"))).toBe(true);
    const copied = readdirSync(join(data, "snapshots"));
    expect(copied).toContain(`${earlier.id}.db`);
    expect(copied.some((f) => f.endsWith("_move.db"))).toBe(true);
    expect(readdirSync(join(legacy, "snapshots"))).toEqual([`${earlier.id}.db`]); // left as it was

    // Once only: nothing left to move.
    expect(moveLegacyData(legacy, data)).toEqual([]);
    done();
  });

  test("never overwrites a database already in the data folder", () => {
    const { dir, done } = tempDir();
    const legacy = join(dir, "repo");
    const data = join(dir, "data");
    mkdirSync(legacy);
    mkdirSync(data);
    makeDb(join(legacy, "evelane.db"), 1).close();
    makeDb(join(data, "evelane.db"), 5).close();
    expect(moveLegacyData(legacy, data)[0]).toContain("is not used");
    const db = new Database(join(data, "evelane.db"), { readonly: true });
    expect((db.query("SELECT COUNT(*) AS n FROM cards").get() as { n: number }).n).toBe(5);
    db.close();
    expect(existsSync(join(legacy, "evelane.db"))).toBe(true);
    done();
  });

  test("nothing to move: no old database, or the same folder", () => {
    const { dir, done } = tempDir();
    expect(moveLegacyData(join(dir, "none"), join(dir, "data"))).toEqual([]);
    makeDb(join(dir, "evelane.db")).close();
    expect(moveLegacyData(dir, dir)).toEqual([]);
    expect(existsSync(join(dir, "evelane.db"))).toBe(true);
    done();
  });

  test("a broken old database is left where it is", () => {
    const { dir, done } = tempDir();
    const legacy = join(dir, "repo");
    mkdirSync(legacy);
    writeFileSync(join(legacy, "evelane.db"), "not a database at all, just text");
    expect(() => moveLegacyData(legacy, join(dir, "data"))).toThrow();
    expect(existsSync(join(legacy, "evelane.db"))).toBe(true);
    expect(existsSync(join(dir, "data", "evelane.db"))).toBe(false);
    done();
  });
});

describe("data folder lock", () => {
  test("one holder at a time; the pid file names the server and goes on release", () => {
    const { dir, done } = tempDir();
    const server = acquireLock(dir, { writePid: true })!;
    expect(server).not.toBeNull();
    expect(lockHolder(dir)).toBe(process.pid);
    expect(acquireLock(dir)).toBeNull(); // a second server, or a restore
    server.release();
    expect(lockHolder(dir)).toBeNull();
    const restore = acquireLock(dir)!;
    expect(restore).not.toBeNull();
    expect(existsSync(join(dir, "evelane.pid"))).toBe(false); // a restore writes no pid
    restore.release();
    done();
  });

  test("another process can't take it while it is held", () => {
    const { dir, done } = tempDir();
    const lock = acquireLock(dir, { writePid: true })!;
    const script = `import { acquireLock } from ${JSON.stringify(join(import.meta.dir, "lock.ts"))};
      console.log(acquireLock(${JSON.stringify(dir)}) === null ? "refused" : "taken");`;
    const run = () => Bun.spawnSync(["bun", "-e", script]).stdout.toString().trim();
    expect(run()).toBe("refused");
    lock.release();
    expect(run()).toBe("taken");
    done();
  });
});

describe("backup folder", () => {
  test("keeps the latest snapshot of each day", () => {
    const { dir, done } = tempDir();
    const snaps = join(dir, "snapshots");
    const backup = join(dir, "backup");
    const db = makeDb(":memory:");
    const now = new Date();
    const first = takeSnapshot(db, snaps, "manual", now);
    backupSnapshot(snaps, first.id, backup, now);
    const second = takeSnapshot(db, snaps, "hourly", new Date(now.getTime() + 1000));
    backupSnapshot(snaps, second.id, backup, now);
    expect(readdirSync(backup)).toEqual([`${second.id}.db`]);
    expect(readFileSync(join(backup, `${second.id}.db`)).length).toBeGreaterThan(0);
    done();
  });

  test("the server copies each snapshot it takes there", async () => {
    const { dir, done } = tempDir();
    const app = createApp(createDb(":memory:"), {
      seed: false,
      snapshotDir: join(dir, "snapshots"),
    });
    const json = { "Content-Type": "application/json" };
    const set = await app.request("/api/settings", {
      method: "PATCH",
      headers: json,
      body: JSON.stringify({ backup_dir: join(dir, "backup") }),
    });
    expect(set.status).toBe(200);
    expect(readdirSync(join(dir, "backup"))).toEqual([]); // no snapshot yet to copy
    const r = await app.request("/api/snapshots", { method: "POST" });
    const { id } = (await r.json()) as { id: string };
    expect(readdirSync(join(dir, "backup"))).toEqual([`${id}.db`]);
    done();
  });

  test("the snapshot taken at start is copied there too", () => {
    const { dir, done } = tempDir();
    const snaps = join(dir, "snapshots");
    const db = createDb(":memory:");
    db.query("INSERT INTO settings (key, value) VALUES ('backup_dir', ?)").run(JSON.stringify(join(dir, "backup")));
    const taken = takeSnapshot(db, snaps, "start");
    createApp(db, { seed: false, snapshotDir: snaps, startSnapshot: { at: taken.created_at, reason: "start", id: taken.id, error: null } });
    expect(readdirSync(join(dir, "backup"))).toEqual([`${taken.id}.db`]);
    done();
  });
});
