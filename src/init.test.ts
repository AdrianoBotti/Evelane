// `evelane init` (src/init.ts) against a test app on an in-memory database,
// with a temporary project folder and home folder: never the real server or
// the real home.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createApp, createDb } from "./server";
import { runInit, type InitIo } from "./init";
import { findBlock } from "./kit/workflow";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function setup(opts: { tools?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "evelane-init-"));
  roots.push(root);
  const project = join(root, "proj");
  const home = join(root, "home");
  mkdirSync(project);
  mkdirSync(home);
  if (opts.tools !== false) {
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  }
  const app = createApp(createDb(":memory:"), { seed: false });
  const seen: { method: string; url: string; headers: Record<string, string> }[] = [];
  const io: InitIo = {
    env: { PORT: "4747" },
    home,
    cwd: root,
    fetch: async (url, init) => {
      seen.push({ method: init.method ?? "GET", url, headers: init.headers as Record<string, string> });
      return app.request(url, init);
    },
  };
  const api = async (path: string, init?: RequestInit) => (await app.request(`http://127.0.0.1:4747${path}`, init)).json();
  return { root, project, home, app, io, seen, api };
}

const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("evelane init", () => {
  test("a new project: creates the board and kind tags, writes AGENTS.md, installs the skill (no agents)", async () => {
    const s = setup();
    const r = await runInit(["proj", "--board", "My Project"], s.io);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const boards = (await s.api("/api/boards")) as { id: number; name: string }[];
    expect(boards.map((b) => b.name)).toEqual(["My Project"]);
    const data = (await s.api(`/api/boards/${boards[0]!.id}?cards=0`)) as { tags: { name: string }[] };
    expect(data.tags.map((t) => t.name).sort()).toEqual(["bug", "enhancement"]);
    // The changes are the person's, carried out by init.
    expect(s.seen.every((x) => x.headers["X-Evelane-On-Behalf"] === "user" && x.headers["X-Evelane-Agent"] === "evelane init")).toBe(true);

    const agents = readFileSync(join(s.project, "AGENTS.md"), "utf8");
    expect(agents.startsWith("# proj\n\n<!-- evelane:board-workflow ")).toBe(true);
    const block = findBlock(agents)!;
    expect(block.values).toEqual({ board: "My Project", backlog: "Backlog", todo: "To Do", doing: "In Progress", done: "Done" });
    expect(agents).toContain("This project's board is **My Project**: find it with `GET /api/boards?name=My%20Project`.");
    expect(agents).not.toContain("{{");

    for (const tool of [join(s.home, ".claude"), join(s.home, ".config", "opencode")]) {
      expect(readdirSync(join(tool, "skills", "evelane")).sort()).toEqual([".evelane-init.json", "SKILL.md", "reference.md"]);
      expect(readFileSync(join(tool, "skills", "evelane", "SKILL.md"), "utf8")).toStartWith("---\nname: evelane\n");
      // The agents in agents/ are the Evelane repo's own development tools.
      expect(existsSync(join(tool, "agents"))).toBe(false);
    }
  });

  test("a second run reuses the board and tags and renders the block again, keeping the rest of AGENTS.md", async () => {
    const s = setup();
    expect((await runInit(["proj", "--board", "P"], s.io)).code).toBe(0);
    const path = join(s.project, "AGENTS.md");
    // The project renamed a column in the marker and wrote its own rules around the block.
    const edited = readFileSync(path, "utf8").replace('"done":"Done"', '"done":"Shipped"').replace("## Board workflow", "## Board workflow (old text)");
    writeFileSync(path, edited + "\n## Project rules\n\nMine.\n");
    const r = await runInit(["proj", "--board=P"], s.io);
    expect(r.code).toBe(0);
    expect(r.out).toContain('board    reusing "P"');
    expect(r.out).toContain("tag      bug (already there)");
    expect(r.out).toContain("updated  ");
    // The board has no "Shipped" column: said, not refused.
    expect(r.err).toContain('"Shipped"');
    const after = readFileSync(path, "utf8");
    expect(findBlock(after)!.values.done).toBe("Shipped");
    expect(after).toContain("approved → **Shipped**");
    expect(after).not.toContain("(old text)");
    expect(after).toEndWith("\n## Project rules\n\nMine.\n");
    expect(((await s.api("/api/boards")) as unknown[]).length).toBe(1);
    const third = await runInit(["proj", "--board", "P"], s.io);
    expect(third.out).toContain(`ok       ${path}`);
  });

  test("an AGENTS.md without the block is left alone and the block printed", async () => {
    const s = setup();
    writeFileSync(join(s.project, "AGENTS.md"), "# Mine\n");
    const r = await runInit(["proj", "--board", "P"], s.io);
    expect(r.code).toBe(0);
    expect(readFileSync(join(s.project, "AGENTS.md"), "utf8")).toBe("# Mine\n");
    expect(r.err).toContain("exists without the board workflow block");
    expect(r.out).toContain("<!-- evelane:board-workflow ");
    expect(r.out).toContain("<!-- /evelane:board-workflow -->");
  });

  test("refuses an ambiguous board name, changing nothing", async () => {
    const s = setup();
    await s.app.request("http://127.0.0.1:4747/api/boards", json({ name: "Dup" }));
    await s.app.request("http://127.0.0.1:4747/api/boards", json({ name: "Dup" }));
    await s.app.request("http://127.0.0.1:4747/api/boards", json({ name: "case" }));
    for (const name of ["Dup", "Case"]) {
      const r = await runInit(["proj", "--board", name], s.io);
      expect(r.code).toBe(1);
      expect(r.err).toContain("ambiguous");
    }
    expect(((await s.api("/api/boards")) as unknown[]).length).toBe(3);
    expect(existsSync(join(s.project, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(s.home, ".claude", "skills"))).toBe(false);
  });

  test("without a server, a folder or a board name it stops before writing", async () => {
    const s = setup();
    const down = await runInit(["proj", "--board", "P"], { ...s.io, fetch: async () => Promise.reject(new Error("connection refused")) });
    expect(down.code).toBe(1);
    expect(down.err).toContain("cannot reach Evelane at http://127.0.0.1:4747");
    expect(existsSync(join(s.project, "AGENTS.md"))).toBe(false);
    expect((await runInit(["nowhere", "--board", "P"], s.io)).err).toContain("is not a folder");
    expect((await runInit(["proj"], s.io)).code).toBe(2);
    expect((await runInit(["proj", "--board", "  "], s.io)).code).toBe(2);
    expect((await runInit(["--board", "P"], s.io)).code).toBe(2);
    expect((await runInit(["proj", "--board", "P", "--force"], s.io)).err).toContain("unknown option --force");
    // A broken block is refused before the board is created.
    writeFileSync(join(s.project, "AGENTS.md"), "<!-- evelane:board-workflow {} -->\n");
    const broken = await runInit(["proj", "--board", "P"], s.io);
    expect(broken.code).toBe(1);
    expect(((await s.api("/api/boards")) as unknown[]).length).toBe(0);
  });

  test("leaves a linked skill folder alone, removes only generated copies of Evelane's own agents, skips missing tools", async () => {
    const s = setup();
    const checkoutSkill = join(s.root, "checkout-skill");
    mkdirSync(checkoutSkill);
    writeFileSync(join(checkoutSkill, "SKILL.md"), "the checkout's own");
    mkdirSync(join(s.home, ".claude", "skills"), { recursive: true });
    symlinkSync(checkoutSkill, join(s.home, ".claude", "skills", "evelane"), "dir");
    mkdirSync(join(s.home, ".claude", "agents"), { recursive: true });
    writeFileSync(join(s.home, ".claude", "agents", "reviewer.md"), "my own reviewer");
    writeFileSync(join(s.home, ".claude", "agents", "implementer.md"), "<!-- generated by Evelane scripts/install-agent-assets.ts from agents/implementer.md -->");
    rmSync(join(s.home, ".config"), { recursive: true });
    const r = await runInit(["proj", "--board", "P"], s.io);
    expect(r.code).toBe(0);
    expect(lstatSync(join(s.home, ".claude", "skills", "evelane")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(checkoutSkill, "SKILL.md"), "utf8")).toBe("the checkout's own");
    // An older install's generated copy goes; a file someone wrote stays.
    expect(readdirSync(join(s.home, ".claude", "agents"))).toEqual(["reviewer.md"]);
    expect(readFileSync(join(s.home, ".claude", "agents", "reviewer.md"), "utf8")).toBe("my own reviewer");
    expect(r.out).toContain("removed  ");
    expect(existsSync(join(s.home, ".config"))).toBe(false);

    const none = setup({ tools: false });
    const r2 = await runInit(["proj", "--board", "P"], none.io);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain("no agent tool found");
    expect(readdirSync(none.home)).toEqual([]);
  });

  test("a CRLF AGENTS.md keeps its line endings, and a rerun finds nothing to change", async () => {
    const s = setup();
    expect((await runInit(["proj", "--board", "P"], s.io)).code).toBe(0);
    const path = join(s.project, "AGENTS.md");
    const crlf = readFileSync(path, "utf8").replace(/\n/g, "\r\n") + "## Mine\r\n";
    writeFileSync(path, crlf);
    const again = await runInit(["proj", "--board", "P"], s.io);
    expect(again.code).toBe(0);
    expect(again.out).toContain(`ok       ${path}`);
    expect(readFileSync(path, "utf8")).toBe(crlf);
    // A change to the block is written with CRLF too.
    writeFileSync(path, crlf.replace("**P**", "**old**"));
    const third = await runInit(["proj", "--board", "P"], s.io);
    expect(third.out).toContain("updated  ");
    const after = readFileSync(path, "utf8");
    expect(after).toBe(crlf);
    expect(after.replace(/\r\n/g, "")).not.toContain("\n");
  });

  test("replaces its own skill copy, backs up an edited one, and reports file system errors", async () => {
    const s = setup();
    expect((await runInit(["proj", "--board", "P"], s.io)).code).toBe(0);
    const skill = join(s.home, ".claude", "skills", "evelane");
    // An older copy init wrote (the record says so): replaced, no backup.
    writeFileSync(join(skill, "reference.md"), "older reference");
    const record = JSON.parse(readFileSync(join(skill, ".evelane-init.json"), "utf8"));
    record["reference.md"] = createHash("sha256").update("older reference").digest("hex");
    writeFileSync(join(skill, ".evelane-init.json"), JSON.stringify(record));
    // An edited file: kept as .bak.
    writeFileSync(join(skill, "SKILL.md"), "my edits");
    const r = await runInit(["proj", "--board", "P"], s.io);
    expect(r.code).toBe(0);
    expect(readFileSync(join(skill, "SKILL.md.bak"), "utf8")).toBe("my edits");
    expect(existsSync(join(skill, "reference.md.bak"))).toBe(false);
    expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toStartWith("---\nname: evelane\n");
    expect(readFileSync(join(skill, "reference.md"), "utf8")).not.toBe("older reference");

    // The skill folder's place is a file: an error message, not a stack trace.
    const other = setup();
    mkdirSync(join(other.home, ".claude", "skills"), { recursive: true });
    writeFileSync(join(other.home, ".claude", "skills", "evelane"), "not a folder");
    const broken = await runInit(["proj", "--board", "P"], other.io);
    expect(broken.code).toBe(1);
    expect(broken.err).toContain("evelane init: ");
    expect(broken.out).toContain("wrote    "); // what was done before it
  });
});
