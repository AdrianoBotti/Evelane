// `evelane autostart` (src/autostart.ts), run against a temporary folder and
// fake commands: the real systemd and Startup folder are never touched.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { autostart, RESTART_EXIT_CODE, shortcutScript, systemdUnit, type AutostartIo } from "./autostart";

function fakeIo(platform: string, env: Record<string, string> = {}, failing: string | null = null) {
  const home = mkdtempSync(join(tmpdir(), "evelane-autostart-"));
  const commands: string[][] = [];
  const files = new Map<string, string>(); // for Windows paths, which this machine can't create
  const io: AutostartIo = {
    platform,
    env,
    home,
    execPath: platform === "win32" ? "C:\\Users\\Me\\Evelane\\evelane.exe" : "/opt/my apps/evelane",
    exists: (p) => (platform === "win32" ? files.has(p) : existsSync(p)),
    mkdir: (p) => (platform === "win32" ? undefined : void mkdirSync(p, { recursive: true })),
    writeFile: (p, c) => writeFileSync(p, c),
    removeFile: (p) => (platform === "win32" ? void files.delete(p) : unlinkSync(p)),
    run: (cmd) => {
      commands.push(cmd);
      if (platform === "win32" && cmd[0] === "powershell") {
        const lnk = /CreateShortcut\('([^']+)'\)/.exec(cmd.at(-1)!)![1];
        files.set(lnk, "shortcut");
      }
      return failing && cmd.join(" ").includes(failing) ? { code: 1, out: "Failed to connect to bus" } : { code: 0, out: "" };
    },
  };
  const cleanup = () => rmSync(home, { recursive: true, force: true });
  return { io, home, commands, files, cleanup };
}

describe("autostart on Linux (systemd user unit)", () => {
  test("on writes the unit and enables it; status sees it; off disables and removes it", () => {
    const { io, home, commands, cleanup } = fakeIo("linux", { PORT: "4800" });
    const unit = posix.join(home, ".config", "systemd", "user", "evelane.service");
    expect(autostart(["status"], io).out).toBe("autostart is off\n");
    const on = autostart(["on"], io);
    expect(on.code).toBe(0);
    expect(on.out).toContain(unit);
    const text = readFileSync(unit, "utf8");
    expect(text).toContain('ExecStart="/opt/my apps/evelane" --no-open');
    expect(text).toContain('Environment="EVELANE_NO_OPEN=1"');
    expect(text).toContain('Environment="EVELANE_SYSTEMD=1"');
    expect(text).toContain('Environment="PORT=4800"');
    expect(text).not.toContain("HOST=");
    expect(text).toContain(`RestartForceExitStatus=${RESTART_EXIT_CODE}`);
    expect(text).toContain("WantedBy=default.target");
    expect(commands).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "evelane.service"],
    ]);
    expect(autostart([], io).out).toBe(`autostart is on: ${unit}\n`);
    commands.length = 0;
    const off = autostart(["off"], io);
    expect(off.code).toBe(0);
    expect(existsSync(unit)).toBe(false);
    expect(commands[0]).toEqual(["systemctl", "--user", "disable", "evelane.service"]);
    expect(autostart(["off"], io).out).toBe("autostart is already off\n");
    cleanup();
  });

  // A Windows temp folder is no absolute XDG_CONFIG_HOME, so only where it would be one.
  test.skipIf(process.platform === "win32")("honors XDG_CONFIG_HOME, and says so when systemctl fails", () => {
    const { io, home, cleanup } = fakeIo("linux", {}, "enable");
    io.env.XDG_CONFIG_HOME = join(home, "cfg");
    const r = autostart(["on"], io);
    expect(r.code).toBe(1);
    expect(r.err).toContain("systemctl --user enable evelane.service failed: Failed to connect to bus");
    expect(existsSync(join(home, "cfg", "systemd", "user", "evelane.service"))).toBe(true);
    cleanup();
  });

  test("quotes paths with quotes, backslashes and percent signs", () => {
    expect(systemdUnit('/a "b"\\c%d', {})).toContain('ExecStart="/a \\"b\\"\\\\c%%d" --no-open');
  });

  test("doubles $ in ExecStart, where it starts a variable, and not in Environment=", () => {
    const unit = systemdUnit("/home/me/$HOME/evelane", { EVELANE_DATA_DIR: "/data/$x" });
    expect(unit).toContain('ExecStart="/home/me/$$HOME/evelane" --no-open');
    expect(unit).toContain('Environment="EVELANE_DATA_DIR=/data/$x"');
  });

  test("refuses an unknown action, and other systems", () => {
    const { io, cleanup } = fakeIo("linux");
    expect(autostart(["maybe"], io).code).toBe(2);
    io.platform = "darwin";
    expect(autostart(["on"], io).err).toContain("not available on darwin");
    cleanup();
  });
});

describe("autostart on Windows (Startup folder)", () => {
  test("on creates the shortcut with PowerShell; off removes it", () => {
    const { io, commands, files, cleanup } = fakeIo("win32", { APPDATA: "C:\\Users\\Me\\AppData\\Roaming", PORT: "4800" });
    const lnk = win32.join("C:\\Users\\Me\\AppData\\Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "Evelane.lnk");
    const on = autostart(["on"], io);
    expect(on.code).toBe(0);
    expect(on.out).toContain(lnk);
    expect(on.out).toContain("PORT is not kept by the shortcut");
    expect(commands[0].slice(0, 4)).toEqual(["powershell", "-NoProfile", "-NonInteractive", "-Command"]);
    expect(commands[0][4]).toBe(shortcutScript(lnk, io.execPath));
    expect(commands[0][4]).toContain("$s.Arguments = '--no-open'");
    expect(files.has(lnk)).toBe(true);
    expect(autostart(["off"], io).out).toContain(`removed ${lnk}`);
    expect(files.has(lnk)).toBe(false);
    cleanup();
  });

  test("quotes PowerShell strings", () => {
    expect(shortcutScript("C:\\it's\\x.lnk", "C:\\a\\e.exe")).toContain("CreateShortcut('C:\\it''s\\x.lnk')");
  });
});
