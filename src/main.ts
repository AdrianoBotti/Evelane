import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { createApp, createDb, createLogger } from "./server";
import { DB_FILE, LOG_FILE, SNAPSHOT_FOLDER, dataDir, moveLegacyData } from "./datadir";
import { acquireLock, lockHolder } from "./lock";
import { backupSnapshot, restoreDatabase, takeSnapshot } from "./snapshots";
import { FAVICON_SVG, INDEX_HTML, INDEX_JS, STYLE_CSS } from "./assets";

// Set to true at build time via `--define EVELANE_COMPILED=true` (see the
// `bundle` / `bundle:win` scripts). When packaged, the client is served from
// the embedded strings.
declare const EVELANE_COMPILED: boolean | undefined;

const IS_COMPILED = typeof EVELANE_COMPILED !== "undefined" && EVELANE_COMPILED === true;
// Where older versions kept the database: next to the executable, or the repo
// root when run from source. Only read, to move it into the data folder.
const LEGACY_DIR = IS_COMPILED ? dirname(process.execPath) : join(import.meta.dir, "..");
const DATA_DIR = dataDir(process.env, process.platform, homedir());
const BACKUP_DIR = process.env.EVELANE_BACKUP_DIR?.trim() || undefined;

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4747);

const DB_PATH = join(DATA_DIR, DB_FILE);
const SNAPSHOT_DIR = join(DATA_DIR, SNAPSHOT_FOLDER);

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

// `evelane data-dir`: prints the data folder, for scripts.
if (process.argv[2] === "data-dir") {
  console.log(DATA_DIR);
  process.exit(0);
}

mkdirSync(DATA_DIR, { recursive: true });

// The data folder's lock: one server per folder, and no restore under a
// running server (see src/lock.ts).
function lockOrExit(what: string, opts: { writePid?: boolean } = {}) {
  const lock = acquireLock(DATA_DIR, opts);
  if (lock) return lock;
  const pid = lockHolder(DATA_DIR);
  console.error(
    `${what}: an Evelane server is already running on ${DATA_DIR}${pid ? ` (pid ${pid})` : ""}. ` +
      "Stop it first (bun run server stop, or close Evelane).",
  );
  process.exit(1);
}

// `evelane restore <file or snapshot id>`: replaces the whole database, for
// when the server will not start. Refused while a server is running.
if (process.argv[2] === "restore") {
  const lock = lockOrExit("restore refused");
  try {
    const { from, saved } = restoreDatabase(DB_PATH, SNAPSHOT_DIR, process.argv[3] ?? "");
    console.log(`restored ${DB_PATH} from ${from}`);
    console.log(saved ? `the database it replaced is in ${saved}` : "there was no database to keep");
    lock.release();
    process.exit(0);
  } catch (err) {
    console.error(`restore failed: ${errorMessage(err)}`);
    lock.release();
    process.exit(1);
  }
}

const lock = lockOrExit("not started", { writePid: true });
// Let go of the lock and the pid file on the way out.
process.on("exit", () => lock.release());
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));

const log = createLogger(join(DATA_DIR, LOG_FILE));
log("info", `data folder ${DATA_DIR}`);
if (BACKUP_DIR) log("info", `backup folder ${BACKUP_DIR}`);

// A database left next to the program by an older version moves in first,
// unless an older server still has it open: it holds no lock here, so ask the
// port. Moving the file under it would lose whatever it writes afterwards.
if (existsSync(join(LEGACY_DIR, DB_FILE)) && !existsSync(DB_PATH)) {
  const answered = await fetch(`http://127.0.0.1:${PORT}/api/boards`, { signal: AbortSignal.timeout(1000) })
    .then(() => true)
    .catch(() => false);
  if (answered) {
    const msg = `not started: a server already answers on port ${PORT}, probably an older Evelane using ${join(LEGACY_DIR, DB_FILE)}. Stop it first, then start again to move its data into ${DATA_DIR}.`;
    log("error", msg);
    console.error(msg);
    process.exit(1);
  }
}
try {
  for (const line of moveLegacyData(LEGACY_DIR, DATA_DIR)) log("info", line);
} catch (err) {
  log("error", `could not move the old database into ${DATA_DIR}: ${errorMessage(err)}`);
  process.exit(1);
}

// A snapshot at every start, before migrations change anything.
if (existsSync(DB_PATH) && statSync(DB_PATH).size > 0) {
  try {
    const raw = new Database(DB_PATH);
    try {
      const taken = takeSnapshot(raw, SNAPSHOT_DIR, "start");
      if (BACKUP_DIR) backupSnapshot(SNAPSHOT_DIR, taken.id, BACKUP_DIR);
    } finally {
      raw.close();
    }
  } catch (err) {
    log("error", `snapshot at start failed: ${errorMessage(err)}`);
  }
}

const db = createDb(DB_PATH);
const app = createApp(db, {
  snapshotDir: SNAPSHOT_DIR,
  logFile: join(DATA_DIR, LOG_FILE),
  host: HOST,
  dataDir: DATA_DIR,
  backupDir: BACKUP_DIR,
  assets: IS_COMPILED
    ? { html: INDEX_HTML, css: STYLE_CSS, js: INDEX_JS, favicon: FAVICON_SVG }
    : undefined,
});

// When packaged, open the browser automatically so the user sees something
// happen (the executable runs without a console window on Windows).
function openBrowser(url: string) {
  let cmd: string[];
  if (process.platform === "win32") cmd = ["cmd", "/c", "start", "", url];
  else if (process.platform === "darwin") cmd = ["open", url];
  else cmd = ["xdg-open", url];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // ignore — the user can still open the URL manually
  }
}

if (IS_COMPILED && process.env.EVELANE_NO_OPEN !== "1") {
  setTimeout(() => openBrowser(`http://127.0.0.1:${PORT}`), 800);
}

export default {
  hostname: HOST,
  port: PORT,
  fetch: app.fetch,
};
