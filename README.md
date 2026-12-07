# Evelane

A self-hosted Kanban board. One board per project, customizable columns, drag-and-drop cards, tags, and filters — all served from a single binary.

## Features

- Customizable columns per board: add, rename, recolor, reorder, and delete (new boards start with Backlog, To Do, In Progress, Done)
- Drag-and-drop cards between columns and reorder them within a column
- Cards with notes, a per-board number (#12), up to ten tags, and a log of every change and note
- Search, and a tag filter ("with" / "without") saved per board
- Split a card into subtasks
- Archive cards instead of deleting them, and restore them later
- Undo and redo (Ctrl+Z, Ctrl+Shift+Z), and a History of recent changes to revert one by one
- Snapshots of the whole database (at start, hourly, before deletes): restore one board from any of them
- Light and dark themes, following the system or your choice; a phone layout
- An HTTP API and an agent skill, so AI agents can work on the board alongside you
- Data stays local — nothing leaves your machine (checking for updates asks GitHub, and only when you press the button)
- Installs as an app in its own window, starts at login if you want, and updates itself on request

## Tech stack

- [Bun](https://bun.sh) — runtime and bundler
- [Hono](https://hono.dev) — web framework
- SQLite via `bun:sqlite`
- Vanilla TypeScript frontend

## Requirements

- [Bun](https://bun.sh) 1.4 or later

## Getting started

```sh
git clone https://github.com/AdrianoBotti/Evelane.git
cd Evelane
bun install
bun run dev
```

Open http://localhost:4747.

## Scripts

| Command | Description |
| --- | --- |
| `bun run dev` | Build the client and run the server with hot reload |
| `bun run start` | Run the server in production style |
| `bun run build:client` | Build the frontend |
| `bun test` | Run the server/API tests |
| `bun run e2e` | Run the Playwright UI tests (headless Chromium) |
| `bun run check` | Build the client, typecheck, and run the tests |
| `bun run screenshots` | Capture every screen of the UI at HD, 2K and phone size, for design review |
| `bun run server start\|stop\|restart\|status` | Control a local server running the compiled `./evelane` (`restart` rebuilds it first) |
| `bun run server restore <snapshot>` | Stop the server, replace the whole database with a snapshot, start again |
| `bun run install-agent-assets` | Install the agent skill into local agent tools, and this repo's subagents into the checkout |
| `bun run bundle` | Build a single Linux executable (`./evelane`) |
| `bun run bundle:win` | Cross-compile a single Windows executable (`./evelane.exe`) |
| `bun run icons` | Render the app icons in `public/icons/` from `public/favicon.svg` (after changing the SVG) |

## Using Evelane from AI agents

Evelane ships an agent skill, [`skills/evelane/SKILL.md`](skills/evelane/SKILL.md), that documents the HTTP API and a suggested workflow. It's a plain `SKILL.md` folder, so it works with any agent tool that reads skills.

To set a project up, with Evelane running:

```sh
evelane init path/to/project --board MyProject
```

It creates the board (or reuses the one board with exactly that name; it refuses when other boards match the name, case ignored), adds the `enhancement` and `bug` tags, writes the board workflow (which column means what, how agents act on your decisions, how cards are tagged; [`templates/board-workflow.md`](templates/board-workflow.md)) into the project's `AGENTS.md` between two markers, and installs the skill for Claude Code and opencode at user level. Run it again to refresh them: it replaces only the block between the markers, and keeps a skill file you edited as `.bak`. If `AGENTS.md` already exists without the block, it is left alone and the block is printed for you to paste. Put the project's own rules outside the block.

From a checkout of this repo, `bun run install-agent-assets` installs the skill as a symlink instead (edits show up at once) and generates each tool's version of the subagents in `agents/`. Those are Evelane's own development tools (`scope: project`: implementer, reviewer, ui-reviewer), so they go into the checkout's gitignored `.claude/agents/` and `.opencode/agents/`, not into other projects. Use `--dry-run` to preview.

Agents find a board with `GET /api/boards?name=<name>` (case-insensitive exact match; returns an array).

Contributor guidelines for agents working on Evelane itself are in [`AGENTS.md`](AGENTS.md).

## Command line

`evelane` with no command runs the server; everything else is a command. `evelane help` lists them, and `evelane <command> --help` (or `evelane help <command>`) prints one command's usage, arguments and exit codes. An unknown command or flag prints the list on stderr and exits with 2, without starting anything.

| Command | What it does |
| --- | --- |
| `evelane [--no-open]` | Run the server on http://localhost:4747 and open it in the browser (`--no-open`: don't). One server per data folder: a second one refuses to start |
| `evelane init <dir> --board <name>` | Set a project up to track its work on a board: creates or reuses the board, adds the kind tags, writes the board workflow into `<dir>/AGENTS.md`, installs the skill. Needs a running server. See [Using Evelane from AI agents](#using-evelane-from-ai-agents) |
| `evelane api [--on-behalf] [--file <path> \| --stdin] <METHOD> <path> [json]` | One call to the running server's API, with the headers that name the caller (`EVELANE_SESSION`, `EVELANE_AGENT`). Prints the JSON; exits 1 on an error answer, with the server's message on stderr. The [skill](skills/evelane/SKILL.md) documents the routes |
| `evelane autostart [on\|off\|status]` | Start Evelane at login: a systemd user unit on Linux, a Startup-folder shortcut on Windows. See [Installing the app](#installing-the-app) |
| `evelane rollback` | Go back to the program the last self-update replaced. Refused while a server runs. See [From Settings](#from-settings) |
| `evelane restore <snapshot id \| file>` | Replace the whole database with a snapshot, for when the server won't start. Refused while a server runs. See [Data](#data) |
| `evelane data-dir` | Print the data folder |
| `evelane version` (or `--version`) | Print the version: `dev` for a build made from source |
| `evelane help [command]` (or `--help`, `-h`) | The list of commands and environment variables, or one command's usage |

Exit codes: 0 done, 1 refused or failed (the reason on stderr), 2 a bad command line.

## Configuration

Environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4747` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address. Anything but a loopback address (`127.0.0.1`, `localhost`, `::1`) exposes the board on the network **without a login**: anyone who can reach the port can read, change and delete every board. Over plain HTTP from another machine, browsers don't send the header that marks the web UI, so changes made there are logged as an agent's, not yours. The server prints a warning at start when it is set so |
| `EVELANE_DATA_DIR` | see [Data](#data) | Folder for the database, its snapshots and the log |
| `EVELANE_NO_OPEN` | unset | Set `1` to disable auto-opening the browser (packaged builds only); the `--no-open` argument does the same |

The server only answers requests addressed to `localhost`, `127.0.0.1`, `[::1]` or its `HOST`, and refuses writes sent from other websites' pages, so a page open in the same browser can't change or read your boards. With `HOST=0.0.0.0` the server answers to any name, so the name check (which stops DNS rebinding) is off, and there is no login: anyone who can reach the port can use every board. The server also sends a Content-Security-Policy (only its own scripts run, no framing by other sites), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.

## Distribution

Build a self-contained executable with the client embedded:

```sh
bun run bundle      # -> ./evelane        (Linux x64)
bun run bundle:win  # -> ./evelane.exe    (Windows x64)
```

The binary embeds the frontend, so it's a single file. On first run it creates its data folder (see [Data](#data)). Releases are built automatically by a GitHub Action when a `v*` tag is pushed, once the same checks as every push pass (typecheck, API and e2e tests on Linux, tests on Windows).

`evelane --version` prints the version, which is also served at `GET /api/version`, written to the log at start, and shown at the bottom of History. Released binaries take it from their git tag (`v0.3.0` → `0.3.0`); anything built locally says `dev`. The `version` in `package.json` is not used. Each release also publishes `SHA256SUMS`: check a download with `sha256sum --check --ignore-missing SHA256SUMS`.

> **Note:** `--windows-icon` only works when compiling on Windows. The release workflow builds Windows on a `windows-latest` runner so the `.exe` gets its icon; a local cross-compile from Linux produces an icon-less `.exe`.

### Signing releases (maintainers)

The self-update only installs binaries signed with the project's Ed25519 key. Set it up once:

1. Run `bun scripts/update-keygen.ts`. It prints a public key and a private key and writes nothing to disk.
2. On GitHub, *Settings → Secrets and variables → Actions*: add the private key (the whole PEM block) as the **secret** `EVELANE_SIGNING_KEY`, and the public key (one base64 line) as the **variable** `EVELANE_UPDATE_KEY`.
3. Keep a backup of the private key somewhere safe, such as a password manager, and never commit it. If it is lost, releases must be signed with a new key, and every installed copy needs one manual download of a build carrying the new public key.

The release workflow builds the public key into each binary and runs `scripts/sign-release.ts --tag <tag>`, which signs, for each binary, the text `evelane-update-v1`, the tag, the file name and its SHA-256 (one per line; not published, the updater rebuilds it) and publishes `evelane.sha256`, `evelane.sig`, `evelane.exe.sha256` and `evelane.exe.sig` next to the binaries. It checks each signature against the public key, so a release whose secret and variable don't belong together, or with either missing, fails instead of publishing updates nobody can install.

## Installing the app

Evelane can run in its own window, with its own icon in the taskbar, instead of a browser tab: it is an installable web app. In Brave, Chrome or Edge, open http://localhost:4747 and choose **Install Evelane** (the install icon at the right of the address bar, or the menu's *Cast, save and share → Install page as app* in Chrome, *Apps → Install this site as an app* in Edge, *Install Evelane* in Brave). The app opens from the Start menu, the application launcher or the desktop like any other program. Firefox doesn't install web apps; keep using a tab there.

The window is still a page served by Evelane, so the server has to be running. To have it start when you log in, without opening a tab:

```sh
evelane autostart on      # Linux: a systemd user unit; Windows: a shortcut in the Startup folder
evelane autostart off     # remove it (a server already running keeps running)
evelane autostart         # say whether it is on
```

On Linux it writes `~/.config/systemd/user/evelane.service` (with the `PORT`, `HOST` and `EVELANE_DATA_DIR` set where you run it) and enables it; it starts at the next login, or now with `systemctl --user start evelane` once any other running Evelane is stopped. On Windows it puts `Evelane.lnk` in the Startup folder (`shell:startup`); set `PORT` and the others as user environment variables if you change them. Run it from the program you keep: the unit and the shortcut point at that file. A server started this way doesn't open a browser tab (`--no-open`, like `EVELANE_NO_OPEN=1`).

Use the same address every time, `http://localhost:4747`: an installed app belongs to one address, and `http://127.0.0.1:4747` counts as a different one. The program opens `localhost` when it starts.

## Logging

Requests and errors are written to `evelane.log` (in the data folder) and to stdout — one line each: timestamp, level, method, path, status, duration. At 5 MB the log moves to `evelane.log.1` (and the previous one to `evelane.log.2`), so it never takes more than about 15 MB. If something breaks, the log file is what to send back for debugging.

## Data

Boards, columns, cards, tags, and each board's tag filter live in `evelane.db`, in a per-user data folder, never next to the program:

| System | Data folder |
| --- | --- |
| Linux | `$XDG_DATA_HOME/evelane`, by default `~/.local/share/evelane` |
| Windows | `%LOCALAPPDATA%\Evelane` |
| macOS | `~/Library/Application Support/Evelane` |

`EVELANE_DATA_DIR` picks another folder; `evelane data-dir` prints the one in use, and History shows it under Snapshots. The folder holds `evelane.db`, `snapshots/` and `evelane.log`. Only one server runs on a folder at a time (a second one refuses to start), and `evelane restore` refuses while one is running. Uninstalling Evelane (deleting the program) leaves the data folder in place; delete it to remove your boards.

For a copy away from the data folder, set a backup folder (another disk, a NAS, a synced folder) in the web UI's Settings, at the bottom of the sidebar: it gets a copy of the latest snapshot of each day, kept for 30 days. The setting is saved in the database, so restoring the whole database to an older snapshot also brings back the backup folder that snapshot had.

An older Evelane kept `evelane.db` next to the program. The first start of a newer one moves it into the data folder: it takes a snapshot, copies the database and its snapshots, checks the copy, and renames the old file to `evelane.db.moved` (delete it once you're happy).

UI layout preferences (open board, sidebar, theme) stay in the browser. Delete the database to reset. On first run a board named *Example Board* is seeded with a few sample cards. Request stats (what agents asked the API) are kept for 90 days.

## Upgrading

### From Settings

In the web UI's Settings, **Check for updates** asks GitHub for the latest release; nothing is checked until you press it. **Install and restart** then:

1. downloads the new program for your system with its `.sha256` and `.sig`, and checks both: the signature, made with the project's Ed25519 key, covers the release's tag, the file's name and its SHA-256, and must match the public key built into the program you are running, so an unsigned download, an older release served as the newest, or another system's build is refused. It then runs the download once with `--version` and installs it only if it answers with the expected version;
2. takes a snapshot of the database (`…_update.db` in `snapshots/`);
3. renames the running program to `evelane.old` (`evelane.old.exe` on Windows) and puts the new one in its place;
4. stops the server cleanly and starts the new one, without opening a browser tab; the page reloads when it answers.

If the new version doesn't come back, the page says so after a while. To go back by hand when the new program won't run at all (so `evelane rollback` can't run either): stop any Evelane still running, then in the program's folder rename `evelane.old` back to `evelane` (on Windows, delete or rename `evelane.exe`, then rename `evelane.old.exe` to `evelane.exe`) and start it. The database is as the update snapshot left it unless the new version upgraded it; then restore that snapshot too, as below.

To go back, stop the server and run `evelane rollback`: it puts the previous program back (the newer one becomes `evelane.old`, so running it again goes forward). If the new version upgraded the database, the old one can't open it: rollback refuses and names the snapshot taken before the update (or, if that one has aged out, the newest snapshot the old version can open). Restore it first with `evelane restore <snapshot id>` (changes made since the update are lost), then roll back.

Builds made from source (`bun run bundle`, version `dev`) never update themselves: Settings says so and the API refuses. Under `evelane autostart on` on Linux, systemd starts the new version.

### By hand

Replace the program with the new one and start it; your data stays in the data folder. If the new version changes the database's layout, it takes a snapshot (`…_migrate.db` in `snapshots/`) and then upgrades the database at start. If that snapshot can't be taken (a full disk, a snapshots folder it can't write to), the server refuses to start rather than upgrade without a way back: free some space or fix the folder, then start it again. Stop the server first (Ctrl-C, closing it, or `bun run server stop`): it finishes the requests in flight and closes the database cleanly.

Going back to an older version after such an upgrade: the older one refuses to start on the upgraded database and names the snapshot from before the upgrade. Restore it with `evelane restore <snapshot id>`, or `bun run server restore <snapshot id>` when running from source (changes made since the upgrade are lost), or keep using the newer version.

## License

Private repository. All rights reserved.
