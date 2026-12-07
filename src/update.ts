// Self-update: on demand only (Settings → Check for updates, or the API), the
// running binary asks GitHub Releases for the latest release, downloads the
// build for this system with its .sha256 and .sig, checks them against the
// Ed25519 public key built into this binary, runs the download once with
// --version, and puts it in place of itself:
//
//   evelane      → evelane.old      (kept for `evelane rollback`, with evelane.old.json)
//   evelane.new  → evelane
//
// On Windows the names are evelane.old.exe / evelane.new.exe: a running .exe
// can't be overwritten, but it can be renamed. The snapshot taken before the
// swap (reason "update") is the way back if the new version upgrades the
// database. Dev builds (version "dev") never update, so a self-built binary is
// never replaced.
//
// What is signed is not the binary alone but a short manifest naming the
// release tag, the asset and the binary's SHA-256 (signedManifest below), so a
// signed binary can't be served under another release (a downgrade) or as
// another system's asset. The manifest isn't published: the updater rebuilds
// it from the release's tag, the asset it asked for and the hash of the bytes
// it got, and checks the signature over that.
//
// Nothing here talks to the network, runs a program or touches a file except
// through UpdaterIo, so tests use a fake GitHub and a temporary "binary".
// It imports only node: modules: scripts/sign-release.ts runs it in the
// release job without `bun install`.
import { createHash, createPublicKey, verify } from "node:crypto";

// Set at build time by release.yml from the repository variable
// EVELANE_UPDATE_KEY: the base64 of the raw 32-byte Ed25519 public key
// (scripts/update-keygen.ts makes the pair).
declare const EVELANE_UPDATE_KEY: string | undefined;
export const UPDATE_PUBLIC_KEY: string | null =
  typeof EVELANE_UPDATE_KEY === "string" && EVELANE_UPDATE_KEY.trim() !== "" ? EVELANE_UPDATE_KEY.trim() : null;

export const RELEASE_REPO = "AdrianoBotti/Evelane";
export const LATEST_RELEASE_URL = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
const DOWNLOAD_PATH = `/${RELEASE_REPO}/releases/download/`;

// Limits on what GitHub may send: a binary is ~100 MB.
export const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;
export const API_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
export const PROBE_TIMEOUT_MS = 15_000;

export class UpdateRefused extends Error {}

export interface UpdateCheck {
  current: string;
  latest: string;
  available: boolean;
  notes_url: string | null;
}

export interface RollbackInfo {
  version: string; // the version of the binary kept as .old
  schema_version: number; // the newest database schema it can open
  snapshot: string | null; // the snapshot taken before the update
  replaced_at: string;
}

export interface UpdaterIo {
  version: string;
  publicKey: string | null;
  platform: string;
  arch: string;
  execPath: string;
  schemaVersion: number;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  // Runs `<path> --version` with a time limit; its stdout, or null when it
  // failed, timed out or wrote nothing.
  probeVersion(path: string, timeoutMs: number): Promise<string | null>;
  exists(path: string): boolean;
  writeFile(path: string, data: Uint8Array | string, mode?: number): void;
  readFile(path: string): string;
  rename(from: string, to: string): void;
  remove(path: string): void;
}

export interface UpdaterLimits {
  apiTimeoutMs?: number;
  downloadTimeoutMs?: number;
  maxBytes?: number;
}

// Where the previous (.old) and the downloaded (.new) binary go.
export function siblingPath(execPath: string, tag: "old" | "new", platform: string): string {
  if (platform === "win32" && /\.exe$/i.test(execPath)) return execPath.replace(/\.exe$/i, `.${tag}.exe`);
  return `${execPath}.${tag}`;
}
export const rollbackInfoPath = (execPath: string, platform: string) =>
  `${platform === "win32" ? execPath.replace(/\.exe$/i, "") : execPath}.old.json`;

// The release asset for this system; null where no build is published.
export function assetName(platform: string, arch: string): string | null {
  if (arch !== "x64") return null;
  if (platform === "linux") return "evelane";
  if (platform === "win32") return "evelane.exe";
  return null;
}

// "1.2.3" against "1.10.0": numeric, part by part; a "v" prefix and anything
// after "-" or "+" are ignored. Positive when a is newer.
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v
      .replace(/^v/i, "")
      .split(/[-+]/)[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// What a release signature covers: the tag, the asset's name and its SHA-256.
export function signedManifest(tag: string, asset: string, sha256: string): string {
  return `evelane-update-v1\n${tag}\n${asset}\n${sha256.toLowerCase()}\n`;
}

// Checks an Ed25519 signature (base64, as scripts/sign-release.ts writes it)
// of data against a raw public key (base64).
export function verifySignature(data: Uint8Array | string, signatureB64: string, publicKeyB64: string): boolean {
  const raw = Buffer.from(publicKeyB64.trim(), "base64");
  const sig = Buffer.from(signatureB64.trim(), "base64");
  if (raw.length !== 32 || sig.length !== 64) return false;
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
  return verify(null, typeof data === "string" ? Buffer.from(data, "utf8") : data, key, sig);
}

export const sha256Hex = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

// A download link from this repository's releases, and nothing else: parsed,
// so `..` segments and other hosts can't pass for one.
export function isReleaseDownload(url: string): boolean {
  try {
    const u = new URL(url);
    return u.origin === "https://github.com" && u.pathname.startsWith(DOWNLOAD_PATH) && !u.username && !u.password;
  } catch {
    return false;
  }
}

// A release page to link to from the UI: https://github.com only.
export function safeNotesUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    return u.origin === "https://github.com" ? u.href : null;
  } catch {
    return null;
  }
}

// Renames in order; if one fails, the ones done are undone in reverse. Throws
// the failure, saying where each file is when an undo fails too.
export function renameSteps(io: Pick<UpdaterIo, "rename">, steps: [from: string, to: string][]) {
  const done: [string, string][] = [];
  for (const [from, to] of steps) {
    try {
      io.rename(from, to);
      done.push([from, to]);
    } catch (err) {
      const stuck: string[] = [];
      for (const [f, t] of done.reverse()) {
        try {
          io.rename(t, f);
        } catch {
          stuck.push(`${f} is now ${t}`);
        }
      }
      const why = err instanceof Error ? err.message : String(err);
      if (stuck.length) throw new Error(`${why}; could not put everything back: ${stuck.join("; ")}. Rename it back by hand`);
      throw err;
    }
  }
}

interface GithubRelease {
  tag_name: string;
  html_url?: string;
  assets: { name: string; browser_download_url: string }[];
}

const HEADERS = { "User-Agent": "Evelane-updater", Accept: "application/vnd.github+json" };

// A response body, refused past max bytes (by Content-Length, then as it streams).
async function readCapped(r: Response, max: number, what: string): Promise<Uint8Array> {
  const declared = Number(r.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > max) throw new Error(`${what}: too large (${declared} bytes)`);
  if (!r.body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`${what}: too large (over ${max} bytes)`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export function createUpdater(io: UpdaterIo, limits: UpdaterLimits = {}) {
  const asset = assetName(io.platform, io.arch);
  const apiTimeout = limits.apiTimeoutMs ?? API_TIMEOUT_MS;
  const downloadTimeout = limits.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const maxBytes = limits.maxBytes ?? MAX_DOWNLOAD_BYTES;

  // Why this server can't update itself; null when it can.
  function unavailable(): string | null {
    if (io.version === "dev") return "Updates are off for development builds (version dev): build or download a release instead";
    if (!io.publicKey) return "This build has no update key, so it can't check a download: update by hand from the releases page";
    if (!asset) return `No release is built for ${io.platform}-${io.arch}: update by hand`;
    return null;
  }
  const refuseIfUnavailable = () => {
    const why = unavailable();
    if (why) throw new UpdateRefused(why);
  };

  async function latestRelease(): Promise<GithubRelease> {
    let r: Response;
    let body: Uint8Array;
    try {
      r = await io.fetch(LATEST_RELEASE_URL, { headers: HEADERS, signal: AbortSignal.timeout(apiTimeout) });
      if (!r.ok) throw new Error(`GitHub answered ${r.status} for the latest release`);
      body = await readCapped(r, 10 * 1024 * 1024, "the latest release");
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("GitHub answered")) throw err;
      throw new Error(`could not reach GitHub: ${err instanceof Error ? err.message : String(err)}`);
    }
    let rel: GithubRelease;
    try {
      rel = JSON.parse(new TextDecoder().decode(body)) as GithubRelease;
    } catch {
      throw new Error("GitHub's answer is not a release");
    }
    if (typeof rel?.tag_name !== "string" || !Array.isArray(rel.assets)) throw new Error("GitHub's answer is not a release");
    return rel;
  }

  async function check(): Promise<UpdateCheck> {
    refuseIfUnavailable();
    const rel = await latestRelease();
    const latest = rel.tag_name.replace(/^v/i, "");
    return {
      current: io.version,
      latest,
      available: compareVersions(latest, io.version) > 0,
      notes_url: safeNotesUrl(rel.html_url),
    };
  }

  async function download(url: string, what: string): Promise<Uint8Array> {
    if (!isReleaseDownload(url)) throw new Error(`${what}: not a download from ${RELEASE_REPO}'s releases`);
    let r: Response;
    try {
      r = await io.fetch(url, { headers: { "User-Agent": HEADERS["User-Agent"] }, signal: AbortSignal.timeout(downloadTimeout) });
    } catch (err) {
      throw new Error(`${what}: download failed (${err instanceof Error ? err.message : String(err)})`);
    }
    if (!r.ok) throw new Error(`${what}: download failed (${r.status})`);
    try {
      return await readCapped(r, maxBytes, what);
    } catch (err) {
      if (err instanceof Error && err.message.includes("too large")) throw err;
      throw new Error(`${what}: download failed (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  // Downloads the latest release and checks it: its .sha256, the signature
  // over its manifest, and that it runs and says it is that version. On
  // success the new binary is at evelane.new, ready for swap().
  async function prepare(): Promise<{ version: string; path: string }> {
    refuseIfUnavailable();
    const rel = await latestRelease();
    const latest = rel.tag_name.replace(/^v/i, "");
    if (compareVersions(latest, io.version) <= 0) throw new UpdateRefused(`Evelane ${io.version} is already the latest version`);
    const find = (name: string) => {
      const a = rel.assets.find((x) => x.name === name);
      if (!a) throw new Error(`release ${rel.tag_name} has no ${name}`);
      return a.browser_download_url;
    };
    const [binUrl, sumUrl, sigUrl] = [find(asset!), find(`${asset}.sha256`), find(`${asset}.sig`)];
    const sig = new TextDecoder().decode(await download(sigUrl, `${asset}.sig`));
    const sum = new TextDecoder().decode(await download(sumUrl, `${asset}.sha256`)).trim().split(/\s+/)[0]?.toLowerCase();
    const bin = await download(binUrl, asset!);
    const hash = sha256Hex(bin);
    if (!sum || hash !== sum) throw new Error(`${asset}: the download doesn't match its .sha256`);
    // Signed for this tag, this asset and these bytes, with the key in this build.
    if (!verifySignature(signedManifest(rel.tag_name, asset!, hash), sig, io.publicKey!)) {
      throw new Error(`${asset}: the signature doesn't match release ${rel.tag_name}'s ${asset} signed with the key in this build; not installed`);
    }
    const path = siblingPath(io.execPath, "new", io.platform);
    io.writeFile(path, bin, 0o755);
    const said = (await io.probeVersion(path, PROBE_TIMEOUT_MS))?.trim();
    if (said !== `evelane ${latest}`) {
      discard();
      throw new Error(`the downloaded ${asset} doesn't run here (asked for its version, it ${said ? `said "${said}"` : "said nothing"}); not installed`);
    }
    return { version: latest, path };
  }

  // Puts the prepared binary in place of the running one, keeping the running
  // one as .old (an older .old goes) with what `evelane rollback` needs. The
  // info file, which describes the running binary, is written first: if that
  // fails nothing has been replaced.
  function swap(snapshot: string | null) {
    const next = siblingPath(io.execPath, "new", io.platform);
    const old = siblingPath(io.execPath, "old", io.platform);
    if (!io.exists(next)) throw new Error("no downloaded update to install");
    if (io.exists(old)) io.remove(old);
    const info: RollbackInfo = {
      version: io.version,
      schema_version: io.schemaVersion,
      snapshot,
      replaced_at: new Date().toISOString(),
    };
    try {
      io.writeFile(rollbackInfoPath(io.execPath, io.platform), JSON.stringify(info, null, 2) + "\n");
    } catch (err) {
      throw new Error(`could not write ${rollbackInfoPath(io.execPath, io.platform)} (${err instanceof Error ? err.message : String(err)}); nothing replaced`);
    }
    renameSteps(io, [
      [io.execPath, old],
      [next, io.execPath],
    ]);
  }

  // Drops a prepared download that won't be installed.
  function discard() {
    const next = siblingPath(io.execPath, "new", io.platform);
    try {
      if (io.exists(next)) io.remove(next);
    } catch {
      // left behind; the next update overwrites it
    }
  }

  return { unavailable, check, prepare, swap, discard };
}
export type Updater = ReturnType<typeof createUpdater>;

// `evelane rollback`: swaps the program with the one the last update replaced
// (which then becomes .old, so a second rollback goes forward again). Refused
// when the database has a newer schema than that program can open: the
// message names the snapshot to restore first, the one taken before the
// update or, when retention has removed it, the newest one that program can
// open (findSnapshot answers both).
export function rollback(
  io: UpdaterIo,
  dbSchemaVersion: number | null,
  restoreCommand: string,
  findSnapshot: (named: string | null, schemaVersion: number) => string | null = (named) => named,
): { code: number; out: string; err: string } {
  const old = siblingPath(io.execPath, "old", io.platform);
  const infoPath = rollbackInfoPath(io.execPath, io.platform);
  if (!io.exists(old) || !io.exists(infoPath)) {
    return { code: 1, out: "", err: `nothing to roll back to: no ${old} from an update\n` };
  }
  let info: RollbackInfo;
  try {
    info = JSON.parse(io.readFile(infoPath)) as RollbackInfo;
  } catch {
    return { code: 1, out: "", err: `rollback refused: ${infoPath} can't be read\n` };
  }
  if (dbSchemaVersion !== null && dbSchemaVersion > info.schema_version) {
    const id = findSnapshot(info.snapshot, info.schema_version);
    const snap = id
      ? `Restore ${id === info.snapshot ? "the snapshot taken before the update" : "the newest snapshot it can open"} first (changes made since are lost): ${restoreCommand} ${id}, then run rollback again.`
      : "There is no snapshot it can open to restore.";
    return {
      code: 1,
      out: "",
      err: `rollback refused: the database was upgraded since (schema ${dbSchemaVersion}), and Evelane ${info.version} only opens schema ${info.schema_version} or older. ${snap}\n`,
    };
  }
  const tmp = siblingPath(io.execPath, "new", io.platform);
  try {
    if (io.exists(tmp)) io.remove(tmp);
    renameSteps(io, [
      [io.execPath, tmp],
      [old, io.execPath],
      [tmp, old],
    ]);
  } catch (err) {
    return { code: 1, out: "", err: `rollback failed: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  const now: RollbackInfo = { version: io.version, schema_version: io.schemaVersion, snapshot: info.snapshot, replaced_at: new Date().toISOString() };
  let note = "";
  try {
    io.writeFile(infoPath, JSON.stringify(now, null, 2) + "\n");
  } catch {
    note = ` (${infoPath} could not be updated: a second rollback would use the old details)`;
  }
  return {
    code: 0,
    out: `rolled back to Evelane ${info.version}; Evelane ${io.version} is kept as ${old}${note}. Start Evelane again.\n`,
    err: "",
  };
}
