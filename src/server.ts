import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { Database } from "bun:sqlite";
import { join } from "node:path";

const COLUMNS = [
  { id: "backlog", title: "Backlog" },
  { id: "todo", title: "To Do" },
  { id: "doing", title: "In Progress" },
  { id: "done", title: "Done" },
] as const;
type ColumnId = (typeof COLUMNS)[number]["id"];

const VALID_COLUMNS = new Set<string>(COLUMNS.map((c) => c.id));

interface BoardRow {
  id: number;
  name: string;
}
interface CardRow {
  id: number;
  board_id: number;
  column_id: ColumnId;
  position: number;
  title: string;
  notes: string;
}

export function createDb(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS boards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      column_id TEXT NOT NULL,
      position REAL NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  return db;
}

export function seed(db: Database) {
  const { n } = db.query("SELECT COUNT(*) AS n FROM boards").get() as { n: number };
  if (n > 0) return;

  const phases: { title: string; notes: string }[] = [
    { title: "Phase 0 — Scaffold", notes: "Vite + TypeScript + React shell, routing, settings store." },
    { title: "Phase 1 — Visual core", notes: "VexFlow staff, procedural note generator, keyboard stand-in for voice." },
    { title: "Phase 2 — Voice in", notes: "Mic capture, level meter, Vosk-WASM with a 7-word grammar." },
    { title: "Phase 3 — Quick reading", notes: "Chronometer mode, speed + accuracy score, history store." },
    { title: "Phase 4 — Solfeggio", notes: "Metronome engine, onset detection, rhythm + syllable scoring." },
    { title: "Phase 5 — Sung solfeggio", notes: "Pitch tracking via autocorrelation, cents deviation scoring." },
    { title: "Phase 6 — MusicXML import", notes: "OSMD rendering, upload flow, note sequence extraction." },
    { title: "Phase 7 — Feedback dashboard", notes: "Aggregate history, weak points, improvement trends." },
  ];

  const info = db.query("INSERT INTO boards (name) VALUES (?)").run("Doremi");
  const boardId = Number(info.lastInsertRowid);
  const insert = db.query(
    "INSERT INTO cards (board_id, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?)",
  );
  phases.forEach((p, i) => insert.run(boardId, "backlog", i, p.title, p.notes));
}

export function createApp(db: Database, options: { seed?: boolean } = {}): Hono {
  if (options.seed !== false) seed(db);

  const app = new Hono();

  app.get("/api/boards", (c) => c.json(db.query("SELECT id, name FROM boards ORDER BY id").all()));

  app.post("/api/boards", async (c) => {
    const { name } = await c.req.json<{ name?: string }>();
    if (!name || !name.trim()) return c.text("Board name is required", 400);
    const info = db.query("INSERT INTO boards (name) VALUES (?)").run(name.trim());
    const id = Number(info.lastInsertRowid);
    return c.json({ id, name: name.trim() }, 201);
  });

  app.delete("/api/boards/:id", (c) => {
    const id = Number(c.req.param("id"));
    db.query("DELETE FROM boards WHERE id = ?").run(id);
    return c.json({ ok: true });
  });

  app.get("/api/boards/:id", (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id, name FROM boards WHERE id = ?").get(id) as
      | BoardRow
      | undefined;
    if (!board) return c.text("Board not found", 404);
    const cards = db
      .query("SELECT id, board_id, column_id, position, title, notes FROM cards WHERE board_id = ?")
      .all(id) as CardRow[];
    cards.sort((a, b) => a.column_id.localeCompare(b.column_id) || a.position - b.position);
    return c.json({ board, columns: COLUMNS, cards });
  });

  app.post("/api/boards/:id/cards", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const { title, notes = "", column_id = "backlog" } = await c.req.json<{
      title?: string;
      notes?: string;
      column_id?: string;
    }>();
    if (!title || !title.trim()) return c.text("Card title is required", 400);
    const column = VALID_COLUMNS.has(column_id) ? column_id : "backlog";
    const { max } = db
      .query("SELECT COALESCE(MAX(position), -1) AS max FROM cards WHERE board_id = ? AND column_id = ?")
      .get(boardId, column) as { max: number };
    const info = db
      .query("INSERT INTO cards (board_id, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?)")
      .run(boardId, column, max + 1, title.trim(), notes);
    const id = Number(info.lastInsertRowid);
    return c.json(
      { id, board_id: boardId, column_id: column, position: max + 1, title: title.trim(), notes },
      201,
    );
  });

  app.patch("/api/cards/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow | undefined;
    if (!card) return c.text("Card not found", 404);

    const { title, notes, column_id } = await c.req.json<{
      title?: string;
      notes?: string;
      column_id?: string;
    }>();

    const nextColumn = VALID_COLUMNS.has(column_id ?? "") ? column_id! : card.column_id;
    const nextTitle = title?.trim() ?? card.title;
    if (!nextTitle) return c.text("Card title is required", 400);

    if (nextColumn !== card.column_id) {
      const { max } = db
        .query(
          "SELECT COALESCE(MAX(position), -1) AS max FROM cards WHERE board_id = ? AND column_id = ? AND id != ?",
        )
        .get(card.board_id, nextColumn, id) as { max: number };
      db.query(
        "UPDATE cards SET column_id = ?, position = ?, title = ?, notes = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(nextColumn, max + 1, nextTitle, notes ?? card.notes, id);
    } else {
      db.query(
        "UPDATE cards SET title = ?, notes = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(nextTitle, notes ?? card.notes, id);
    }

    const updated = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow;
    return c.json(updated);
  });

  app.delete("/api/cards/:id", (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT id FROM cards WHERE id = ?").get(id);
    if (!card) return c.text("Card not found", 404);
    db.query("DELETE FROM cards WHERE id = ?").run(id);
    return c.json({ ok: true });
  });

  app.use("*", serveStatic({ root: "./public" }));
  app.get("*", serveStatic({ path: "./public/index.html" }));
  app.notFound((c) => c.text("Not found", 404));

  return app;
}

const db = import.meta.main
  ? createDb(join(import.meta.dir, "..", "kanban.db"))
  : undefined;
const app = db ? createApp(db) : undefined;

export default app
  ? { port: Number(process.env.PORT ?? 4747), fetch: app.fetch }
  : {};
