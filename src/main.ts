import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { createApp, createDb, createLogger } from "./server";
import { DB_FILE, LOG_FILE, SNAPSHOT_FOLDER, dataDir, moveLegacyData } from "./datadir";
import { acquireLock, lockHolder } from "./lock";
import {
  newestSnapshotUpTo,
  restoreDatabase,
  snapshotFile,
  takeSnapshot,
  unchangedSinceLatest,
  type SnapshotAttempt,
  type SnapshotReason,
} from "./snapshots";
import { NewerDatabaseError, pendingMigrations, SCHEMA_VERSION } from "./db/migrations";
import { VERSION } from "./version";
import { runApi } from "./api-cli";
import { runInit } from "./init";
import { autostart, RESTART_EXIT_CODE } from "./autostart";
import { createUpdater, rollback, UPDATE_PUBLIC_KEY, type UpdaterIo } from "./update";
import { isLoopbackHost } from "./http/guard";
import { cliHelp } from "./cli";

// Set to true at build time via `--define EVELANE_COMPILED=true` (see the
// `bundle` / `bundle:win` scripts). When packaged, the client is served from
// the embedded strings.
declare const EVELANE_COMPILED: boolean | undefined;

const IS_COMPILED = typeof EVELANE_COMPILED !== "undefined" && EVELANE_COMPILED === true;
// Where older versions kept the database: next to the executable, or the repo
// root when run from source. Only read, to move it into the data folder.
const LEGACY_DIR = IS_COMPILED ? dirname(process.execPath) : join(import.meta.dir, "..");
const DATA_DIR = dataDir(process.env, process.platform, homedir());

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4747);

const DB_PATH = join(DATA_DIR, DB_FILE);
const SNAPSHOT_DIR = join(DATA_DIR, SNAPSHOT_FOLDER);

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

// `evelane help`, `<command> --help`, and anything unknown refused before it
// could start a server (src/cli.ts).
const help = cliHelp(process.argv.slice(2));
if (help) {
  if (help.out) process.stdout.write(help.out);
  if (help.err) process.stderr.write(help.err);
  process.exit(help.code);
}

// `evelane --version`: prints the version ("dev" for anything but a release).
if (process.argv[2] === "--version" || process.argv[2] === "version") {
  console.log(`evelane ${VERSION}`);
  process.exit(0);
}

// `evelane data-dir`: prints the data folder, for scripts.
if (process.argv[2] === "data-dir") {
  console.log(DATA_DIR);
  process.exit(0);
}

// `evelane api [--on-behalf] METHOD path [json]`: one call to the running
// server's API with the identification headers (src/api-cli.ts).
if (process.argv[2] === "api") {
  const r = await runApi(process.argv.slice(3), {
    env: process.env,
    fetch: (url, init) => fetch(url, init),
    readFile: (path) => Bun.file(path).text(),
    readStdin: () => Bun.stdin.text(),
  });
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exit(r.code);
}

// `evelane autostart [on|off|status]`: start Evelane at login (src/autostart.ts).
if (process.argv[2] === "autostart") {
  if (!IS_COMPILED) {
    console.error("autostart needs the compiled evelane binary (bun run bundle), not bun running the source");
    process.exit(1);
  }
  const r = autostart(process.argv.slice(3), {
    platform: process.platform,
    env: process.env,
    home: homedir(),
    execPath: process.execPath,
    exists: existsSync,
    mkdir: (path) => mkdirSync(path, { recursive: true }),
    writeFile: (path, content) => writeFileSync(path, content),
    removeFile: (path) => unlinkSync(path),
    run: (cmd) => {
      try {
        const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
        return { code: p.exitCode ?? 1, out: p.stdout.toString() + p.stderr.toString() };
      } catch (err) {
        return { code: 1, out: `${cmd[0]}: ${errorMessage(err)}` };
      }
    },
  });
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exit(r.code);
}

// `evelane init <dir> --board <name>`: sets a project up to use Evelane (the
// board, its kind tags, AGENTS.md, the skill and agents; src/init.ts).
if (process.argv[2] === "init") {
  const r = await runInit(process.argv.slice(3), {
    env: process.env,
    home: homedir(),
    cwd: process.cwd(),
    fetch: (url, init) => fetch(url, init),
  });
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exit(r.code);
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

// The self-update's view of the system (src/update.ts).
const updaterIo: UpdaterIo = {
  version: VERSION,
  publicKey: UPDATE_PUBLIC_KEY,
  platform: process.platform,
  arch: process.arch,
  execPath: process.execPath,
  schemaVersion: SCHEMA_VERSION,
  fetch: (url, init) => fetch(url, init),
  // Pipes for its output: a Windows build made with --windows-hide-console
  // still writes to handles it is given.
  probeVersion: async (path, timeoutMs) => {
    try {
      const p = Bun.spawn([path, "--version"], {
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        env: { ...process.env, EVELANE_NO_OPEN: "1" },
      });
      const timer = setTimeout(() => p.kill(), timeoutMs);
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      clearTimeout(timer);
      return code === 0 && out.trim() ? out : null;
    } catch {
      return null;
    }
  },
  exists: existsSync,
  writeFile: (path, data, mode) => {
    writeFileSync(path, data);
    if (mode !== undefined) chmodSync(path, mode);
  },
  readFile: (path) => readFileSync(path, "utf8"),
  rename: renameSync,
  remove: unlinkSync,
};

// `evelane rollback`: back to the program the last update replaced. Refused
// while a server runs, and when the database is newer than that program.
if (process.argv[2] === "rollback") {
  if (!IS_COMPILED) {
    console.error("rollback is for the compiled evelane binary, not bun running the source");
    process.exit(1);
  }
  const lock = lockOrExit("rollback refused");
  let schema: number | null = null;
  if (existsSync(DB_PATH) && statSync(DB_PATH).size > 0) {
    const raw = new Database(DB_PATH, { readonly: true });
    schema = (raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    raw.close();
  }
  // The snapshot from before the update, or, when retention has removed it,
  // the newest one the older program can open.
  const findSnapshot = (named: string | null, schemaVersion: number) =>
    (named && snapshotFile(SNAPSHOT_DIR, named) ? named : null) ?? newestSnapshotUpTo(SNAPSHOT_DIR, schemaVersion)?.id ?? null;
  const r = rollback(updaterIo, schema, "evelane restore", findSnapshot);
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  lock.release();
  process.exit(r.code);
}

// Loaded only here: `api` and the other subcommands above need no client build.
const { ASSETS } = await import("./assets");

const lock = lockOrExit("not started", { writePid: true });
// Let go of the lock and the pid file on the way out.
process.on("exit", () => lock.release());
// The signals that stop the server: Ctrl-C and `kill` everywhere; on Windows
// also closing the console window and Ctrl-Break.
const STOP_SIGNALS: NodeJS.Signals[] =
  process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
// Until the server is up, stopping just exits: SQLite rolls back whatever was
// half done, and the lock goes with the process.
const exitNow = () => process.exit(0);
for (const signal of STOP_SIGNALS) process.on(signal, exitNow);

const log = createLogger(join(DATA_DIR, LOG_FILE));
log("info", `Evelane ${VERSION} starting`);
log("info", `data folder ${DATA_DIR}`);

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

// Before opening the database: refuse one from a newer Evelane, and take a
// snapshot, always before a migration and otherwise when something changed
// since the latest snapshot (request stats aside).
let startSnapshot: SnapshotAttempt | null = null;
if (existsSync(DB_PATH) && statSync(DB_PATH).size > 0) {
  let raw: Database | null = null;
  let reason: SnapshotReason | null = null;
  try {
    raw = new Database(DB_PATH);
    reason = pendingMigrations(raw) > 0 ? "migrate" : unchangedSinceLatest(raw, SNAPSHOT_DIR) ? null : "start";
    if (reason) {
      const taken = takeSnapshot(raw, SNAPSHOT_DIR, reason);
      startSnapshot = { at: taken.created_at, reason, id: taken.id, error: null };
      log("info", `snapshot ${taken.id}`); // copied to the backup folder by createApp
    } else {
      log("info", "no snapshot at start: nothing changed since the latest one");
    }
  } catch (err) {
    if (err instanceof NewerDatabaseError) refuseNewer(err);
    log("error", `snapshot at start failed: ${errorMessage(err)}`);
    if (reason) startSnapshot = { at: new Date().toISOString(), reason, id: null, error: errorMessage(err) };
    // Never migrate without a snapshot to go back to.
    if (reason === "migrate") {
      const msg = `not started: the database needs upgrading, and the snapshot before the upgrade failed (${errorMessage(err)}). Free some disk space or check ${SNAPSHOT_DIR}, then start again.`;
      log("error", msg);
      console.error(msg);
      process.exit(1);
    }
  } finally {
    raw?.close();
  }
}

// A database from a newer Evelane: say so, and which snapshot to go back to.
function refuseNewer(err: NewerDatabaseError): never {
  const snap = newestSnapshotUpTo(SNAPSHOT_DIR, err.known);
  const msg =
    `not started: ${err.message}. ` +
    (snap
      ? `To keep using this one instead, restore the snapshot from before the upgrade (changes made since are lost): ${IS_COMPILED ? "evelane restore" : "bun run server restore"} ${snap.id}`
      : "There is no snapshot from before the upgrade to go back to.");
  log("error", msg);
  console.error(msg);
  process.exit(1);
}

let db: Database;
try {
  db = createDb(DB_PATH);
} catch (err) {
  if (err instanceof NewerDatabaseError) refuseNewer(err);
  throw err;
}
const stopping = new AbortController();
const app = createApp(db, {
  signal: stopping.signal,
  snapshotDir: SNAPSHOT_DIR,
  logFile: join(DATA_DIR, LOG_FILE),
  host: HOST,
  dataDir: DATA_DIR,
  startSnapshot,
  assets: IS_COMPILED ? ASSETS : undefined,
  updater: IS_COMPILED ? createUpdater(updaterIo) : undefined,
  onUpdated: (version) => void stop(`update to ${version}`, startUpdated),
});

// After an update: the new binary is at process.execPath. Under the systemd
// unit of `evelane autostart`, exiting with RESTART_EXIT_CODE has systemd
// start it; otherwise it is started here, detached, once this server has let
// go of the port and the data folder.
function startUpdated(): number {
  if (process.platform === "linux" && process.env.EVELANE_SYSTEMD === "1") return RESTART_EXIT_CODE;
  try {
    spawn(process.execPath, ["--no-open"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, EVELANE_NO_OPEN: "1" },
    }).unref();
  } catch (err) {
    log("error", `could not start the updated program, start it by hand: ${errorMessage(err)}`);
  }
  return 0;
}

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

// Always localhost, the address the README and the skill give: an installed
// app (the web app manifest) belongs to one origin, so opening another name
// for the same server would show a page that isn't the installed app's.
if (IS_COMPILED && process.env.EVELANE_NO_OPEN !== "1" && !process.argv.includes("--no-open")) {
  setTimeout(() => openBrowser(`http://localhost:${PORT}`), 800);
}

let server: ReturnType<typeof Bun.serve>;
try {
  server = Bun.serve({ hostname: HOST, port: PORT, fetch: app.fetch });
} catch (err) {
  const msg = `not started: could not listen on ${HOST}:${PORT} (${errorMessage(err)})`;
  log("error", msg);
  console.error(msg);
  process.exit(1);
}
log("info", `listening on http://${HOST}:${PORT}`);
if (!isLoopbackHost(HOST)) {
  const warning = `listening on ${HOST}, not only on this machine: anyone who can reach it on the network can read and change every board, because Evelane has no login. Over plain HTTP from another machine, the browser doesn't mark the UI's requests, so they are logged as an agent's, not yours. Unset HOST (or set it to 127.0.0.1) unless that is what you want.`;
  log("warn", warning);
  console.error(`\n${"!".repeat(72)}\nWARNING: ${warning}\n${"!".repeat(72)}\n`);
}

// Graceful stop: no new requests, the ones in flight (and the writes queued
// behind them) finish, the WAL is merged into the database, and the lock and
// pid file go. Requests still running after DRAIN_MS are cut off.
const DRAIN_MS = 3000;
// `then` runs once everything is closed and gives the exit code.
async function stop(signal: string, then: () => number = () => 0) {
  if (stopping.signal.aborted) return;
  log("info", `stopping (${signal})`);
  stopping.abort(); // ends the open change feeds
  const drained = await Promise.race([
    server.stop(false).then(() => true),
    Bun.sleep(DRAIN_MS).then(() => false),
  ]);
  if (!drained) {
    log("warn", `requests still running after ${DRAIN_MS} ms: cut off`);
    await server.stop(true);
  }
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
  } catch (err) {
    log("error", `closing the database failed: ${errorMessage(err)}`);
  }
  lock.release();
  log("info", "stopped");
  process.exit(then());
}
for (const signal of STOP_SIGNALS) {
  process.off(signal, exitNow);
  process.on(signal, () => void stop(signal));
}
