# Evelane

Self-hosted local Kanban board. One board per project, four columns, drag-and-drop cards.

## Stack

- Bun runtime
- Hono web framework
- SQLite via `bun:sqlite` (data in `kanban.db` at the repo root)
- Vanilla TypeScript frontend

## Run

```sh
bun install
bun run dev        # builds the client, serves on http://localhost:4747 with reload
```

Production-style: `bun run build:client && bun run start`. Port via `PORT` env var, host via `HOST` (defaults to `127.0.0.1`).

## Distribute (single binary)

Build a self-contained executable with the client embedded:

```sh
bun run bundle     # -> ./kanban
```

The binary embeds the frontend, so it's one file. On first run it creates `kanban.db` and `kanban.log` next to itself. Cross-compile for another OS/arch with a target, e.g.:

```sh
bun build --compile src/main.ts --target=bun-linux-x64 --outfile kanban-linux-x64
```

The other person just runs `./kanban` and opens http://localhost:4747.

## Logging

Requests and errors are logged to `kanban.log` (next to the database) and to stdout, one line each: timestamp, level, method, path, status, duration. If something breaks, the log file is what to send back for debugging.

## Data

Boards and cards live in `kanban.db`. Delete the file to reset. On first run a board named *Example Board* is seeded with a few sample cards.
