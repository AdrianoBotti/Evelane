import { dirname, join } from "node:path";
import { createApp, createDb } from "./server";
import { FAVICON_SVG, INDEX_HTML, INDEX_JS, STYLE_CSS } from "./assets";

// Set to true at build time via `--define EVELANE_COMPILED=true` (see the
// `bundle` / `bundle:win` scripts). When packaged, data and log files live
// next to the executable and the client is served from the embedded strings.
declare const EVELANE_COMPILED: boolean | undefined;

const IS_COMPILED = typeof EVELANE_COMPILED !== "undefined" && EVELANE_COMPILED === true;
const DATA_DIR = IS_COMPILED ? dirname(process.execPath) : join(import.meta.dir, "..");

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4747);

const db = createDb(join(DATA_DIR, "evelane.db"));
const app = createApp(db, {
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
