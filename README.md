# Kanban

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

Production-style: `bun run build:client && bun run start`. Port via `PORT` env var.

## Data

Boards and cards live in `kanban.db`. Delete the file to reset. On first run a board named *Doremi* is seeded with the development phases.
