// The self-update (src/update.ts) against a fake GitHub and a temporary
// "binary": nothing here reaches the network or replaces a real program.
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assetName,
  compareVersions,
  createUpdater,
  isReleaseDownload,
  renameSteps,
  rollback,
  safeNotesUrl,
  sha256Hex,
  siblingPath,
  signedManifest,
  UpdateRefused,
  verifySignature,
  type UpdaterIo,
} from "./update";
import { fakeGithub, fakeInstall, keyPair } from "./update-fakes";

const NEW_BIN = new TextEncoder().encode("evelane 1.3.0 binary");

describe("versions and signatures", () => {
  test("compares versions part by part, numerically", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.2", "1.2.1")).toBeLessThan(0);
    expect(compareVersions("2.0.0-rc.1", "1.9.0")).toBeGreaterThan(0);
  });

  test("verifies an Ed25519 signature, and nothing else", () => {
    const k = keyPair();
    const other = keyPair();
    expect(verifySignature(NEW_BIN, k.sign(NEW_BIN), k.pub)).toBe(true);
    expect(verifySignature(NEW_BIN, other.sign(NEW_BIN), k.pub)).toBe(false);
    expect(verifySignature(new Uint8Array([1]), k.sign(NEW_BIN), k.pub)).toBe(false);
    expect(verifySignature(NEW_BIN, "not base64 at all", k.pub)).toBe(false);
    expect(verifySignature(NEW_BIN, k.sign(NEW_BIN), "c2hvcnQ=")).toBe(false);
  });

  test("names the release asset and the .old/.new files per system", () => {
    expect(assetName("linux", "x64")).toBe("evelane");
    expect(assetName("win32", "x64")).toBe("evelane.exe");
    expect(assetName("linux", "arm64")).toBeNull();
    expect(assetName("darwin", "x64")).toBeNull();
    expect(siblingPath("/opt/evelane", "old", "linux")).toBe("/opt/evelane.old");
    expect(siblingPath("C:\\E\\evelane.exe", "new", "win32")).toBe("C:\\E\\evelane.new.exe");
  });
});

describe("updater", () => {
  test("refuses for dev builds, builds without a key, and systems without a release, without any request", async () => {
    const k = keyPair();
    const gh = fakeGithub(NEW_BIN, k.sign);
    for (const [over, text] of [
      [{ version: "dev", publicKey: k.pub }, "off for development builds"],
      [{ publicKey: null }, "no update key"],
      [{ publicKey: k.pub, arch: "arm64" }, "No release is built for linux-arm64"],
    ] as const) {
      const { io, cleanup } = fakeInstall(gh.fetch, over);
      const u = createUpdater(io);
      expect(u.unavailable()).toContain(text);
      await expect(u.check()).rejects.toBeInstanceOf(UpdateRefused);
      await expect(u.prepare()).rejects.toBeInstanceOf(UpdateRefused);
      cleanup();
    }
    expect(gh.calls).toEqual([]);
  });

  test("check reports the latest release", async () => {
    const k = keyPair();
    const { io, cleanup } = fakeInstall(fakeGithub(NEW_BIN, k.sign).fetch, { publicKey: k.pub });
    expect(await createUpdater(io).check()).toEqual({
      current: "1.2.0",
      latest: "1.3.0",
      available: true,
      notes_url: "https://github.com/AdrianoBotti/Evelane/releases/tag/v1.3.0",
    });
    cleanup();
    const same = fakeInstall(fakeGithub(NEW_BIN, k.sign, { tag: "v1.2.0" }).fetch, { publicKey: k.pub });
    expect((await createUpdater(same.io).check()).available).toBe(false);
    await expect(createUpdater(same.io).prepare()).rejects.toThrow("already the latest version");
    same.cleanup();
  });

  test("prepare downloads and checks the binary; swap puts it in place and keeps the old one for rollback", async () => {
    const k = keyPair();
    const { dir, io, cleanup } = fakeInstall(fakeGithub(NEW_BIN, k.sign).fetch, { publicKey: k.pub });
    const u = createUpdater(io);
    const prepared = await u.prepare();
    expect(prepared.version).toBe("1.3.0");
    expect(readFileSync(join(dir, "evelane.new"), "utf8")).toBe("evelane 1.3.0 binary");
    if (process.platform !== "win32") expect(statSync(join(dir, "evelane.new")).mode & 0o777).toBe(0o755);
    u.swap("2026-12-07T10-00-00-000Z_update");
    expect(readFileSync(io.execPath, "utf8")).toBe("evelane 1.3.0 binary");
    expect(readFileSync(join(dir, "evelane.old"), "utf8")).toBe("running 1.2.0");
    expect(existsSync(join(dir, "evelane.new"))).toBe(false);
    const info = JSON.parse(readFileSync(join(dir, "evelane.old.json"), "utf8"));
    expect(info).toMatchObject({ version: "1.2.0", schema_version: 9, snapshot: "2026-12-07T10-00-00-000Z_update" });
    cleanup();
  });

  test("refuses a download that doesn't match its .sha256 or its signature, or comes from elsewhere, and keeps nothing", async () => {
    const k = keyPair();
    const cases = [
      [{ tamper: "bin" as const }, "signature doesn't match"], // the .sha256 matches the changed binary
      [{ tamper: "sum" as const }, "doesn't match its .sha256"],
      [{ tamper: "sig" as const }, "signature doesn't match"],
      [{ prefix: "https://evil.example/" }, "not a download from AdrianoBotti/Evelane"],
      [{ tamper: "status" as const }, "GitHub answered 403"],
      [{ tamper: "offline" as const }, "could not reach GitHub"],
    ] as const;
    for (const [opts, text] of cases) {
      const { dir, io, cleanup } = fakeInstall(fakeGithub(NEW_BIN, k.sign, opts).fetch, { publicKey: k.pub });
      await expect(createUpdater(io).prepare()).rejects.toThrow(text);
      expect(existsSync(join(dir, "evelane.new"))).toBe(false);
      expect(readFileSync(io.execPath, "utf8")).toBe("running 1.2.0");
      cleanup();
    }
    // Signed with another key than the one built in.
    const other = keyPair();
    const { io, cleanup } = fakeInstall(fakeGithub(NEW_BIN, other.sign).fetch, { publicKey: k.pub });
    await expect(createUpdater(io).prepare()).rejects.toThrow("signed with the key in this build");
    cleanup();
  });

  test("the signature binds the tag, the asset and the bytes: downgrades, other systems' builds and other bytes are refused", async () => {
    const k = keyPair();
    const OLD_BIN = new TextEncoder().encode("evelane 1.1.0 binary");
    const cases: [Uint8Array, Parameters<typeof fakeGithub>[2]][] = [
      // An older signed release served as the newest one.
      [OLD_BIN, { signTag: "v1.1.0" }],
      // The Windows build, signed as evelane.exe, served as the Linux asset.
      [NEW_BIN, { signAsset: "evelane.exe" }],
      // A manifest for other bytes (its .sha256 matching what is served).
      [NEW_BIN, { signBin: OLD_BIN }],
    ];
    for (const [bin, opts] of cases) {
      const { dir, io, cleanup } = fakeInstall(fakeGithub(bin, k.sign, opts).fetch, { publicKey: k.pub });
      await expect(createUpdater(io).prepare()).rejects.toThrow("signature doesn't match release v1.3.0's evelane");
      expect(existsSync(join(dir, "evelane.new"))).toBe(false);
      cleanup();
    }
  });

  test("refuses a download that doesn't run, or says another version, and removes it", async () => {
    const k = keyPair();
    for (const [probe, said] of [
      [async () => null, "said nothing"],
      [async () => "evelane 1.2.9\n", 'said "evelane 1.2.9"'],
    ] as const) {
      const { dir, io, cleanup } = fakeInstall(fakeGithub(NEW_BIN, k.sign).fetch, { publicKey: k.pub, probeVersion: probe });
      await expect(createUpdater(io).prepare()).rejects.toThrow(said);
      expect(existsSync(join(dir, "evelane.new"))).toBe(false);
      expect(readFileSync(io.execPath, "utf8")).toBe("running 1.2.0");
      cleanup();
    }
  });

  test("gives up on a GitHub that doesn't answer, and on downloads over the size cap", async () => {
    const k = keyPair();
    for (const [opts, limits, text] of [
      [{ hang: "api" }, { apiTimeoutMs: 50 }, "could not reach GitHub"],
      [{ hang: "bin" }, { downloadTimeoutMs: 50 }, "evelane: download failed"],
      [{ contentLength: 1_000_000 }, { maxBytes: 1000 }, "too large (1000000 bytes)"],
      [{}, { maxBytes: 10 }, "too large (over 10 bytes)"], // streamed past the cap
    ] as const) {
      const { dir, io, cleanup } = fakeInstall(fakeGithub(NEW_BIN, k.sign, opts).fetch, { publicKey: k.pub });
      await expect(createUpdater(io, limits).prepare()).rejects.toThrow(text);
      expect(existsSync(join(dir, "evelane.new"))).toBe(false);
      cleanup();
    }
  });

  test("download links are parsed: other hosts, .. segments and credentials don't pass", () => {
    expect(isReleaseDownload("https://github.com/AdrianoBotti/Evelane/releases/download/v1.3.0/evelane")).toBe(true);
    for (const url of [
      "https://github.com/AdrianoBotti/Evelane/releases/download/../../../Evil/x/releases/download/v1/evelane",
      "https://github.com/AdrianoBotti/Evelane/releases/download/%2e%2e/%2e%2e/%2e%2e/Evil/evelane",
      "https://github.com.evil.example/AdrianoBotti/Evelane/releases/download/v1/evelane",
      "http://github.com/AdrianoBotti/Evelane/releases/download/v1/evelane",
      "https://user:pw@github.com/AdrianoBotti/Evelane/releases/download/v1/evelane",
      "not a url",
    ]) {
      expect(isReleaseDownload(url)).toBe(false);
    }
  });

  test("the release notes link is kept only when it is on https://github.com", async () => {
    expect(safeNotesUrl("https://github.com/AdrianoBotti/Evelane/releases/tag/v1.3.0")).toBe("https://github.com/AdrianoBotti/Evelane/releases/tag/v1.3.0");
    for (const bad of ["javascript:alert(1)", "http://github.com/x", "https://evil.example/", 5, null]) expect(safeNotesUrl(bad)).toBeNull();
    const k = keyPair();
    const { io, cleanup } = fakeInstall(fakeGithub(NEW_BIN, k.sign, { notesUrl: "javascript:alert(1)" }).fetch, { publicKey: k.pub });
    expect((await createUpdater(io).check()).notes_url).toBeNull();
    cleanup();
  });

  test("a failed swap puts the running program back; one that can't write the rollback info replaces nothing", async () => {
    const k = keyPair();
    // The second rename (evelane.new → evelane) fails: the first is undone.
    let renames = 0;
    const a = fakeInstall(fakeGithub(NEW_BIN, k.sign).fetch, { publicKey: k.pub });
    const u = createUpdater({
      ...a.io,
      rename: (from, to) => {
        if (++renames === 2) throw new Error("EBUSY");
        a.io.rename(from, to);
      },
    });
    await u.prepare();
    expect(() => u.swap(null)).toThrow("EBUSY");
    expect(readFileSync(a.io.execPath, "utf8")).toBe("running 1.2.0");
    expect(existsSync(join(a.dir, "evelane.old"))).toBe(false);
    a.cleanup();
    // The info file can't be written: no rename happens at all.
    const b = fakeInstall(fakeGithub(NEW_BIN, k.sign).fetch, { publicKey: k.pub });
    const ub = createUpdater({
      ...b.io,
      writeFile: (p, d, m) => {
        if (p.endsWith(".old.json")) throw new Error("EACCES");
        b.io.writeFile(p, d, m);
      },
      rename: () => {
        throw new Error("no rename expected");
      },
    });
    await ub.prepare();
    expect(() => ub.swap(null)).toThrow("nothing replaced");
    expect(readFileSync(b.io.execPath, "utf8")).toBe("running 1.2.0");
    b.cleanup();
  });

  test("renameSteps undoes what it did, and names what it couldn't put back", () => {
    const moves: string[] = [];
    const io = (failOn: string[]) => ({
      rename: (from: string, to: string) => {
        if (failOn.includes(`${from}>${to}`)) throw new Error(`cannot ${from}>${to}`);
        moves.push(`${from}>${to}`);
      },
    });
    expect(() => renameSteps(io(["c>d"]), [["a", "b"], ["c", "d"]])).toThrow("cannot c>d");
    expect(moves).toEqual(["a>b", "b>a"]);
    moves.length = 0;
    expect(() => renameSteps(io(["c>d", "b>a"]), [["a", "b"], ["c", "d"]])).toThrow("could not put everything back: a is now b");
  });

  test("on Windows the running .exe is moved aside as evelane.old.exe", async () => {
    const k = keyPair();
    const { dir, io, cleanup } = fakeInstall(fakeGithub(NEW_BIN, k.sign, { name: "evelane.exe" }).fetch, { publicKey: k.pub, platform: "win32" });
    const u = createUpdater(io);
    await u.prepare();
    u.swap(null);
    expect(readFileSync(join(dir, "evelane.exe"), "utf8")).toBe("evelane 1.3.0 binary");
    expect(readFileSync(join(dir, "evelane.old.exe"), "utf8")).toBe("running 1.2.0");
    expect(existsSync(join(dir, "evelane.old.json"))).toBe(true);
    cleanup();
  });
});

describe("rollback", () => {
  async function updated() {
    const k = keyPair();
    const before = fakeInstall(fakeGithub(NEW_BIN, k.sign).fetch, { publicKey: k.pub });
    const u = createUpdater(before.io);
    await u.prepare();
    u.swap("2026-12-07T10-00-00-000Z_update");
    // Now running the new binary, which knows schema 10.
    return { ...before, io: { ...before.io, version: "1.3.0", schemaVersion: 10 } };
  }

  test("swaps back to the previous program when the database still fits it; a second rollback goes forward", async () => {
    const { dir, io, cleanup } = await updated();
    const r = rollback(io, 9, "evelane restore");
    expect(r.code).toBe(0);
    expect(r.out).toContain("rolled back to Evelane 1.2.0");
    expect(readFileSync(io.execPath, "utf8")).toBe("running 1.2.0");
    expect(readFileSync(join(dir, "evelane.old"), "utf8")).toBe("evelane 1.3.0 binary");
    expect(JSON.parse(readFileSync(join(dir, "evelane.old.json"), "utf8"))).toMatchObject({ version: "1.3.0", schema_version: 10 });
    cleanup();
  });

  test("refuses when the database was upgraded since, naming the snapshot to restore", async () => {
    const { io, cleanup } = await updated();
    const r = rollback(io, 10, "evelane restore");
    expect(r.code).toBe(1);
    expect(r.err).toContain("the database was upgraded since (schema 10)");
    expect(r.err).toContain("evelane restore 2026-12-07T10-00-00-000Z_update");
    expect(readFileSync(io.execPath, "utf8")).toBe("evelane 1.3.0 binary");
    cleanup();
  });

  test("names the newest snapshot the old program can open when the one from the update is gone", async () => {
    const { io, cleanup } = await updated();
    const r = rollback(io, 10, "evelane restore", (named, schema) => (named === "2026-12-07T10-00-00-000Z_update" && schema === 9 ? "2026-12-01T00-00-00-000Z_hourly" : null));
    expect(r.err).toContain("Restore the newest snapshot it can open first (changes made since are lost): evelane restore 2026-12-01T00-00-00-000Z_hourly");
    const none = rollback(io, 10, "evelane restore", () => null);
    expect(none.err).toContain("There is no snapshot it can open to restore.");
    cleanup();
  });

  test("a rename that fails mid-rollback is undone: the program stays in place", async () => {
    const { dir, io, cleanup } = await updated();
    let n = 0;
    const r = rollback(
      {
        ...io,
        rename: (from, to) => {
          if (++n === 3) throw new Error("EPERM");
          io.rename(from, to);
        },
      },
      9,
      "evelane restore",
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("rollback failed: EPERM");
    expect(readFileSync(io.execPath, "utf8")).toBe("evelane 1.3.0 binary");
    expect(readFileSync(join(dir, "evelane.old"), "utf8")).toBe("running 1.2.0");
    cleanup();
  });

  test("says when there is nothing to roll back to", () => {
    const { io, cleanup } = fakeInstall(async () => new Response(""));
    expect(rollback(io, 9, "evelane restore").err).toContain("nothing to roll back to");
    cleanup();
  });
});

describe("release signing (scripts/sign-release.ts)", () => {
  const SCRIPT = join(import.meta.dir, "..", "scripts", "sign-release.ts");
  const pair = () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    return {
      pub: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"),
      pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    };
  };
  const run = (env: Record<string, string>, args: string[]) => {
    const base = { ...process.env };
    delete base.EVELANE_SIGNING_KEY;
    delete base.EVELANE_UPDATE_KEY;
    return Bun.spawnSync(["bun", SCRIPT, ...args], { env: { ...base, ...env } });
  };

  test("writes .sha256 and .sig that the updater accepts", () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-sign-"));
    const file = join(dir, "evelane");
    writeFileSync(file, NEW_BIN);
    const k = pair();
    const p = run({ EVELANE_SIGNING_KEY: k.pem, EVELANE_UPDATE_KEY: k.pub }, ["--tag", "v1.3.0", file]);
    expect(p.exitCode).toBe(0);
    expect(readFileSync(`${file}.sha256`, "utf8")).toBe(`${sha256Hex(NEW_BIN)}  evelane\n`);
    const sig = readFileSync(`${file}.sig`, "utf8");
    expect(verifySignature(signedManifest("v1.3.0", "evelane", sha256Hex(NEW_BIN)), sig, k.pub)).toBe(true);
    // Not the bare bytes, nor another tag or asset.
    expect(verifySignature(NEW_BIN, sig, k.pub)).toBe(false);
    expect(verifySignature(signedManifest("v1.2.0", "evelane", sha256Hex(NEW_BIN)), sig, k.pub)).toBe(false);
    expect(verifySignature(signedManifest("v1.3.0", "evelane.exe", sha256Hex(NEW_BIN)), sig, k.pub)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("fails when a key is missing or the two keys are not one pair", () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-sign-"));
    const file = join(dir, "evelane");
    writeFileSync(file, NEW_BIN);
    const k = pair();
    const noTag = run({ EVELANE_SIGNING_KEY: k.pem, EVELANE_UPDATE_KEY: k.pub }, [file]);
    expect(noTag.exitCode).toBe(2);
    const missing = run({ EVELANE_UPDATE_KEY: k.pub }, ["--tag", "v1.3.0", file]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain("must both be set");
    const mismatched = run({ EVELANE_SIGNING_KEY: k.pem, EVELANE_UPDATE_KEY: pair().pub }, ["--tag", "v1.3.0", file]);
    expect(mismatched.exitCode).toBe(1);
    expect(mismatched.stderr.toString()).toContain("not one key pair");
    expect(existsSync(`${file}.sig`)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("release job without bun install", () => {
  test("src/update.ts and scripts/sign-release.ts import only node: modules and each other", () => {
    for (const file of [join(import.meta.dir, "update.ts"), join(import.meta.dir, "..", "scripts", "sign-release.ts")]) {
      const specs = [...readFileSync(file, "utf8").matchAll(/^import[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
      for (const spec of specs) expect(spec.startsWith("node:") || spec === "../src/update").toBe(true);
    }
  });
});
