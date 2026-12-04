// Symlink the repo's agent skills into the skill folders of local agent tools,
// so every project on this machine can use them. The repo copy stays canonical.
//
//   bun run install-skill            # default targets
//   bun run install-skill <dir> ...  # custom skill folders instead
import { existsSync, lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const SKILLS = ["evelane"];
const repoSkills = resolve(import.meta.dir, "..", "skills");

// Skill folders read by common agent tools. Add more by passing them as arguments.
const DEFAULT_TARGETS = [
  join(homedir(), ".config", "opencode", "skills"),
  join(homedir(), ".claude", "skills"),
];
const targets = process.argv.length > 2 ? process.argv.slice(2).map((p) => resolve(p)) : DEFAULT_TARGETS;

for (const dir of targets) {
  mkdirSync(dir, { recursive: true });
  for (const name of SKILLS) {
    const source = join(repoSkills, name);
    const link = join(dir, name);
    let stat;
    try {
      stat = lstatSync(link);
    } catch {
      stat = null;
    }
    if (stat?.isSymbolicLink()) {
      if (resolve(dir, readlinkSync(link)) === source) {
        console.log(`ok       ${link} (already linked)`);
        continue;
      }
      unlinkSync(link);
    } else if (stat) {
      let backup = `${link}.bak`;
      for (let i = 1; existsSync(backup); i++) backup = `${link}.bak${i}`;
      renameSync(link, backup);
      console.log(`backup   ${link} -> ${backup}`);
    }
    symlinkSync(source, link, "dir");
    console.log(`linked   ${link} -> ${source}`);
  }
}
