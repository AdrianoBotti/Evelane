# Evelane

A self-hosted Kanban board. One board per project, customizable columns, drag-and-drop cards, tags, and filters — all served from a single binary.

## Features

- Customizable columns per board: add, rename, recolor, and delete (new boards start with Backlog, To Do, In Progress, Done)
- Drag-and-drop cards between columns and reorder them within a column
- Cards with up to ten tags; filter by "with" / "without"
- Boards, cards, and tags: create, rename, and delete
- Split a card into subtasks
- Dark UI, runs entirely in the browser
- Data stays local — nothing leaves your machine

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
| `bun run check` | Typecheck and run the tests |
| `bun run install-agent-assets` | Install the agent skill and subagents into local agent tools |
| `bun run bundle` | Build a single Linux executable (`./evelane`) |
| `bun run bundle:win` | Cross-compile a single Windows executable (`./evelane.exe`) |

## Using Evelane from AI agents

Evelane ships an agent skill, [`skills/evelane/SKILL.md`](skills/evelane/SKILL.md), that documents the HTTP API and a suggested workflow. It's a plain `SKILL.md` folder, so it works with any agent tool that reads skills.

1. Run `bun run install-agent-assets` to install it for local agent tools (opencode and Claude Code, at user level). It symlinks `skills/` into their skill folders and generates each tool's version of the subagents in `agents/` (currently a read-only code `reviewer` and a read-only visual `ui-reviewer`). Use `--dry-run` to preview.
2. In each project that should use the board, name its board in the project's agent instructions (for example `AGENTS.md`): "Track work on the Evelane board named *MyProject*". Add which columns mean what and any workflow rules you want; the skill doesn't assume column names.

Agents find a board with `GET /api/boards?name=<name>` (case-insensitive exact match; returns an array).

Contributor guidelines for agents working on Evelane itself are in [`AGENTS.md`](AGENTS.md).

## Configuration

Environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4747` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address (set `0.0.0.0` to expose on the network) |
| `EVELANE_DATA_DIR` | see [Data](#data) | Folder for the database, its snapshots and the log |
| `EVELANE_BACKUP_DIR` | unset | A second folder (another disk, a NAS, a synced folder) that gets a copy of the latest snapshot of each day, kept for 30 days |
| `EVELANE_NO_OPEN` | unset | Set `1` to disable auto-opening the browser (packaged builds only) |

The server only answers requests addressed to `localhost`, `127.0.0.1`, `[::1]` or its `HOST`, and refuses writes sent from other websites' pages, so a page open in the same browser can't change or read your boards. With `HOST=0.0.0.0` the server answers to any name, so the name check (which stops DNS rebinding) is off, and there is no login: anyone who can reach the port can use every board.

## Distribution

Build a self-contained executable with the client embedded:

```sh
bun run bundle      # -> ./evelane        (Linux x64)
bun run bundle:win  # -> ./evelane.exe    (Windows x64)
```

The binary embeds the frontend, so it's a single file. On first run it creates its data folder (see [Data](#data)). Releases are built automatically by a GitHub Action when a `v*` tag is pushed, once the same checks as every push pass (typecheck, API and e2e tests on Linux, tests on Windows).

> **Note:** `--windows-icon` only works when compiling on Windows. The release workflow builds Windows on a `windows-latest` runner so the `.exe` gets its icon; a local cross-compile from Linux produces an icon-less `.exe`.

## Logging

Requests and errors are written to `evelane.log` (in the data folder) and to stdout — one line each: timestamp, level, method, path, status, duration. If something breaks, the log file is what to send back for debugging.

## Data

Boards, columns, cards, tags, and each board's tag filter live in `evelane.db`, in a per-user data folder, never next to the program:

| System | Data folder |
| --- | --- |
| Linux | `$XDG_DATA_HOME/evelane`, by default `~/.local/share/evelane` |
| Windows | `%LOCALAPPDATA%\Evelane` |
| macOS | `~/Library/Application Support/Evelane` |

`EVELANE_DATA_DIR` picks another folder; `evelane data-dir` prints the one in use, and History shows it under Snapshots. The folder holds `evelane.db`, `snapshots/` and `evelane.log`. Only one server runs on a folder at a time (a second one refuses to start), and `evelane restore` refuses while one is running. Uninstalling Evelane (deleting the program) leaves the data folder in place; delete it to remove your boards.

An older Evelane kept `evelane.db` next to the program. The first start of a newer one moves it into the data folder: it takes a snapshot, copies the database and its snapshots, checks the copy, and renames the old file to `evelane.db.moved` (delete it once you're happy).

UI layout preferences (open board, sidebar) stay in the browser. Databases from earlier versions are migrated on startup: existing boards get the four default columns. Delete the file to reset. On first run a board named *Example Board* is seeded with a few sample cards.

## License

Private repository. All rights reserved.
