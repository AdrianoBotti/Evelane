// Renders the board workflow block in this repo's AGENTS.md again from
// templates/board-workflow.md, with the values in its begin marker. Run it
// after editing the template; the drift test in src/kit/kit.test.ts fails
// until then.
//
//   bun scripts/sync-workflow.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findBlock, renderBlock, replaceBlock, toLf } from "../src/kit/workflow";

const repo = join(import.meta.dir, "..");
const agentsPath = join(repo, "AGENTS.md");
const template = readFileSync(join(repo, "templates", "board-workflow.md"), "utf8");
const raw = readFileSync(agentsPath, "utf8");
const crlf = raw.includes("\r\n");
const file = toLf(raw);
const found = findBlock(file);
if (!found) {
  console.error("AGENTS.md has no board workflow block");
  process.exit(1);
}
const next = replaceBlock(file, found, renderBlock(template, found.values));
if (next === file) console.log("AGENTS.md: board workflow block up to date");
else {
  writeFileSync(agentsPath, crlf ? next.replace(/\n/g, "\r\n") : next);
  console.log("AGENTS.md: board workflow block rendered again");
}
