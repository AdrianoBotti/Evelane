import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { Database } from "bun:sqlite";
import { appendFileSync } from "node:fs";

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
interface TagRow {
  id: number;
  board_id: number;
  name: string;
  color: string;
}

export interface StaticAssets {
  html: string;
  css: string;
  js: string;
  favicon: string;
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

function isHexColor(s: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(s);
}

const MAX_TAGS_PER_CARD = 4;

function validateTagIds(db: Database, boardId: number, value: unknown): number[] | null {
  const ids = Array.isArray(value) ? value.map(Number) : [];
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) return null;
  const unique = [...new Set(ids)];
  for (const id of unique) {
    const tag = db.query("SELECT id FROM tags WHERE id = ? AND board_id = ?").get(id, boardId);
    if (!tag) return null;
  }
  return unique;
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
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS card_tags (
      card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (card_id, tag_id)
    );
  `);
  const cardCols = db.query("PRAGMA table_info(cards)").all() as { name: string }[];
  if (cardCols.some((c) => c.name === "tag_id")) {
    db.exec(
      "INSERT OR IGNORE INTO card_tags (card_id, tag_id) SELECT id, tag_id FROM cards WHERE tag_id IS NOT NULL",
    );
    db.exec("ALTER TABLE cards DROP COLUMN tag_id");
  }
  return db;
}

export function seed(db: Database) {
  const { n } = db.query("SELECT COUNT(*) AS n FROM boards").get() as { n: number };
  if (n > 0) return;

  const examples: { column: ColumnId; title: string; notes: string }[] = [
    { column: "done", title: "Welcome to Kanban", notes: "Click a card to edit its title and notes." },
    { column: "doing", title: "Drag cards between columns", notes: "Click and drag a card to move it." },
    { column: "todo", title: "Filter with tags", notes: "Click a tag to show or hide matching cards." },
    { column: "backlog", title: "Add your first card", notes: "Use the + button at the top of a column." },
  ];

  const info = db.query("INSERT INTO boards (name) VALUES (?)").run("Example Board");
  const boardId = Number(info.lastInsertRowid);
  const insert = db.query(
    "INSERT INTO cards (board_id, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?)",
  );
  examples.forEach((e) => insert.run(boardId, e.column, 0, e.title, e.notes));
}

export function createApp(
  db: Database,
  options: { seed?: boolean; logFile?: string; assets?: StaticAssets } = {},
): Hono {
  if (options.seed !== false) seed(db);

  const { logFile = null, assets } = options;
  const log = (level: string, msg: string) => {
    if (!logFile) return;
    const line = `${new Date().toISOString()} [${level}] ${msg}`;
    console.log(line);
    try {
      appendFileSync(logFile, line + "\n");
    } catch {
      // ignore logging failures
    }
  };

  const app = new Hono();

  app.use(async (c, next) => {
    const start = performance.now();
    await next();
    const ms = Math.round(performance.now() - start);
    log("http", `${c.req.method} ${c.req.path} ${c.res.status} ${ms}ms`);
  });

  app.get("/api/boards", (c) => c.json(db.query("SELECT id, name FROM boards ORDER BY id").all()));

  app.post("/api/boards", async (c) => {
    const { name } = await c.req.json<{ name?: string }>();
    if (!name || !name.trim()) return c.text("Board name is required", 400);
    const info = db.query("INSERT INTO boards (name) VALUES (?)").run(name.trim());
    const id = Number(info.lastInsertRowid);
    return c.json({ id, name: name.trim() }, 201);
  });

  app.patch("/api/boards/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id, name FROM boards WHERE id = ?").get(id) as
      | BoardRow
      | undefined;
    if (!board) return c.text("Board not found", 404);
    const { name } = await c.req.json<{ name?: string }>();
    if (!name || !name.trim()) return c.text("Board name is required", 400);
    db.query("UPDATE boards SET name = ? WHERE id = ?").run(name.trim(), id);
    return c.json({ id, name: name.trim() });
  });

  app.delete("/api/boards/:id", (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(id);
    if (!board) return c.text("Board not found", 404);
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
        "SELECT id, board_id, column_id, position, title, notes FROM cards WHERE board_id = ?",
      )
      .all(id) as CardRow[];
    const links = db
      .query(
        "SELECT ct.card_id, ct.tag_id FROM card_tags ct JOIN cards c ON c.id = ct.card_id WHERE c.board_id = ? ORDER BY ct.card_id, ct.tag_id",
      )
      .all(id) as { card_id: number; tag_id: number }[];
    const tagMap = new Map<number, number[]>();
    for (const l of links) {
      const arr = tagMap.get(l.card_id) ?? [];
      arr.push(l.tag_id);
      tagMap.set(l.card_id, arr);
    }
    const cardsOut = cards.map((c) => ({ ...c, tag_ids: tagMap.get(c.id) ?? [] }));
    cardsOut.sort((a, b) => a.column_id.localeCompare(b.column_id) || a.position - b.position);
    const tags = db
      .query(
        `SELECT t.id, t.name, t.color, COUNT(ct.card_id) AS count
         FROM tags t LEFT JOIN card_tags ct ON ct.tag_id = t.id
         WHERE t.board_id = ?
         GROUP BY t.id ORDER BY t.name COLLATE NOCASE`,
      )
      .all(id);
    return c.json({ board, columns: COLUMNS, cards: cardsOut, tags });
  });

  app.post("/api/boards/:id/tags", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const { name, color } = await c.req.json<{ name?: string; color?: string }>();
    if (!name || !name.trim()) return c.text("Tag name is required", 400);
    const nextColor = color?.trim() ? color.trim() : paletteColor(name.trim());
    if (!isHexColor(nextColor)) return c.text("Color must be a hex value like #ff0000", 400);
    const existing = db
      .query("SELECT id FROM tags WHERE board_id = ? AND name = ? COLLATE NOCASE")
      .get(boardId, name.trim());
    if (existing) return c.text("Tag already exists", 409);
    const info = db
      .query("INSERT INTO tags (board_id, name, color) VALUES (?, ?, ?)")
      .run(boardId, name.trim(), nextColor);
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

  app.patch("/api/tags/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const tag = db.query("SELECT * FROM tags WHERE id = ?").get(id) as TagRow | undefined;
    if (!tag) return c.text("Tag not found", 404);
    const { name, color } = await c.req.json<{ name?: string; color?: string }>();
    const nextName = name !== undefined ? name.trim() : tag.name;
    if (!nextName) return c.text("Tag name is required", 400);
    if (nextName.toLowerCase() !== tag.name.toLowerCase()) {
      const existing = db
        .query("SELECT id FROM tags WHERE board_id = ? AND name = ? COLLATE NOCASE AND id != ?")
        .get(tag.board_id, nextName, id);
      if (existing) return c.text("Tag already exists", 409);
    }
    const nextColor = color?.trim() || tag.color;
    if (!isHexColor(nextColor)) return c.text("Color must be a hex value like #ff0000", 400);
    db.query("UPDATE tags SET name = ?, color = ? WHERE id = ?").run(nextName, nextColor, id);
    const updated = db.query("SELECT id, name, color FROM tags WHERE id = ?").get(id) as TagRow;
    return c.json(updated);
  });

  app.post("/api/boards/:id/cards", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const { title, notes = "", column_id = "backlog", tag_ids = [] } = await c.req.json<{
      title?: string;
      notes?: string;
      column_id?: string;
      tag_ids?: number[];
    }>();
    if (!title || !title.trim()) return c.text("Card title is required", 400);
    const column = VALID_COLUMNS.has(column_id) ? column_id : "backlog";
    const tagIds = validateTagIds(db, boardId, tag_ids);
    if (tagIds === null) return c.text("Tag not found", 400);
    if (tagIds.length > MAX_TAGS_PER_CARD) return c.text("A card can have at most 4 tags", 400);
    const { max } = db
      .query("SELECT COALESCE(MAX(position), -1) AS max FROM cards WHERE board_id = ? AND column_id = ?")
      .get(boardId, column) as { max: number };
    const info = db
      .query(
        "INSERT INTO cards (board_id, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?)",
      )
      .run(boardId, column, max + 1, title.trim(), notes);
    const id = Number(info.lastInsertRowid);
    const insertLink = db.query("INSERT INTO card_tags (card_id, tag_id) VALUES (?, ?)");
    for (const t of tagIds) insertLink.run(id, t);
    return c.json(
      {
        id,
        board_id: boardId,
        column_id: column,
        position: max + 1,
        title: title.trim(),
        notes,
        tag_ids: tagIds,
      },
      201,
    );
  });

  app.patch("/api/cards/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow | undefined;
    if (!card) return c.text("Card not found", 404);

    const { title, notes, column_id, tag_ids } = await c.req.json<{
      title?: string;
      notes?: string;
      column_id?: string;
      tag_ids?: number[];
    }>();

    const nextColumn = VALID_COLUMNS.has(column_id ?? "") ? column_id! : card.column_id;
    const nextTitle = title?.trim() ?? card.title;
    if (!nextTitle) return c.text("Card title is required", 400);

    let nextTagIds: number[] | null = null;
    if (tag_ids !== undefined) {
      nextTagIds = validateTagIds(db, card.board_id, tag_ids);
      if (nextTagIds === null) return c.text("Tag not found", 400);
      if (nextTagIds.length > MAX_TAGS_PER_CARD) return c.text("A card can have at most 4 tags", 400);
    }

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

    if (nextTagIds !== null) {
      db.query("DELETE FROM card_tags WHERE card_id = ?").run(id);
      const insertLink = db.query("INSERT INTO card_tags (card_id, tag_id) VALUES (?, ?)");
      for (const t of nextTagIds) insertLink.run(id, t);
    }

    const tagRows = db
      .query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id")
      .all(id) as { tag_id: number }[];
    const updated = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow;
    return c.json({ ...updated, tag_ids: tagRows.map((r) => r.tag_id) });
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
      const epicTags = db
        .query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id")
        .all(id) as { tag_id: number }[];
      let tagIds = epicTags.map((r) => r.tag_id);
      if (tagIds.length === 0) {
        const existing = db
          .query("SELECT id FROM tags WHERE board_id = ? AND name = ? COLLATE NOCASE")
          .get(epic.board_id, epic.title) as { id: number } | undefined;
        if (existing) {
          tagIds = [existing.id];
        } else {
          const info = db
            .query("INSERT INTO tags (board_id, name, color) VALUES (?, ?, ?)")
            .run(epic.board_id, epic.title, paletteColor(epic.title));
          tagIds = [Number(info.lastInsertRowid)];
        }
      }

      const { max } = db
        .query(
          "SELECT COALESCE(MAX(position), -1) AS max FROM cards WHERE board_id = ? AND column_id = ?",
        )
        .get(epic.board_id, column) as { max: number };
      const insert = db.query(
        "INSERT INTO cards (board_id, column_id, position, title, notes) VALUES (?, ?, ?, ?, '')",
      );
      const insertLink = db.query("INSERT INTO card_tags (card_id, tag_id) VALUES (?, ?)");
      const created = titles.map((t, i) => {
        const info = insert.run(epic.board_id, column, max + i + 1, t);
        const cid = Number(info.lastInsertRowid);
        for (const tagId of tagIds) insertLink.run(cid, tagId);
        return { id: cid, title: t };
      });

      if (delete_epic) db.query("DELETE FROM cards WHERE id = ?").run(id);
      const tags = tagIds.map((tid) =>
        db.query("SELECT id, name, color FROM tags WHERE id = ?").get(tid),
      );
      return { tags, tasks: created };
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

  if (assets) {
    app.get("/", (c) => c.html(assets.html));
    app.get("/style.css", (c) =>
      c.body(assets.css, 200, { "Content-Type": "text/css; charset=utf-8" }),
    );
    app.get("/index.js", (c) =>
      c.body(assets.js, 200, { "Content-Type": "application/javascript; charset=utf-8" }),
    );
    app.get("/favicon.svg", (c) =>
      c.body(assets.favicon, 200, { "Content-Type": "image/svg+xml; charset=utf-8" }),
    );
  } else {
    app.use("*", serveStatic({ root: "./public" }));
    app.get("*", serveStatic({ path: "./public/index.html" }));
  }
  app.notFound((c) => c.text("Not found", 404));

  app.onError((err, c) => {
    log("error", err instanceof Error ? (err.stack ?? err.message) : String(err));
    return c.text("Internal Server Error", 500);
  });

  return app;
}

