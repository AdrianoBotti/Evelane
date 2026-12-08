# Evelane

A self-hosted Kanban board for working alongside AI agents. One board per project, your own columns, cards with tags and a log of every change, all in a single program that keeps its data on your machine.

Agents use the same board through an HTTP API and a ready-made skill. Every change records who made it: you, an agent on its own, or an agent acting on your instruction.

## Features

**Boards and cards**
- Columns you define per board: add, rename, recolor, reorder, resize, delete. New boards start with Backlog, To Do, In Progress and Done
- Drag cards between and within columns, or move them from the keyboard. Wide columns lay their cards out in a grid
- Cards with notes, a per-board number (#12), up to ten tags and a log of every change and note
- Minified cards (title only), per card or for a whole column
- Split a card into subtasks; archive cards instead of deleting them, and restore them later

**Finding things**
- Search, a filter by tag ("with" / "without") and by who created the card, saved per board
- Card search with filter expressions (`tag:bug OR tag:ux -column:Done`) over the API

**Safety net**
- Undo and redo (Ctrl+Z, Ctrl+Shift+Z), and a History of recent changes to revert one by one
- Snapshots of the whole database (at start, hourly, before deletes and updates): restore one board from any of them, and keep daily copies in a backup folder of your choice

**Look**
- Light and dark themes, following the system or your choice, and custom themes per board that you can export and import as files
- A phone layout; every action reachable by keyboard and touch

**For AI agents**
- An HTTP API, an `evelane api` command and an agent skill that works with any tool that reads skills
- `evelane init` sets a project up: its board, its tags and the board workflow in its `AGENTS.md`

**Runs on your machine**
- One program, no dependencies, data in your user folder
- Installs as an app in its own window, starts at login if you want, and updates itself when you ask
- Nothing leaves your machine. The only network request is the update check, and only when you press the button

## Install

Download the program for your system from the [latest release](https://github.com/AdrianoBotti/Evelane/releases/latest):

| System | File |
| --- | --- |
| Linux (x64) | `evelane` |
| Windows (x64) | `evelane.exe` |

Put the program in a folder you can write to and keep it there: the self-update replaces it in place, and autostart points at it. Your boards are kept apart from the program, in a per-user [data folder](#data), so moving, replacing or deleting the program never touches them.

There's no macOS build yet: on macOS, [build it from source](#development).

### Linux

```sh
mkdir -p ~/.local/bin && mv ~/Downloads/evelane ~/.local/bin/
chmod +x ~/.local/bin/evelane
evelane
```

Evelane starts its server and opens http://localhost:4747 in your browser. Leave it running while you use the board, and stop it with Ctrl+C. To have it start at login instead, see [Installing the app](#installing-the-app).

To check a download, get `SHA256SUMS` from the same release and run `sha256sum --check --ignore-missing SHA256SUMS`.

### Windows

1. **Download** `evelane.exe` from the [latest release](https://github.com/AdrianoBotti/Evelane/releases/latest). If the browser warns that the file isn't commonly downloaded, choose *Keep*.
2. **Give it a folder of its own.** Paste `%LOCALAPPDATA%\Programs` into the Explorer address bar, create an `Evelane` folder there and move `evelane.exe` into it. Avoid *Program Files*: Windows needs administrator rights there, so the self-update couldn't replace the program. Avoid *Downloads* too, so the program doesn't get moved or cleaned up later.
3. **Start it** by double-clicking `evelane.exe`. The program isn't code-signed, so the first time Windows shows "Windows protected your PC": choose *More info → Run anyway*. No window appears, because Evelane runs in the background, and your browser opens on http://localhost:4747.
4. **Install it as an app** (optional): in Edge, *⋯ → Apps → Install this site as an app*; in Chrome, the install icon at the right of the address bar. Evelane then opens from the Start menu in its own window.
5. **Start it at login** (optional): press Win+R, type `shell:startup` and press Enter to open the Startup folder. Then right-click `evelane.exe`, choose *Show more options → Create shortcut*, and move the shortcut into the Startup folder.

To stop Evelane, end `evelane.exe` in Task Manager. Your boards are in `%LOCALAPPDATA%\Evelane`. To update, use Settings → Check for updates (see [Updating](#updating)), or replace `evelane.exe` with the new one while Evelane is stopped.

### Installing the app

Evelane can run in its own window, with its own taskbar icon, instead of a browser tab, because it is an installable web app. In Brave, Chrome or Edge, open http://localhost:4747 and choose **Install Evelane**. That's the install icon at the right of the address bar, or from the menu:
- Chrome: *Cast, save and share → Install page as app*
- Edge: *Apps → Install this site as an app*
- Brave: *Install Evelane*

The app then opens from the Start menu, the application launcher or the desktop like any other program. Firefox doesn't install web apps, so keep using a tab there.

The window is still a page served by Evelane, so the server has to be running. To have it start when you log in, without opening a tab:

```sh
evelane autostart on      # Linux: a systemd user unit; Windows: a shortcut in the Startup folder
evelane autostart off     # remove it (a server already running keeps running)
evelane autostart         # say whether it is on
```

On Linux it writes `~/.config/systemd/user/evelane.service`, with the `PORT`, `HOST` and `EVELANE_DATA_DIR` that are set where you run it, and enables it. It starts at the next login, or now with `systemctl --user start evelane` once any other running Evelane is stopped. On Windows it puts `Evelane.lnk` in the Startup folder (`shell:startup`). If you change `PORT` or the other settings, set them as user environment variables. Run `evelane autostart on` from the copy of the program you keep, because the unit and the shortcut point at that file. A server started this way doesn't open a browser tab.

Use the same address every time, `http://localhost:4747`. An installed app belongs to one address, and `http://127.0.0.1:4747` counts as a different one. The program opens `localhost` when it starts.

## Using Evelane from AI agents

Evelane ships an agent skill, [`skills/evelane/SKILL.md`](skills/evelane/SKILL.md), that documents the HTTP API and a suggested workflow. It's a plain `SKILL.md` folder, so it works with any agent tool that reads skills.

To set a project up, with Evelane running:

```sh
evelane init path/to/project --board MyProject
```

This does four things:
- creates the board. If exactly one board already has that name, it reuses it. If several boards match the name (case ignored), it refuses.
- adds the `enhancement` and `bug` tags.
- writes the board workflow into the project's `AGENTS.md`, between two markers. The workflow says which column means what, how agents act on your decisions and how cards are tagged (see [`templates/board-workflow.md`](templates/board-workflow.md)).
- installs the skill for Claude Code and opencode at user level.

Run it again to refresh them. It replaces only the block between the markers, and keeps a skill file you edited as `.bak`. If `AGENTS.md` already exists without the block, `init` leaves it alone and prints the block for you to paste. Put the project's own rules outside the block.

Agents find a board with `GET /api/boards?name=<name>`, a case-insensitive exact match that returns an array. To call the API from any shell, with the headers that name the caller, agents use `evelane api` (see below).

## Command line

`evelane` with no command runs the server; everything else is a command. `evelane help` lists them, and `evelane <command> --help` (or `evelane help <command>`) prints one command's usage, arguments and exit codes. An unknown command or flag prints the list on stderr and exits with 2, without starting anything.

| Command | What it does |
| --- | --- |
| `evelane [--no-open]` | Run the server on http://localhost:4747 and open it in the browser (`--no-open`: don't). One server per data folder: a second one refuses to start |
| `evelane init <dir> --board <name>` | Set a project up to track its work on a board: creates or reuses the board, adds the kind tags, writes the board workflow into `<dir>/AGENTS.md`, installs the skill. Needs a running server. See [Using Evelane from AI agents](#using-evelane-from-ai-agents) |
| `evelane api [--on-behalf] [--file <path> \| --stdin] <METHOD> <path> [json]` | One call to the running server's API, with the headers that name the caller (`EVELANE_SESSION`, `EVELANE_AGENT`). Prints the JSON; exits 1 on an error answer, with the server's message on stderr. The [skill](skills/evelane/SKILL.md) documents the routes |
| `evelane autostart [on\|off\|status]` | Start Evelane at login: a systemd user unit on Linux, a Startup-folder shortcut on Windows. See [Installing the app](#installing-the-app) |
| `evelane rollback` | Go back to the program the last self-update replaced. Refused while a server runs. See [Updating](#updating) |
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
| `HOST` | `127.0.0.1` | Bind address. See the warning below before setting anything but a loopback address (`127.0.0.1`, `localhost`, `::1`) |
| `EVELANE_DATA_DIR` | see [Data](#data) | Folder for the database, its snapshots and the log |
| `EVELANE_NO_OPEN` | unset | Set `1` to disable auto-opening the browser (packaged builds only); the `--no-open` argument does the same |

> **Warning:** Evelane has no login. With `HOST` set to anything but a loopback address, anyone who can reach the port can read, change and delete every board. Over plain HTTP from another machine, browsers don't send the header that marks the web UI, so changes made there are logged as an agent's, not yours. The server prints a warning at start when `HOST` is set this way.

On the default address, the server only answers requests addressed to `localhost`, `127.0.0.1`, `[::1]` or its `HOST`, and refuses writes sent from other websites' pages. So a page open in the same browser can't read or change your boards. With `HOST=0.0.0.0` the server answers to any name, which turns off that name check (the check that stops DNS rebinding). The server also sends a Content-Security-Policy (only its own scripts run, no framing by other sites), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.

## Data

Boards, columns, cards, tags and settings live in `evelane.db`, in a per-user data folder, never next to the program:

| System | Data folder |
| --- | --- |
| Linux | `$XDG_DATA_HOME/evelane`, by default `~/.local/share/evelane` |
| Windows | `%LOCALAPPDATA%\Evelane` |
| macOS | `~/Library/Application Support/Evelane` |

`EVELANE_DATA_DIR` picks another folder. `evelane data-dir` prints the folder in use, and History shows it under Snapshots. The folder holds `evelane.db`, `snapshots/` and `evelane.log`. Only one server runs on a folder at a time: a second one refuses to start, and `evelane restore` refuses while one is running. Uninstalling Evelane (deleting the program) leaves the data folder in place; delete the folder to remove your boards.

**Backups.** To keep a copy away from the data folder, set a backup folder in the web UI's Settings. It can be another disk, a NAS or a synced folder. It gets a copy of the latest snapshot of each day, kept for 30 days. The setting is saved in the database, so restoring the whole database to an older snapshot also brings back the backup folder that snapshot had.

**Logging.** Requests and errors are written to `evelane.log` and to stdout, one line each: timestamp, level, method, path, status, duration. At 5 MB the log moves to `evelane.log.1`, and the previous one to `evelane.log.2`, so the logs never take more than about 15 MB. If something breaks, the log file is what to send with a bug report.

Layout preferences (open board, sidebar, theme) stay in the browser. On first run, a board named *Example Board* is created with a few sample cards. Request stats (what agents asked the API) are kept for 90 days.

Older versions of Evelane kept `evelane.db` next to the program. The first start of a newer version moves it into the data folder. It takes a snapshot, copies the database and its snapshots, checks the copy, and renames the old file to `evelane.db.moved`. Delete that file once you're happy with the move.

## Updating

### From Settings

In the web UI's Settings, **Check for updates** asks GitHub for the latest release. Nothing is checked until you press it. **Install and restart** then:

1. downloads the new program for your system with its `.sha256` and `.sig` files, and checks both. The signature is made with the project's Ed25519 key. It covers the release's tag, the file's name and its SHA-256, and must match the public key built into the program you are running. So an unsigned download, an older release served as the newest, or another system's build is refused. It then runs the download once with `--version`, and installs it only if it answers with the expected version.
2. takes a snapshot of the database (`…_update.db` in `snapshots/`).
3. renames the running program to `evelane.old` (`evelane.old.exe` on Windows) and puts the new one in its place.
4. stops the server cleanly and starts the new one, without opening a browser tab. The page reloads when the new server answers.

If the new version doesn't come back, the page says so after a while. Under `evelane autostart on` on Linux, systemd starts the new version. Builds made from source (version `dev`) never update themselves: Settings says so and the API refuses.

**Going back.** Stop the server and run `evelane rollback`. It puts the previous program back, and the newer one becomes `evelane.old`, so running it again goes forward. If the new version upgraded the database, the old program can't open it. In that case rollback refuses and names the snapshot taken before the update (or, if that snapshot has aged out, the newest one the old version can open). Restore it first with `evelane restore <snapshot id>`, then roll back. Changes made since the update are lost.

If the new program won't run at all, `evelane rollback` can't run either, so go back by hand:
1. Stop any Evelane still running.
2. In the program's folder, rename `evelane.old` back to `evelane`. On Windows, delete or rename `evelane.exe`, then rename `evelane.old.exe` to `evelane.exe`.
3. Start it.

The database is as the update snapshot left it, unless the new version upgraded it. In that case, also restore that snapshot as described above.

### By hand

Stop the server. Ctrl+C, or `systemctl --user stop evelane` under autostart, lets it finish the requests in flight and close the database cleanly; on Windows, end `evelane.exe` in Task Manager. Replace the program with the new one and start it; your data stays in the data folder.

If the new version changes the database's layout, it takes a snapshot (`…_migrate.db` in `snapshots/`) and then upgrades the database at start. If that snapshot can't be taken (a full disk, or a snapshots folder it can't write to), the server refuses to start rather than upgrade without a way back. Free some space or fix the folder, then start it again.

An older version refuses to start on an upgraded database and names the snapshot from before the upgrade. To go back, restore that snapshot with `evelane restore <snapshot id>` (changes made since the upgrade are lost), or keep using the newer version.

## Development

Evelane is built with [Bun](https://bun.sh) (runtime and bundler), [Hono](https://hono.dev) and SQLite via `bun:sqlite`, with a vanilla TypeScript frontend. You need Bun 1.4 or later.

```sh
git clone https://github.com/AdrianoBotti/Evelane.git
cd Evelane
bun install
bun run dev
```

Then open http://localhost:4747. The dev server uses the same data folder as the program, so stop any running Evelane first.

Guidelines for agents (and people) working on Evelane itself are in [`AGENTS.md`](AGENTS.md).

| Command | Description |
| --- | --- |
| `bun run dev` | Build the client and run the server with hot reload |
| `bun run start` | Run the server in production style |
| `bun run build:client` | Build the frontend |
| `bun test` | Run the server/API tests |
| `bun run e2e` | Run the Playwright UI tests (headless Chromium; first time: `bunx playwright install chromium`) |
| `bun run check` | Build the client, typecheck, and run the tests |
| `bun run screenshots` | Capture every screen of the UI at HD, 2K and phone size, for design review |
| `bun run server start\|stop\|restart\|status` | Control a local server running the compiled `./evelane` (`restart` rebuilds it first) |
| `bun run server restore <snapshot>` | Stop the server, replace the whole database with a snapshot, start again |
| `bun run api <METHOD> <path> [json]` | `evelane api` from source |
| `bun run install-agent-assets` | Install the agent skill into local agent tools, and this repo's subagents into the checkout |
| `bun run bundle` | Build a single Linux executable (`./evelane`) |
| `bun run bundle:win` | Cross-compile a single Windows executable (`./evelane.exe`) |
| `bun run icons` | Render the app icons in `public/icons/` from `public/favicon.svg` (after changing the SVG) |

`bun run install-agent-assets` installs the skill as a symlink, so edits show up at once. It also generates each tool's version of the subagents in `agents/`. Those subagents (implementer, reviewer, ui-reviewer) are Evelane's own development tools, so they go into the checkout's gitignored `.claude/agents/` and `.opencode/agents/`, not into other projects. Use `--dry-run` to preview.

### Building and releasing

`bun run bundle` builds a single Linux executable (`./evelane`), and `bun run bundle:win` a Windows one (`./evelane.exe`); a local build reports its version as `dev`. How releases are tagged, built, signed and published is in [`docs/releasing.md`](docs/releasing.md).

## License

MIT, see [LICENSE](LICENSE).
