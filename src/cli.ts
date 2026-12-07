// The command line's own description: `evelane help`, `evelane <command>
// --help`, and the refusal of anything it doesn't know. main.ts asks
// `cliHelp` first; a null answer means "go on and run the command" (or the
// server, when there is no command). The README's "Command line" section and
// this table are kept in step by a test (src/cli.test.ts).
//
// Every command's help has the same shape: the usage line, one sentence on
// what it is for, then short labelled blocks (arguments, what it does, notes,
// environment, exit codes), each a list rather than a paragraph.

export interface Command {
  name: string;
  aliases?: string[];
  // One line in `evelane help`, and the sentence under the usage line.
  summary: string;
  usage: string;
  // Labelled lists: [term, description] pairs are aligned, plain strings are bullets.
  blocks?: { title: string; items: ([string, string] | string)[] }[];
  exit?: [string, string][];
}

const SERVER_ENV: [string, string] = ["PORT, HOST", "where the server is (default 127.0.0.1:4747)"];

export const COMMANDS: Command[] = [
  {
    name: "init",
    summary: "Set a project up to track its work on an Evelane board.",
    usage: "evelane init <dir> --board <name>",
    blocks: [
      {
        title: "arguments",
        items: [
          ["<dir>", "the project's folder"],
          ["--board <name>", "the board: reused when exactly one board has that name, else created"],
        ],
      },
      {
        title: "what it does (needs a running server)",
        items: [
          "creates or reuses the board, and adds the enhancement and bug tags",
          "writes the board workflow block into <dir>/AGENTS.md",
          "installs the evelane skill for Claude Code and opencode, when found in your home folder",
        ],
      },
      {
        title: "running it again",
        items: [
          "replaces only the block between the markers in AGENTS.md",
          "keeps a skill file you edited as .bak before replacing it",
          "leaves an AGENTS.md without the block alone, and prints the block to paste",
        ],
      },
      { title: "environment", items: [SERVER_ENV] },
    ],
    exit: [
      ["0", "done"],
      ["1", "refused or failed (what was already done is listed)"],
      ["2", "bad arguments"],
    ],
  },
  {
    name: "api",
    summary: "Call the running server's HTTP API, for agents and scripts.",
    usage: "evelane api [options] <METHOD> <path> [json]",
    blocks: [
      {
        title: "arguments",
        items: [
          ["<METHOD>", "GET, POST, PUT, PATCH or DELETE"],
          ["<path>", "the route, starting with /api/ (e.g. /api/boards)"],
          ["[json]", "the request body"],
        ],
      },
      {
        title: "options",
        items: [
          ["--file <path>", "read the body from a file (safest outside sh)"],
          ["--stdin", "read the body from stdin"],
          ["--on-behalf", "mark the change as the user's own decision, carried out by you"],
        ],
      },
      {
        title: "output",
        items: [
          "the response's JSON on stdout",
          "the server's message on stderr when it refuses",
          "the next offset on stderr when card search has more rows",
        ],
      },
      {
        title: "environment",
        items: [
          ["EVELANE_SESSION", "your session id (X-Evelane-Session)"],
          ["EVELANE_AGENT", "your name, as tool/model (X-Evelane-Agent)"],
          SERVER_ENV,
        ],
      },
    ],
    exit: [
      ["0", "a 2xx answer"],
      ["1", "an error answer, or no server"],
      ["2", "bad arguments"],
    ],
  },
  {
    name: "autostart",
    summary: "Start Evelane when you log in.",
    usage: "evelane autostart [on | off | status]",
    blocks: [
      {
        title: "actions",
        items: [
          ["on", "add the login entry for this program; it starts at the next login, without a browser tab"],
          ["off", "remove it (a server already running keeps running)"],
          ["status", "say whether it is on (the default)"],
        ],
      },
      {
        title: "where",
        items: [
          ["Linux", "a systemd user unit; keeps PORT, HOST and EVELANE_DATA_DIR"],
          ["Windows", "a Startup-folder shortcut; set those as user variables"],
        ],
      },
      { title: "notes", items: ["only the compiled binary, not bun running the source"] },
    ],
    exit: [
      ["0", "done"],
      ["1", "failed"],
      ["2", "bad arguments"],
    ],
  },
  {
    name: "rollback",
    summary: "Go back to the program the last self-update replaced.",
    usage: "evelane rollback",
    blocks: [
      {
        title: "what it does",
        items: [
          "puts evelane.old back in place of this program",
          "the newer one becomes evelane.old, so running it again goes forward",
        ],
      },
      {
        title: "refused",
        items: [
          "while a server runs on the data folder: stop it first",
          "when the database is newer than the old program can open: it names the snapshot to put back first with evelane restore",
        ],
      },
      { title: "notes", items: ["only the compiled binary, not bun running the source"] },
    ],
    exit: [
      ["0", "done"],
      ["1", "refused or failed"],
    ],
  },
  {
    name: "restore",
    summary: "Replace the database with a snapshot (when the server won't start).",
    usage: "evelane restore <snapshot id | file>",
    blocks: [
      {
        title: "arguments",
        items: [
          ["<snapshot id>", "a snapshot from History (or from the data folder's snapshots/)"],
          ["<file>", "a database file"],
        ],
      },
      {
        title: "notes",
        items: [
          "the database it replaces is kept as a snapshot",
          "refused while a server runs on the data folder",
          "to undo a mistake on one board, restore just that board from History instead",
        ],
      },
    ],
    exit: [
      ["0", "done"],
      ["1", "refused or failed"],
    ],
  },
  {
    name: "data-dir",
    summary: "Print the data folder: the database, its snapshots and the log.",
    usage: "evelane data-dir",
    blocks: [{ title: "environment", items: [["EVELANE_DATA_DIR", "another folder than the per-user default"]] }],
  },
  {
    name: "version",
    aliases: ["--version"],
    summary: 'Print "evelane <version>": dev for a build made from source.',
    usage: "evelane version   (or evelane --version)",
  },
  {
    name: "help",
    aliases: ["--help", "-h"],
    summary: "List the commands, or show one command's usage.",
    usage: "evelane help [command]   (or evelane <command> --help)",
  },
];

// The flags the server itself takes (no command).
export const SERVER_FLAGS = ["--no-open"];

export const ENV_VARS: [string, string][] = [
  ["PORT", "HTTP port (default 4747)"],
  ["HOST", "bind address (default 127.0.0.1): anything else has no login"],
  ["EVELANE_DATA_DIR", "folder for the database, snapshots and log"],
  ["EVELANE_NO_OPEN", "1: don't open a browser tab at start (like --no-open)"],
  ["EVELANE_SESSION", "evelane api: your session id"],
  ["EVELANE_AGENT", "evelane api: your name, as tool/model"],
];

const WIDTH = 80;

// Words wrapped to `width`, the first line after `first`, the rest after `rest`.
function wrap(text: string, first: string, rest: string, width = WIDTH): string[] {
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of text.split(" ")) {
    if (!empty && line.length + 1 + word.length > width) {
      lines.push(line);
      line = rest;
      empty = true;
    }
    line += (empty ? "" : " ") + word;
    empty = false;
  }
  lines.push(line);
  return lines;
}

// [term, description] rows, the descriptions aligned and wrapped under themselves.
function table(rows: [string, string][], indent = "  "): string[] {
  const w = Math.max(...rows.map(([t]) => t.length));
  return rows.flatMap(([t, d]) => wrap(d, `${indent}${t.padEnd(w)}  `, " ".repeat(indent.length + w + 2)));
}

function block(title: string, items: ([string, string] | string)[]): string[] {
  const out = [`${title}:`];
  const rows = items.filter((i): i is [string, string] => Array.isArray(i));
  if (rows.length) out.push(...table(rows));
  for (const i of items) if (typeof i === "string") out.push(...wrap(i, "  - ", "    "));
  return out;
}

export function commandHelp(c: Command): string {
  const parts = [[`usage: ${c.usage}`], wrap(c.summary, "", "")];
  for (const b of c.blocks ?? []) parts.push(block(b.title, b.items));
  if (c.exit) parts.push(["exit codes:", ...table(c.exit)]);
  return parts.map((p) => p.join("\n")).join("\n\n") + "\n";
}

export function generalHelp(): string {
  return [
    ["usage: evelane [--no-open]          run the server on http://localhost:4747", "       evelane <command> [arguments]"],
    ["commands:", ...table(COMMANDS.map((c) => [c.name, c.summary]))],
    ["Run evelane <command> --help for a command's usage."],
    ["environment:", ...table(ENV_VARS)],
  ]
    .map((p) => p.join("\n"))
    .join("\n\n")
    .concat("\n");
}

export interface HelpResult {
  code: number;
  out: string;
  err: string;
}

const find = (word: string) => COMMANDS.find((c) => c.name === word || c.aliases?.includes(word));
const isHelpFlag = (a: string) => a === "--help" || a === "-h";

// `args` is process.argv.slice(2). Null: nothing to say, run it.
export function cliHelp(args: string[]): HelpResult | null {
  const [first, ...rest] = args;
  // No command: the server, with only its own flags.
  if (first === undefined || SERVER_FLAGS.includes(first)) {
    const bad = args.find((a) => !SERVER_FLAGS.includes(a));
    return bad === undefined ? null : refuse(`unknown argument ${bad}`);
  }
  const cmd = find(first);
  if (!cmd) return refuse(`unknown command ${first}`);
  if (cmd.name === "help") {
    if (rest.length === 0) return { code: 0, out: generalHelp(), err: "" };
    const about = find(rest[0]);
    return about ? { code: 0, out: commandHelp(about), err: "" } : refuse(`unknown command ${rest[0]}`);
  }
  if (rest.some(isHelpFlag)) return { code: 0, out: commandHelp(cmd), err: "" };
  return null;
}

function refuse(msg: string): HelpResult {
  return { code: 2, out: "", err: `evelane: ${msg}\n\n${generalHelp()}` };
}
