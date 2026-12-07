// Test helpers for the self-update (src/update.ts): a key pair, a fake GitHub
// and a fake installed binary in a temporary folder. Used by update.test.ts
// and server.test.ts; nothing here reaches the network.
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex, signedManifest, type UpdaterIo } from "./update";

export function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64");
  return { pub, sign: (data: Uint8Array) => sign(null, data, privateKey).toString("base64") };
}

export const DL = "https://github.com/AdrianoBotti/Evelane/releases/download/v1.3.0/";

export interface FakeGithubOptions {
  tag?: string; // the release's tag (default v1.3.0)
  name?: string; // the asset's name (default evelane)
  // What the signature covers, when it should not match what is served:
  signTag?: string; // another release's tag (a downgrade)
  signAsset?: string; // another system's asset
  signBin?: Uint8Array; // other bytes
  tamper?: "bin" | "sum" | "sig" | "status" | "offline";
  prefix?: string; // where the downloads live
  notesUrl?: string;
  hang?: "api" | "bin"; // never answers until the request is aborted
  contentLength?: number; // a Content-Length header on the binary
}

// Answers only when the request is aborted (a timeout), with its reason.
const hanging = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new Error("aborted")));
  });

// A fake GitHub serving one release, signed as release.yml signs it
// (signedManifest); the options change what it serves.
export function fakeGithub(bin: Uint8Array, signer: (d: Uint8Array) => string, opts: FakeGithubOptions = {}) {
  const tag = opts.tag ?? "v1.3.0";
  const name = opts.name ?? "evelane";
  const prefix = opts.prefix ?? DL;
  const calls: string[] = [];
  const served = new Uint8Array(opts.tamper === "bin" ? [...bin, 0] : bin);
  const manifest = signedManifest(opts.signTag ?? tag, opts.signAsset ?? name, sha256Hex(opts.signBin ?? bin));
  const files: Record<string, string | Uint8Array<ArrayBuffer>> = {
    [prefix + name]: served,
    [prefix + `${name}.sha256`]: `${opts.tamper === "sum" ? "0".repeat(64) : sha256Hex(served)}  ${name}\n`,
    [prefix + `${name}.sig`]: opts.tamper === "sig" ? signer(new Uint8Array([1, 2, 3])) : signer(new TextEncoder().encode(manifest)),
  };
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (opts.tamper === "offline") throw new Error("getaddrinfo ENOTFOUND api.github.com");
    if (url.endsWith("/releases/latest")) {
      if (opts.hang === "api") return hanging(init);
      if (opts.tamper === "status") return new Response("rate limited", { status: 403 });
      return Response.json({
        tag_name: tag,
        html_url: opts.notesUrl ?? `https://github.com/AdrianoBotti/Evelane/releases/tag/${tag}`,
        assets: Object.keys(files).map((u) => ({ name: u.slice(prefix.length), browser_download_url: u })),
      });
    }
    if (url === prefix + name && opts.hang === "bin") return hanging(init);
    if (url === prefix + name && opts.contentLength !== undefined) {
      return new Response(files[url], { headers: { "Content-Length": String(opts.contentLength) } });
    }
    return files[url] !== undefined ? new Response(files[url]) : new Response("nope", { status: 404 });
  };
  return { fetch, calls };
}

// A temporary folder with a fake running "binary".
export function fakeInstall(fetch: UpdaterIo["fetch"], over: Partial<UpdaterIo> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "evelane-update-"));
  const execPath = join(dir, over.platform === "win32" ? "evelane.exe" : "evelane");
  writeFileSync(execPath, "running 1.2.0");
  const io: UpdaterIo = {
    version: "1.2.0",
    publicKey: null,
    platform: "linux",
    arch: "x64",
    execPath,
    schemaVersion: 9,
    fetch,
    // The fake binaries say "evelane <version> binary": --version answers
    // "evelane <version>".
    probeVersion: async (p) => {
      const m = /^(evelane \S+) binary$/.exec(readFileSync(p, "utf8"));
      return m ? `${m[1]}\n` : null;
    },
    exists: existsSync,
    writeFile: (p, d, mode) => {
      writeFileSync(p, d);
      if (mode !== undefined) chmodSync(p, mode);
    },
    readFile: (p) => readFileSync(p, "utf8"),
    rename: renameSync,
    remove: unlinkSync,
    ...over,
  };
  return { dir, io, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

