// The command line's help and refusals (src/cli.ts), and that every command
// main.ts handles is in the help and the README's "Command line" section.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cliHelp, commandHelp, COMMANDS, generalHelp } from "./cli";

const root = join(import.meta.dir, "..");
const MAIN = join(import.meta.dir, "main.ts");

describe("command line help", () => {
  test("no command, or only the server's flags, runs the server", () => {
    expect(cliHelp([])).toBeNull();
    expect(cliHelp(["--no-open"])).toBeNull();
  });

  test("help, --help and -h list every command and the environment", () => {
    for (const word of ["help", "--help", "-h"]) {
      const r = cliHelp([word])!;
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      for (const c of COMMANDS) expect(r.out).toContain(`  ${c.name} `);
      for (const v of ["PORT", "HOST", "EVELANE_DATA_DIR", "EVELANE_NO_OPEN", "EVELANE_SESSION", "EVELANE_AGENT"])
        expect(r.out).toContain(v);
    }
  });

  test("<command> --help and help <command> print that command's usage", () => {
    for (const c of COMMANDS) {
      for (const args of [[c.name, "--help"], [c.name, "-h"], ["help", c.name]]) {
        const r = cliHelp(args)!;
        expect(r.code).toBe(0);
        expect(r.out).toBe(commandHelp(c));
        expect(r.out).toStartWith(`usage: ${c.usage}\n\n`);
      }
    }
    // Found after other arguments too.
    expect(cliHelp(["init", "some/dir", "--help"])!.out).toContain("usage: evelane init");
  });

  test("every help screen fits 80 columns, with blank lines between short blocks", () => {
    for (const text of [generalHelp(), ...COMMANDS.map(commandHelp)]) {
      for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
      // No block runs longer than a screenful without a break.
      for (const chunk of text.split("\n\n")) expect(chunk.split("\n").length).toBeLessThanOrEqual(12);
    }
  });

  test("an unknown command or flag is refused with the list, exit 2", () => {
    for (const args of [["bogus"], ["--bogus"], ["--no-open", "extra"], ["help", "bogus"], ["Init"]]) {
      const r = cliHelp(args)!;
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).toMatch(/^evelane: unknown (command|argument) /);
      expect(r.err).toContain(generalHelp());
    }
  });

  test("a known command without --help is left to run", () => {
    expect(cliHelp(["data-dir"])).toBeNull();
    expect(cliHelp(["--version"])).toBeNull();
    expect(cliHelp(["api", "GET", "/api/boards"])).toBeNull();
    expect(cliHelp(["init", "dir", "--board", "X"])).toBeNull();
  });

  test("every command main.ts handles is in the table, and every one is in the README", () => {
    const handled = [...readFileSync(MAIN, "utf8").matchAll(/process\.argv\[2\] === "([^"]+)"/g)].map((m) => m[1]);
    expect(handled.length).toBeGreaterThan(5);
    const known = COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
    for (const word of handled) expect(known).toContain(word);
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const section = readme.slice(readme.indexOf("## Command line"), readme.indexOf("## Configuration"));
    expect(section.length).toBeGreaterThan(100);
    for (const c of COMMANDS) expect(section).toContain(`\`evelane ${c.name}`);
  });

  test("the real entry point prints help without starting, and refuses a typo", () => {
    const help = Bun.spawnSync(["bun", MAIN, "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("commands:");
    const typo = Bun.spawnSync(["bun", MAIN, "bogus"], { env: { ...process.env, EVELANE_DATA_DIR: "/nonexistent/evelane-cli-test" } });
    expect(typo.exitCode).toBe(2);
    expect(typo.stderr.toString()).toContain("evelane: unknown command bogus");
  });
});
