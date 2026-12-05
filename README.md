# Evelane

A self-hosted Kanban board. One board per project, customizable columns, drag-and-drop cards, tags, and filters — all served from a single binary.

## Features

- Customizable columns per board: add, rename, recolor, and delete (new boards start with Backlog, To Do, In Progress, Done)
- Drag-and-drop cards between columns and reorder them within a column
- Cards with up to four tags; filter by "with" / "without"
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
| `EVELANE_NO_OPEN` | unset | Set `1` to disable auto-opening the browser (packaged builds only) |

## Distribution

Build a self-contained executable with the client embedded:

```sh
bun run bundle      # -> ./evelane        (Linux x64)
bun run bundle:win  # -> ./evelane.exe    (Windows x64)
```

The binary embeds the frontend, so it's a single file. On first run it creates `evelane.db` and `evelane.log` next to itself. Releases are built automatically by a GitHub Action when a `v*` tag is pushed.

> **Note:** `--windows-icon` only works when compiling on Windows. The release workflow builds Windows on a `windows-latest` runner so the `.exe` gets its icon; a local cross-compile from Linux produces an icon-less `.exe`.

## Logging

Requests and errors are written to `evelane.log` (next to the database) and to stdout — one line each: timestamp, level, method, path, status, duration. If something breaks, the log file is what to send back for debugging.

## Data

Boards, columns, cards, tags, and each board's tag filter live in `evelane.db`. UI layout preferences (open board, sidebar) stay in the browser. Databases from earlier versions are migrated on startup: existing boards get the four default columns. Delete the file to reset. On first run a board named *Example Board* is seeded with a few sample cards.

## License

Private repository. All rights reserved.
