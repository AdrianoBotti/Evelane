// Install the repo's agent assets into local agent tools, so every project on
// this machine can use them. The repo copies stay canonical.
//
// - skills/<name>/  → symlinked into each tool's user-level skill folder
// - agents/<name>.md → tool-neutral definition; a wrapper in each tool's own
//   format is generated (rerun after editing): into the user-level agent
//   folder for `scope: user` (the default), into this checkout's own
//   gitignored .claude/agents/ and .opencode/agents/ for `scope: project`
//   (tools for developing Evelane itself, like ui-reviewer). A generated copy
//   of a project-scoped agent left at user level by an older install is removed.
//
// `evelane init` installs the same skill from the copy embedded in the
// binary, without a checkout, and no agents.
//
//   bun run install-agent-assets      (alias: bun run install-skill)
//   bun run install-agent-assets --dry-run   # print what would change, write nothing
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AGENT_TOOLS, GENERATED_MARK, parseAgent } from "../src/kit/agents";

export function installAgentAssets(repo: string, home: string, DRY_RUN: boolean, log: (line: string) => void = console.log) {
  function backup(path: string) {
    if (DRY_RUN) {
      log(`would back up ${path}`);
      return;
    }
    let target = `${path}.bak`;
    for (let i = 1; existsSync(target); i++) target = `${path}.bak${i}`;
    renameSync(path, target);
    log(`backup   ${path} -> ${target}`);
  }

  function linkSkill(source: string, link: string) {
    let stat;
    try {
      stat = lstatSync(link);
    } catch {
      stat = null;
    }
    if (stat?.isSymbolicLink()) {
      if (resolve(link, "..", readlinkSync(link)) === source) {
        log(`ok       ${link}`);
        return;
      }
      if (!DRY_RUN) unlinkSync(link);
    } else if (stat) {
      backup(link);
    }
    if (DRY_RUN) {
      log(`would link ${link} -> ${source}`);
      return;
    }
    symlinkSync(source, link, "dir");
    log(`linked   ${link} -> ${source}`);
  }

  function writeAgent(path: string, content: string) {
    if (existsSync(path)) {
      const current = readFileSync(path, "utf8");
      if (current === content) {
        log(`ok       ${path}`);
        return;
      }
      if (!current.includes(GENERATED_MARK)) backup(path);
    }
    if (DRY_RUN) {
      log(`would write ${path}:\n${content}`);
      return;
    }
    writeFileSync(path, content);
    log(`wrote    ${path}`);
  }

  function removeGenerated(path: string) {
    if (!existsSync(path) || !readFileSync(path, "utf8").includes(GENERATED_MARK)) return;
    if (DRY_RUN) {
      log(`would remove ${path} (project-scoped now)`);
      return;
    }
    unlinkSync(path);
    log(`removed  ${path} (project-scoped now)`);
  }

  const skills = readdirSync(join(repo, "skills"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  const agentsDir = join(repo, "agents");
  const agents = existsSync(agentsDir)
    ? readdirSync(agentsDir)
        .filter((f) => f.endsWith(".md"))
        .map((f) => parseAgent(readFileSync(join(agentsDir, f), "utf8"), join(agentsDir, f)))
    : [];

  for (const tool of AGENT_TOOLS) {
    const skillsDir = tool.skillsDir(home);
    const userAgents = tool.agentsDir(home);
    const projectAgents = tool.projectAgentsDir(repo);
    if (!DRY_RUN) mkdirSync(skillsDir, { recursive: true });
    for (const s of skills) linkSkill(join(repo, "skills", s), join(skillsDir, s));
    for (const a of agents) {
      const dir = a.scope === "project" ? projectAgents : userAgents;
      if (!DRY_RUN) mkdirSync(dir, { recursive: true });
      writeAgent(join(dir, `${a.name}.md`), tool.render(a));
      if (a.scope === "project") removeGenerated(join(userAgents, `${a.name}.md`));
    }
  }
}

if (import.meta.main) installAgentAssets(resolve(import.meta.dir, ".."), homedir(), process.argv.includes("--dry-run"));
