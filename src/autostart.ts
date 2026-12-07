// `evelane autostart on|off`: start Evelane when the user logs in, quietly
// (no browser tab), so the installed app (the web app manifest) always has a
// server to talk to.
//
// - Linux: a systemd user unit, ~/.config/systemd/user/evelane.service,
//   enabled for default.target.
// - Windows: a shortcut in the Startup folder of the Start menu.
//
// Everything that touches the system (files, commands) goes through
// AutostartIo, so the tests run it on a temporary folder with fake commands.
import { posix, win32 } from "node:path";

export const UNIT_NAME = "evelane.service";
export const SHORTCUT_NAME = "Evelane.lnk";
// The exit status that asks systemd to start Evelane again right away: the
// self-update (src/update.ts) exits with it once the new binary is in place.
export const RESTART_EXIT_CODE = 75;
// Settings carried into the unit when they are set where `autostart on` runs.
const CARRIED_ENV = ["PORT", "HOST", "EVELANE_DATA_DIR"] as const;

export interface AutostartIo {
  platform: string;
  env: Record<string, string | undefined>;
  home: string;
  execPath: string;
  exists(path: string): boolean;
  mkdir(path: string): void;
  writeFile(path: string, content: string): void;
  removeFile(path: string): void;
  // Runs a command; code 0 is success.
  run(cmd: string[]): { code: number; out: string };
}

export interface AutostartResult {
  code: number;
  out: string;
  err: string;
}

// systemd's quoting for one word: double quotes, with \ and " escaped, and %
// doubled (it starts a specifier). In ExecStart (exec: true) $ is doubled too,
// since it starts a variable there; Environment= takes it as it is.
function systemdWord(s: string, exec = false): string {
  const quoted = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${exec ? quoted.replace(/\$/g, "$$$$") : quoted}"`;
}

export function systemdUnit(execPath: string, env: Record<string, string | undefined>): string {
  // EVELANE_SYSTEMD tells a self-update to let systemd start the new binary.
  const environment = [`EVELANE_NO_OPEN=1`, `EVELANE_SYSTEMD=1`];
  for (const name of CARRIED_ENV) {
    const value = env[name]?.trim();
    if (value) environment.push(`${name}=${value}`);
  }
  return [
    "# Written by `evelane autostart on`; `evelane autostart off` removes it.",
    "[Unit]",
    "Description=Evelane Kanban board",
    "",
    "[Service]",
    `ExecStart=${systemdWord(execPath, true)} --no-open`,
    ...environment.map((e) => `Environment=${systemdWord(e)}`),
    "Restart=on-failure",
    // Exiting with this status after a self-update means "start me again".
    `RestartForceExitStatus=${RESTART_EXIT_CODE}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function unitPath(env: Record<string, string | undefined>, home: string): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const config = xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home, ".config");
  return posix.join(config, "systemd", "user", UNIT_NAME);
}

export function startupFolder(env: Record<string, string | undefined>, home: string): string {
  const appData = env.APPDATA?.trim() || win32.join(home, "AppData", "Roaming");
  return win32.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

// A PowerShell single-quoted string.
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function shortcutScript(lnk: string, execPath: string): string {
  return [
    "$s = (New-Object -ComObject WScript.Shell).CreateShortcut(" + psQuote(lnk) + ")",
    "$s.TargetPath = " + psQuote(execPath),
    "$s.Arguments = '--no-open'",
    "$s.WorkingDirectory = " + psQuote(win32.dirname(execPath)),
    "$s.Description = 'Evelane Kanban board'",
    "$s.Save()",
  ].join("; ");
}

const ok = (out: string): AutostartResult => ({ code: 0, out, err: "" });
const fail = (err: string, code = 1): AutostartResult => ({ code, out: "", err });

export function autostart(args: string[], io: AutostartIo): AutostartResult {
  const action = args[0] ?? "status";
  if (!["on", "off", "status"].includes(action)) return fail("usage: evelane autostart [on | off | status]\nRun evelane autostart --help for details.\n", 2);
  if (io.platform === "linux") return linux(action, io);
  if (io.platform === "win32") return windows(action, io);
  return fail(`autostart is not available on ${io.platform}: only Linux (systemd) and Windows\n`);
}

function linux(action: string, io: AutostartIo): AutostartResult {
  const unit = unitPath(io.env, io.home);
  const systemctl = (...a: string[]) => io.run(["systemctl", "--user", ...a]);
  if (action === "status") {
    return ok(io.exists(unit) ? `autostart is on: ${unit}\n` : "autostart is off\n");
  }
  if (action === "on") {
    io.mkdir(posix.dirname(unit));
    io.writeFile(unit, systemdUnit(io.execPath, io.env));
    for (const step of [["daemon-reload"], ["enable", UNIT_NAME]]) {
      const r = systemctl(...step);
      if (r.code !== 0) return fail(`wrote ${unit}, but systemctl --user ${step.join(" ")} failed: ${r.out.trim()}\n`);
    }
    return ok(
      `autostart is on: Evelane starts when you log in (${unit}).\n` +
        `To start it under systemd now, stop the running server first, then: systemctl --user start ${UNIT_NAME}\n`,
    );
  }
  if (!io.exists(unit)) return ok("autostart is already off\n");
  const r = systemctl("disable", UNIT_NAME);
  if (r.code !== 0) return fail(`systemctl --user disable ${UNIT_NAME} failed: ${r.out.trim()}\n`);
  io.removeFile(unit);
  systemctl("daemon-reload");
  return ok(`autostart is off: removed ${unit}. A server already running keeps running.\n`);
}

function windows(action: string, io: AutostartIo): AutostartResult {
  const lnk = win32.join(startupFolder(io.env, io.home), SHORTCUT_NAME);
  if (action === "status") {
    return ok(io.exists(lnk) ? `autostart is on: ${lnk}\n` : "autostart is off\n");
  }
  if (action === "on") {
    io.mkdir(win32.dirname(lnk));
    const r = io.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", shortcutScript(lnk, io.execPath)]);
    if (r.code !== 0) return fail(`could not create ${lnk}: ${r.out.trim()}\n`);
    const ignored = CARRIED_ENV.filter((name) => io.env[name]?.trim());
    const note = ignored.length
      ? `Note: ${ignored.join(", ")} ${ignored.length === 1 ? "is" : "are"} not kept by the shortcut; set ${ignored.length === 1 ? "it" : "them"} as user environment variables to apply at login.\n`
      : "";
    return ok(`autostart is on: Evelane starts when you log in (${lnk}).\n${note}`);
  }
  if (!io.exists(lnk)) return ok("autostart is already off\n");
  io.removeFile(lnk);
  return ok(`autostart is off: removed ${lnk}. A server already running keeps running.\n`);
}
