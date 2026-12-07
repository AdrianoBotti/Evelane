// `evelane init <dir> --board <name>`: sets a project up to track its work on
// Evelane, from the binary alone (no checkout, no Bun):
//
// 1. the board: created through the running server's API, or reused when one
//    board has exactly that name; refused when the name is ambiguous (several
//    boards match it, case ignored, as the skill's lookup does);
// 2. the kind tags `enhancement` and `bug` on it, unless it has them;
// 3. the board workflow block in <dir>/AGENTS.md (src/kit/workflow.ts): a new
//    file gets it; a file with the block gets it rendered again; a file without
//    one is left alone and the block is printed to paste in;
// 4. the `evelane` skill, from the copy embedded in the binary, into each
//    agent tool found in the home folder. No agents: those in agents/ are the
//    Evelane repo's own development tools (scope: project); a generated
//    user-level copy an older install left is removed.
//
// AGENTS.md keeps its own line endings (CRLF on a Windows checkout).
//
// Files and the server go through the real file system and the injected
// fetch; tests run it on temporary folders, a temporary home and a test app.
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { serverUrl } from "./api-cli";
import { DEFAULT_COLUMNS } from "./db/schema";
import { createHash } from "node:crypto";
import { AGENT_SOURCES, SKILL_FILES, SKILL_NAME, WORKFLOW_TEMPLATE } from "./kit/embedded";
import { AGENT_TOOLS, GENERATED_MARK, parseAgent } from "./kit/agents";
import { findBlock, renderBlock, replaceBlock, toLf, WorkflowError, type WorkflowValues } from "./kit/workflow";
import { PALETTE } from "./palette";

export const INIT_USAGE = `usage: evelane init <dir> --board <name>
  sets up the project in <dir> to track its work on the Evelane board <name>:
  creates the board (or reuses the one board with exactly that name) and its
  enhancement / bug tags on the running server, writes the board workflow
  block into <dir>/AGENTS.md, and installs the evelane skill for the agent
  tools found in your home folder (Claude Code, opencode)
  env: PORT / HOST of the server (default 127.0.0.1:4747)`;

export interface InitIo {
  env: Record<string, string | undefined>;
  home: string;
  cwd: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
}

export interface InitResult {
  code: number;
  out: string;
  err: string;
}

const KIND_TAGS = [
  { name: "enhancement", color: PALETTE.teal },
  { name: "bug", color: PALETTE.red },
];

class InitError extends Error {}

export async function runInit(args: string[], io: InitIo): Promise<InitResult> {
  let board: string | undefined;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-h" || a === "--help") return { code: 0, out: INIT_USAGE + "\n", err: "" };
    if (a === "--board") {
      board = args[++i];
      if (board === undefined) return usage("--board needs a name");
    } else if (a.startsWith("--board=")) board = a.slice("--board=".length);
    else if (a.startsWith("--")) return usage(`unknown option ${a}`);
    else pos.push(a);
  }
  if (pos.length !== 1) return usage(pos.length ? "give one folder" : "give the project's folder");
  board = board?.trim();
  if (!board) return usage("give the board's name with --board <name>");

  const out: string[] = [];
  const err: string[] = [];
  try {
    const dir = resolve(io.cwd, pos[0]!);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new InitError(`${dir} is not a folder`);
    const agentsPath = join(dir, "AGENTS.md");
    const raw = existsSync(agentsPath) ? readFileSync(agentsPath, "utf8") : null;
    const eol = raw?.includes("\r\n") ? "\r\n" : "\n";
    const agentsFile = raw === null ? null : toLf(raw);
    const withEol = (text: string) => (eol === "\n" ? text : text.replace(/\n/g, "\r\n"));
    // Before any change: a broken block stops here, not halfway.
    const found = agentsFile === null ? null : findBlock(agentsFile);

    const server = new Server(io);
    const { id, created } = await server.board(board);
    out.push(created ? `board    created "${board}" (id ${id})` : `board    reusing "${board}" (id ${id})`);
    const data = (await server.call("GET", `/api/boards/${id}?cards=0`)) as {
      columns: { title: string }[];
      tags: { name: string }[];
    };
    for (const tag of KIND_TAGS) {
      if (data.tags.some((t) => t.name.toLowerCase() === tag.name)) out.push(`tag      ${tag.name} (already there)`);
      else {
        await server.call("POST", `/api/boards/${id}/tags`, tag);
        out.push(`tag      ${tag.name} created`);
      }
    }

    // The column titles: a block's own (the project may have renamed them),
    // else a new board's starter columns.
    const [backlog, todo, doing, done] = DEFAULT_COLUMNS.map((c) => c.title);
    const values: WorkflowValues = found ? { ...found.values, board } : { board, backlog: backlog!, todo: todo!, doing: doing!, done: done! };
    const titles = new Set(data.columns.map((c) => c.title.toLowerCase()));
    const missing = [values.backlog, values.todo, values.doing, values.done].filter((t) => !titles.has(t.toLowerCase()));
    if (missing.length) {
      err.push(
        `evelane init: the workflow names columns the board doesn't have: ${missing.map((t) => `"${t}"`).join(", ")}. ` +
          "Rename the board's columns, or the titles in the block's begin marker of AGENTS.md and rerun.",
      );
    }
    const block = renderBlock(WORKFLOW_TEMPLATE, values);
    if (agentsFile === null) {
      writeFileSync(agentsPath, `# ${basename(dir)}\n\n${block}`);
      out.push(`wrote    ${agentsPath}`);
    } else if (found) {
      const next = replaceBlock(agentsFile, found, block);
      if (next === agentsFile) out.push(`ok       ${agentsPath}`);
      else {
        writeFileSync(agentsPath, withEol(next));
        out.push(`updated  ${agentsPath} (the board workflow block)`);
      }
    } else {
      err.push(`evelane init: ${agentsPath} exists without the board workflow block: add the block below where it fits (markers included).`);
      out.push("", block.trimEnd(), "");
    }

    installKit(io.home, out);
  } catch (e) {
    // A file system error (a path that is a file, no permission) is reported,
    // not thrown: what was done so far is in `out`.
    const fsError = e instanceof Error && typeof (e as NodeJS.ErrnoException).code === "string";
    if (e instanceof InitError || e instanceof WorkflowError || fsError) {
      return { code: 1, out: lines(out), err: lines([...err, `evelane init: ${e.message}`]) };
    }
    throw e;
  }
  return { code: 0, out: lines(out), err: lines(err) };
}

// The server's API, with the identification headers: the person ran init, so
// its changes are theirs (on behalf of the user).
class Server {
  private base: string;
  constructor(private io: InitIo) {
    this.base = serverUrl(io.env);
  }

  async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = {
      "X-Evelane-Agent": "evelane init",
      "X-Evelane-Session": "evelane-init",
      "X-Evelane-On-Behalf": "user",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.io.fetch(`${this.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      throw new InitError(
        `cannot reach Evelane at ${this.base} (${e instanceof Error ? e.message : String(e)}): start it (evelane --no-open, or open the app) and rerun`,
      );
    }
    const text = await res.text();
    if (!res.ok) throw new InitError(`${method} ${path}: HTTP ${res.status}: ${text.trim()}`);
    return JSON.parse(text);
  }

  // The one board named exactly `name`, or a new one. Agents find a board by
  // name with case ignored, so any other board matching it that way would make
  // their lookup ambiguous: refused, nothing created.
  async board(name: string): Promise<{ id: number; created: boolean }> {
    const matches = (await this.call("GET", `/api/boards?name=${encodeURIComponent(name)}`)) as { id: number; name: string }[];
    if (matches.length === 0) {
      const made = (await this.call("POST", "/api/boards", { name })) as { id: number };
      return { id: made.id, created: true };
    }
    if (matches.length === 1 && matches[0]!.name === name) return { id: matches[0]!.id, created: false };
    const listed = matches.map((b) => `"${b.name}" (id ${b.id})`).join(", ");
    throw new InitError(
      `the board name is ambiguous: ${listed} match "${name}" (case ignored). Rename or delete the extra boards in Evelane, or pick another name.`,
    );
  }
}

// Records what init wrote into a skill folder (file name → SHA-256), so a
// rerun can tell its own unchanged copy (replaced as it is) from a file
// someone edited (kept as .bak first).
const SKILL_RECORD = ".evelane-init.json";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// The skill, into each agent tool whose config folder exists. A skill folder
// that is a symlink (a checkout's own install, bun run install-agent-assets)
// is left alone. Generated user-level copies of the project-scoped agents,
// left there by older installs, are removed.
function installKit(home: string, out: string[]) {
  const projectAgents = Object.entries(AGENT_SOURCES)
    .map(([file, text]) => parseAgent(text, `agents/${file}`))
    .filter((a) => a.scope === "project");
  let found = 0;
  for (const tool of AGENT_TOOLS) {
    if (!existsSync(tool.configDir(home))) continue;
    found++;
    const skillDir = join(tool.skillsDir(home), SKILL_NAME);
    let link: string | null = null;
    try {
      if (lstatSync(skillDir).isSymbolicLink()) link = readlinkSync(skillDir);
    } catch {
      // not there yet
    }
    if (link !== null) out.push(`ok       ${skillDir} (a link to ${link}, left as is)`);
    else installSkill(skillDir, out);
    for (const a of projectAgents) {
      const path = join(tool.agentsDir(home), `${a.name}.md`);
      if (existsSync(path) && readFileSync(path, "utf8").includes(GENERATED_MARK)) {
        unlinkSync(path);
        out.push(`removed  ${path} (Evelane's own development agent, not for other projects)`);
      }
    }
  }
  if (found === 0) {
    out.push(
      `skipped  the skill: no agent tool found (${AGENT_TOOLS.map((t) => t.configDir(home)).join(", ")}); rerun init once one is installed`,
    );
  }
}

function installSkill(skillDir: string, out: string[]) {
  mkdirSync(skillDir, { recursive: true });
  const recordPath = join(skillDir, SKILL_RECORD);
  let record: Record<string, string> = {};
  try {
    record = JSON.parse(readFileSync(recordPath, "utf8"));
  } catch {
    // none yet, or unreadable: every differing file is backed up
  }
  const written: Record<string, string> = {};
  for (const [file, text] of Object.entries(SKILL_FILES)) {
    const path = join(skillDir, file);
    written[file] = sha256(text);
    if (existsSync(path)) {
      const current = readFileSync(path, "utf8");
      if (current === text) {
        out.push(`ok       ${path}`);
        continue;
      }
      if (record[file] !== sha256(current)) {
        let target = `${path}.bak`;
        for (let i = 1; existsSync(target); i++) target = `${path}.bak${i}`;
        renameSync(path, target);
        out.push(`backup   ${path} -> ${target} (it was edited)`);
      }
    }
    writeFileSync(path, text);
    out.push(`wrote    ${path}`);
  }
  writeFileSync(recordPath, JSON.stringify(written, null, 2) + "\n");
}

const lines = (list: string[]) => (list.length ? list.join("\n") + "\n" : "");

function usage(msg: string): InitResult {
  return { code: 2, out: "", err: `evelane init: ${msg}\n${INIT_USAGE}\n` };
}
