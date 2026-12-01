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
  tag_id: number | null;
}
interface TagRow {
  id: number;
  board_id: number;
  name: string;
  color: string;
}

const TAG_PALETTE = [
  "#5b8def",
  "#5cc48a",
  "#e0a75c",
  "#b07ce0",
  "#e07cc8",
  "#e05c5c",
  "#4fc3c0",
  "#c0a35c",
];

function paletteColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return TAG_PALETTE[h % TAG_PALETTE.length];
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
    CREATE TABLE IF NOT EXISTS tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      UNIQUE(board_id, name)
    );
    CREATE TABLE IF NOT EXISTS cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      column_id TEXT NOT NULL,
      position REAL NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      tag_id INTEGER REFERENCES tags(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const cardCols = db.query("PRAGMA table_info(cards)").all() as { name: string }[];
  if (!cardCols.some((c) => c.name === "tag_id")) {
    db.exec("ALTER TABLE cards ADD COLUMN tag_id INTEGER REFERENCES tags(id) ON DELETE SET NULL");
  }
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
      .query(
        "SELECT id, board_id, column_id, position, title, notes, tag_id FROM cards WHERE board_id = ?",
      )
      .all(id) as CardRow[];
    cards.sort((a, b) => a.column_id.localeCompare(b.column_id) || a.position - b.position);
    const tags = db
      .query(
        `SELECT t.id, t.name, t.color, COUNT(c.id) AS count
         FROM tags t LEFT JOIN cards c ON c.tag_id = t.id AND c.board_id = t.board_id
         WHERE t.board_id = ?
         GROUP BY t.id ORDER BY t.name COLLATE NOCASE`,
      )
      .all(id);
    return c.json({ board, columns: COLUMNS, cards, tags });
  });

  app.post("/api/boards/:id/tags", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const { name, color } = await c.req.json<{ name?: string; color?: string }>();
    if (!name || !name.trim()) return c.text("Tag name is required", 400);
    const existing = db
      .query("SELECT id FROM tags WHERE board_id = ? AND name = ? COLLATE NOCASE")
      .get(boardId, name.trim());
    if (existing) return c.text("Tag already exists", 409);
    const info = db
      .query("INSERT INTO tags (board_id, name, color) VALUES (?, ?, ?)")
      .run(boardId, name.trim(), color?.trim() || paletteColor(name.trim()));
    const id = Number(info.lastInsertRowid);
    const tag = db.query("SELECT id, name, color FROM tags WHERE id = ?").get(id) as TagRow;
    return c.json(tag, 201);
  });

  app.delete("/api/tags/:id", (c) => {
    const id = Number(c.req.param("id"));
    const tag = db.query("SELECT id FROM tags WHERE id = ?").get(id);
    if (!tag) return c.text("Tag not found", 404);
    db.query("DELETE FROM tags WHERE id = ?").run(id);
    return c.json({ ok: true });
  });

  app.post("/api/boards/:id/cards", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const { title, notes = "", column_id = "backlog", tag_id = null } = await c.req.json<{
      title?: string;
      notes?: string;
      column_id?: string;
      tag_id?: number | null;
    }>();
    if (!title || !title.trim()) return c.text("Card title is required", 400);
    const column = VALID_COLUMNS.has(column_id) ? column_id : "backlog";
    if (tag_id !== null && tag_id !== undefined) {
      const tag = db
        .query("SELECT id FROM tags WHERE id = ? AND board_id = ?")
        .get(tag_id, boardId);
      if (!tag) return c.text("Tag not found", 400);
    }
    const { max } = db
      .query("SELECT COALESCE(MAX(position), -1) AS max FROM cards WHERE board_id = ? AND column_id = ?")
      .get(boardId, column) as { max: number };
    const info = db
      .query(
        "INSERT INTO cards (board_id, column_id, position, title, notes, tag_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(boardId, column, max + 1, title.trim(), notes, tag_id ?? null);
    const id = Number(info.lastInsertRowid);
    return c.json(
      {
        id,
        board_id: boardId,
        column_id: column,
        position: max + 1,
        title: title.trim(),
        notes,
        tag_id: tag_id ?? null,
      },
      201,
    );
  });

  app.patch("/api/cards/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow | undefined;
    if (!card) return c.text("Card not found", 404);

    const { title, notes, column_id, tag_id } = await c.req.json<{
      title?: string;
      notes?: string;
      column_id?: string;
      tag_id?: number | null;
    }>();

    const nextColumn = VALID_COLUMNS.has(column_id ?? "") ? column_id! : card.column_id;
    const nextTitle = title?.trim() ?? card.title;
    if (!nextTitle) return c.text("Card title is required", 400);

    let nextTag: number | null = card.tag_id;
    if (tag_id !== undefined) {
      if (tag_id === null) {
        nextTag = null;
      } else {
        const tag = db
          .query("SELECT id FROM tags WHERE id = ? AND board_id = ?")
          .get(tag_id, card.board_id);
        if (!tag) return c.text("Tag not found", 400);
        nextTag = tag_id;
      }
    }

    if (nextColumn !== card.column_id) {
      const { max } = db
        .query(
          "SELECT COALESCE(MAX(position), -1) AS max FROM cards WHERE board_id = ? AND column_id = ? AND id != ?",
        )
        .get(card.board_id, nextColumn, id) as { max: number };
      db.query(
        "UPDATE cards SET column_id = ?, position = ?, title = ?, notes = ?, tag_id = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(nextColumn, max + 1, nextTitle, notes ?? card.notes, nextTag, id);
    } else {
      db.query(
        "UPDATE cards SET title = ?, notes = ?, tag_id = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(nextTitle, notes ?? card.notes, nextTag, id);
    }

    const updated = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow;
    return c.json(updated);
  });

  app.post("/api/cards/:id/split", async (c) => {
    const id = Number(c.req.param("id"));
    const epic = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow | undefined;
    if (!epic) return c.text("Card not found", 404);

    const { tasks, column_id, delete_epic = true } = await c.req.json<{
      tasks?: string[];
      column_id?: string;
      delete_epic?: boolean;
    }>();

    const titles = (tasks ?? []).map((t) => String(t).trim()).filter(Boolean);
    if (titles.length === 0) return c.text("At least one task is required", 400);
    const column = VALID_COLUMNS.has(column_id ?? "") ? column_id! : epic.column_id;

    const result = db.transaction(() => {
      let tagId = epic.tag_id;
      if (tagId === null) {
        const existing = db
          .query("SELECT id FROM tags WHERE board_id = ? AND name = ? COLLATE NOCASE")
          .get(epic.board_id, epic.title) as { id: number } | undefined;
        if (existing) {
          tagId = existing.id;
        } else {
          const info = db
            .query("INSERT INTO tags (board_id, name, color) VALUES (?, ?, ?)")
            .run(epic.board_id, epic.title, paletteColor(epic.title));
          tagId = Number(info.lastInsertRowid);
        }
      }

      const { max } = db
        .query(
          "SELECT COALESCE(MAX(position), -1) AS max FROM cards WHERE board_id = ? AND column_id = ?",
        )
        .get(epic.board_id, column) as { max: number };
      const insert = db.query(
        "INSERT INTO cards (board_id, column_id, position, title, notes, tag_id) VALUES (?, ?, ?, ?, '', ?)",
      );
      const created = titles.map((t, i) => {
        const info = insert.run(epic.board_id, column, max + i + 1, t, tagId);
        return { id: Number(info.lastInsertRowid), title: t };
      });

      if (delete_epic) db.query("DELETE FROM cards WHERE id = ?").run(id);
      const tag = db.query("SELECT id, name, color FROM tags WHERE id = ?").get(tagId);
      return { tag, tasks: created };
    })();

    return c.json(result, 201);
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
