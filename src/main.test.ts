// The server process (src/main.ts): version, snapshots at start, refusing a
// newer database, graceful stop. Each test runs the real entry point on a
// throwaway data folder and port.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SCHEMA_VERSION } from "./db/migrations";

const MAIN = join(import.meta.dir, "main.ts");
let nextPort = 4900 + Math.floor(Math.random() * 500);

function env(dir: string, port: number) {
  return { ...process.env, EVELANE_DATA_DIR: dir, PORT: String(port), EVELANE_NO_OPEN: "1" };
}

// The address to probe a server started with this HOST on. "localhost" may
// resolve to ::1 first, and then the server listens there, not on 127.0.0.1.
function probeHost(host: string | undefined) {
  if (host === undefined || host === "0.0.0.0") return "127.0.0.1";
  return host === "::" ? "[::1]" : host;
}

// Starts the server and waits until it answers; returns it with its port.
async function start(dir: string, extraEnv: Record<string, string> = {}) {
  const port = nextPort++;
  const proc = Bun.spawn(["bun", MAIN], { env: { ...env(dir, port), ...extraEnv }, stdout: "ignore", stderr: "pipe" });
  const host = probeHost(extraEnv.HOST);
  for (let i = 0; i < 100; i++) {
    const up = await fetch(`http://${host}:${port}/api/version`)
      .then((r) => r.ok)
      .catch(() => false);
    if (up) return { proc, port };
    if (proc.exitCode !== null) throw new Error(`server exited: ${await new Response(proc.stderr).text()}`);
    await Bun.sleep(50);
  }
  proc.kill("SIGKILL");
  throw new Error("server did not answer");
}

async function stop(proc: ReturnType<typeof Bun.spawn>) {
  proc.kill("SIGTERM");
  return proc.exited;
}

const snapshots = (dir: string) => (existsSync(join(dir, "snapshots")) ? readdirSync(join(dir, "snapshots")).sort() : []);
const tempDir = () => mkdtempSync(join(tmpdir(), "evelane-main-"));
// Stop signals can't be sent to a process on Windows the way they are here.
const posix = process.platform !== "win32";

describe("server process", () => {
  test("autostart refuses to run from source: it would start bun, not the binary", () => {
    const dir = tempDir();
    const p = Bun.spawnSync(["bun", MAIN, "autostart", "on"], { env: { ...process.env, EVELANE_DATA_DIR: dir } });
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toContain("autostart needs the compiled evelane binary");
    rmSync(dir, { recursive: true, force: true });
  });

  test("rollback refuses to run from source", () => {
    const dir = tempDir();
    const p = Bun.spawnSync(["bun", MAIN, "rollback"], { env: { ...process.env, EVELANE_DATA_DIR: dir } });
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toContain("rollback is for the compiled evelane binary");
    rmSync(dir, { recursive: true, force: true });
  });

  test("init sets a project up through the running server, in the given home folder", async () => {
    const dir = tempDir();
    const project = join(dir, "proj");
    const home = join(dir, "home");
    mkdirSync(project);
    mkdirSync(join(home, ".claude"), { recursive: true });
    const s = await start(join(dir, "data"));
    try {
      const proc = Bun.spawn(["bun", MAIN, "init", project, "--board", "Init test"], {
        env: { ...env(join(dir, "data"), s.port), HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      expect(readFileSync(join(project, "AGENTS.md"), "utf8")).toContain("This project's board is **Init test**");
      expect(existsSync(join(home, ".claude", "skills", "evelane", "SKILL.md"))).toBe(true);
      const boards = await (await fetch(`http://127.0.0.1:${s.port}/api/boards?name=Init%20test`)).json();
      expect(boards).toHaveLength(1);
    } finally {
      await stop(s.proc);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--version prints the version", () => {
    const out = Bun.spawnSync(["bun", MAIN, "--version"]).stdout.toString().trim();
    expect(out).toBe("evelane dev");
  });

  test.if(posix)("warns loudly when HOST is not the loopback address, and only then", async () => {
    const stderrOf = async (extraEnv: Record<string, string>) => {
      const dir = tempDir();
      const { proc } = await start(dir, extraEnv);
      expect(await stop(proc)).toBe(0);
      const err = await new Response(proc.stderr).text();
      const log = readFileSync(join(dir, "evelane.log"), "utf8");
      rmSync(dir, { recursive: true, force: true });
      return { err, log };
    };
    const lan = await stderrOf({ HOST: "0.0.0.0" });
    expect(lan.err).toContain("WARNING: listening on 0.0.0.0");
    expect(lan.err).toContain("no login");
    expect(lan.err).toContain("logged as an agent");
    expect(lan.log).toContain("listening on 0.0.0.0, not only on this machine");
    const locals: Record<string, string>[] = [{}, { HOST: "127.0.0.1" }, { HOST: "localhost" }];
    for (const host of locals) {
      const local = await stderrOf(host);
      expect(local.err).not.toContain("WARNING");
      expect(local.log).not.toContain("not only on this machine");
    }
  }, 30_000); // four servers started and stopped in turn: slow on a CI runner

  test.if(posix)("stops gracefully: the WAL is merged, the pid file goes, the log says so", async () => {
    const dir = tempDir();
    const { proc, port } = await start(dir);
    const headers = { "Content-Type": "application/json" };
    const r = await fetch(`http://127.0.0.1:${port}/api/boards`, { method: "POST", headers, body: '{"name":"B"}' });
    expect(r.status).toBe(201);
    // An open change feed must not hold the stop up.
    const feed = await fetch(`http://127.0.0.1:${port}/api/changes`);
    expect(existsSync(join(dir, "evelane.pid"))).toBe(true);
    const started = Date.now();
    expect(await stop(proc)).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
    await feed.body?.cancel().catch(() => {});
    expect(existsSync(join(dir, "evelane.pid"))).toBe(false);
    const wal = join(dir, "evelane.db-wal");
    expect(!existsSync(wal) || statSync(wal).size === 0).toBe(true);
    const log = readFileSync(join(dir, "evelane.log"), "utf8");
    expect(log).toContain("[info] stopping (SIGTERM)");
    expect(log).toContain("[info] stopped");
    const db = new Database(join(dir, "evelane.db"), { readonly: true });
    expect(db.query("SELECT name FROM boards WHERE name = ?").all("B")).toEqual([{ name: "B" }]); // the seed's board aside
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test.if(posix)("snapshots at start only when something changed, and always before a migration", async () => {
    const dir = tempDir();
    let s = await start(dir); // a new database: nothing to snapshot
    await stop(s.proc);
    expect(snapshots(dir)).toEqual([]);
    s = await start(dir); // the first database: something to keep
    await fetch(`http://127.0.0.1:${s.port}/api/boards`); // request stats only
    await stop(s.proc);
    expect(snapshots(dir).map((f) => f.split("_")[1])).toEqual(["start.db"]);
    s = await start(dir); // only request stats changed: no new one
    await stop(s.proc);
    expect(snapshots(dir)).toHaveLength(1);
    const db = new Database(join(dir, "evelane.db"));
    db.exec("PRAGMA user_version = 0"); // as before schema versions
    db.close();
    s = await start(dir);
    await stop(s.proc);
    expect(snapshots(dir).map((f) => f.split("_")[1])).toEqual(["start.db", "migrate.db"]);
    rmSync(dir, { recursive: true, force: true });
  });

  test.if(posix)("refuses a database from a newer Evelane, naming the snapshot to go back to", async () => {
    const dir = tempDir();
    const s = await start(dir);
    await stop(s.proc);
    const migrated = new Database(join(dir, "evelane.db"));
    migrated.exec("PRAGMA user_version = 0");
    migrated.close();
    await stop((await start(dir)).proc); // takes the migrate snapshot
    const [before] = snapshots(dir);
    const db = new Database(join(dir, "evelane.db"));
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    const port = nextPort++;
    const proc = Bun.spawnSync(["bun", MAIN], { env: env(dir, port) });
    expect(proc.exitCode).toBe(1);
    const err = proc.stderr.toString();
    expect(err).toContain("needs a newer Evelane");
    expect(err).toContain(`bun run server restore ${before.replace(/\.db$/, "")}`); // run from source
    expect(snapshots(dir)).toEqual([before]); // nothing taken, nothing migrated
    rmSync(dir, { recursive: true, force: true });
  });
});
