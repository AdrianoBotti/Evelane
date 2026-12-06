import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { createApp, createDb } from "./server";
import { restoreDatabase, takeSnapshot } from "./snapshots";
import { FAVICON_SVG, INDEX_HTML, INDEX_JS, STYLE_CSS } from "./assets";

// Set to true at build time via `--define EVELANE_COMPILED=true` (see the
// `bundle` / `bundle:win` scripts). When packaged, data and log files live
// next to the executable and the client is served from the embedded strings.
declare const EVELANE_COMPILED: boolean | undefined;

const IS_COMPILED = typeof EVELANE_COMPILED !== "undefined" && EVELANE_COMPILED === true;
const DATA_DIR = IS_COMPILED ? dirname(process.execPath) : join(import.meta.dir, "..");

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4747);

const DB_PATH = join(DATA_DIR, "evelane.db");
const SNAPSHOT_DIR = join(DATA_DIR, "snapshots");

// `evelane restore <file or snapshot id>`: replaces the whole database, for
// when the server will not start. Run it with the server stopped.
if (process.argv[2] === "restore") {
  try {
    const { from, saved } = restoreDatabase(DB_PATH, SNAPSHOT_DIR, process.argv[3] ?? "");
    console.log(`restored ${DB_PATH} from ${from}`);
    console.log(saved ? `the database it replaced is in ${saved}` : "there was no database to keep");
    process.exit(0);
  } catch (err) {
    console.error(`restore failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

// A snapshot at every start, before migrations change anything.
if (existsSync(DB_PATH) && statSync(DB_PATH).size > 0) {
  try {
    const raw = new Database(DB_PATH);
    try {
      takeSnapshot(raw, SNAPSHOT_DIR, "start");
    } finally {
      raw.close();
    }
  } catch (err) {
    console.error(`snapshot at start failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const db = createDb(DB_PATH);
const app = createApp(db, {
  snapshotDir: SNAPSHOT_DIR,
  logFile: join(DATA_DIR, "evelane.log"),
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
