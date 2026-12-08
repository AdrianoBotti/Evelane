// The starter kit: the AGENTS.md block against its template (drift), the
// embedded copies against the repo's files, the block markers, and the
// install script's agent scopes (on a temporary checkout and home).
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installAgentAssets } from "../../scripts/install-agent-assets";
import { GENERATED_MARK, parseAgent } from "./agents";
import { AGENT_SOURCES, SKILL_FILES, WORKFLOW_TEMPLATE } from "./embedded";
import { findBlock, renderBlock, renderTemplate, replaceBlock, toLf, WorkflowError } from "./workflow";

const repo = join(import.meta.dir, "..", "..");
const read = (...parts: string[]) => readFileSync(join(repo, ...parts), "utf8");
const values = { board: "My Board", backlog: "Ideas", todo: "Next", doing: "Now", done: "Shipped" };

describe("board workflow block", () => {
  test("AGENTS.md holds templates/board-workflow.md as rendered with its values", () => {
    // Compared as LF: a Windows checkout may have CRLF files.
    const found = findBlock(toLf(read("AGENTS.md")));
    expect(found).not.toBeNull();
    expect(found!.values).toEqual({ board: "Evelane", backlog: "Backlog", todo: "To Do", doing: "In Progress", done: "Done" });
    const expected = renderBlock(read("templates", "board-workflow.md"), found!.values);
    // On a mismatch: edit the template, then run `bun scripts/sync-workflow.ts`.
    expect(found!.text).toBe(expected);
  });

  test("renders placeholders, refuses unknown ones, and round-trips the values", () => {
    expect(renderTemplate("**{{board}}** ?name={{board_query}} {{done}}", values)).toBe("**My Board** ?name=My%20Board Shipped");
    expect(() => renderTemplate("{{nope}}", values)).toThrow(WorkflowError);
    const tricky = { ...values, board: 'a --> "b"' };
    const file = `# P\n\nbefore\n\n${renderBlock("## W {{board}}\n", tricky)}\nafter\n`;
    const found = findBlock(file)!;
    expect(found.values).toEqual(tricky);
    expect(file.slice(0, found.start)).toBe("# P\n\nbefore\n\n");
    expect(file.slice(found.end)).toBe("\nafter\n");
    const replaced = replaceBlock(file, found, renderBlock("## W2\n", values));
    expect(replaced).toContain("## W2\n<!-- /evelane:board-workflow -->\n\nafter\n");
    expect(replaced.startsWith("# P\n\nbefore\n\n<!-- evelane:board-workflow ")).toBe(true);
  });

  test("a CRLF template renders as LF", () => {
    expect(renderBlock("## W\r\n\r\n{{board}}\r\n", values)).toBe(renderBlock("## W\n\n{{board}}\n", values));
  });

  test("a broken block is an error, not a guess", () => {
    const block = renderBlock("x\n", values);
    expect(findBlock("no block here")).toBeNull();
    expect(() => findBlock(block.replace("<!-- /evelane:board-workflow -->", ""))).toThrow(/no end marker/);
    expect(() => findBlock(block + block)).toThrow(/two/);
    expect(() => findBlock(block.replace('"done":"Shipped"', '"done":""'))).toThrow(/done/);
    expect(() => findBlock(block.replace("{", "{{"))).toThrow(/JSON/);
    expect(() => findBlock("<!-- /evelane:board-workflow -->")).toThrow(/begin marker/);
  });
});

describe("embedded kit", () => {
  test("embeds every file of skills/evelane/ and agents/, as they are", () => {
    const skillDir = join(repo, "skills", "evelane");
    expect(Object.keys(SKILL_FILES).sort()).toEqual(readdirSync(skillDir).sort());
    for (const [f, text] of Object.entries(SKILL_FILES)) expect(text).toBe(read("skills", "evelane", f));
    expect(Object.keys(AGENT_SOURCES).sort()).toEqual(readdirSync(join(repo, "agents")).filter((f) => f.endsWith(".md")).sort());
    for (const [f, text] of Object.entries(AGENT_SOURCES)) expect(text).toBe(read("agents", f));
    expect(WORKFLOW_TEMPLATE).toBe(read("templates", "board-workflow.md"));
  });

  test("agent scope: user by default; the repo's agents are project-scoped", () => {
    const scopes = Object.fromEntries(Object.entries(AGENT_SOURCES).map(([f, t]) => [f, parseAgent(t, f).scope]));
    // All three are this repo's own development tools (the user's decision).
    expect(scopes).toEqual({ "implementer.md": "project", "reviewer.md": "project", "ui-reviewer.md": "project" });
    expect(parseAgent("---\nname: x\ndescription: y\n---\nbody", "x.md").scope).toBe("user");
    expect(() => parseAgent("---\nname: x\ndescription: y\nscope: team\n---\nbody", "x.md")).toThrow(/scope/);
  });
});

describe("install-agent-assets", () => {
  test("user-scoped agents go to the home folder, project-scoped ones to the checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "evelane-install-"));
    try {
      const checkout = join(root, "repo");
      const home = join(root, "home");
      mkdirSync(home);
      cpSync(join(repo, "skills"), join(checkout, "skills"), { recursive: true });
      cpSync(join(repo, "agents"), join(checkout, "agents"), { recursive: true });
      writeFileSync(join(checkout, "agents", "helper.md"), "---\nname: helper\ndescription: a user-level one\n---\nHelp.\n");
      // An older install left ui-reviewer at user level.
      mkdirSync(join(home, ".claude", "agents"), { recursive: true });
      writeFileSync(join(home, ".claude", "agents", "ui-reviewer.md"), `<!-- ${GENERATED_MARK} scripts/install-agent-assets.ts -->`);
      const log: string[] = [];
      installAgentAssets(checkout, home, false, (l) => log.push(l));
      for (const [userDir, projectDir, skills] of [
        [join(home, ".claude", "agents"), join(checkout, ".claude", "agents"), join(home, ".claude", "skills")],
        [join(home, ".config", "opencode", "agents"), join(checkout, ".opencode", "agents"), join(home, ".config", "opencode", "skills")],
      ] as const) {
        expect(readdirSync(userDir).sort()).toEqual(["helper.md"]);
        expect(readdirSync(projectDir).sort()).toEqual(["implementer.md", "reviewer.md", "ui-reviewer.md"]);
        expect(lstatSync(join(skills, "evelane")).isSymbolicLink()).toBe(true);
      }
      expect(log.some((l) => l.startsWith("removed") && l.includes("ui-reviewer.md"))).toBe(true);
      // The repo's .gitignore keeps the project-scoped copies out of git.
      const ignore = read(".gitignore").split(/\r?\n/); // CRLF in a Windows checkout
      expect(ignore).toContain("/.claude/agents/");
      expect(ignore).toContain("/.opencode/agents/");
      expect(existsSync(join(checkout, ".claude", "agents", "ui-reviewer.md"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
