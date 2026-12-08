import { Hono } from "hono";
import { BoardRow, CardRow } from "../../db/rows";
import { DEFAULT_COLUMNS } from "../../db/schema";
import { FilterError, parseCreatedBy } from "../../filter";
import { BadRequest, jsonBody, optIdList, optString } from "../body";
import { AppEnv, Ctx } from "../context";
import {
  boardColumns,
  boardFilters,
  boardPalette,
  boardThemeId,
  boardThemes,
  columnOut,
  cardTagIds,
  optPalette,
  TagRow,
  validateTagIds,
} from "../helpers";

export function boardRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db, snapshotBefore } = ctx;

  app.get("/api/boards", (c) => {
    // Optional `?name=` filter: case-insensitive exact match. Names are not
    // unique, so the result is always an array.
    const name = c.req.query("name");
    if (name !== undefined) {
      return c.json(
        db
          .query("SELECT id, name FROM boards WHERE name = ? COLLATE NOCASE ORDER BY id")
          .all(name.trim()),
      );
    }
    return c.json(db.query("SELECT id, name FROM boards ORDER BY id").all());
  });

  app.post("/api/boards", async (c) => {
    const name = optString(await jsonBody(c), "name");
    if (!name || !name.trim()) return c.text("Board name is required", 400);
    const info = db.query("INSERT INTO boards (name) VALUES (?)").run(name.trim());
    const id = Number(info.lastInsertRowid);
    const insertColumn = db.query(
      "INSERT INTO columns (id, board_id, title, position, color) VALUES (?, ?, ?, ?, ?)",
    );
    DEFAULT_COLUMNS.forEach((col, i) => insertColumn.run(col.id, id, col.title, i, col.color));
    return c.json({ id, name: name.trim() }, 201);
  });

  app.patch("/api/boards/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id, name FROM boards WHERE id = ?").get(id) as
      | BoardRow
      | undefined;
    if (!board) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const name = optString(body, "name");
    const palette = optPalette(body);
    // theme_id: one of the board's themes, or null for Default.
    const themeId = body.theme_id;
    if (themeId !== undefined && themeId !== null) {
      if (typeof themeId !== "number" || !Number.isInteger(themeId)) throw new BadRequest("theme_id must be an integer or null");
      if (!db.query("SELECT 1 FROM themes WHERE id = ? AND board_id = ?").get(themeId, id)) {
        throw new BadRequest("theme_id is not a theme of this board");
      }
    }
    if (name === undefined ? palette === undefined && themeId === undefined : !name.trim()) {
      return c.text("Board name is required", 400);
    }
    db.transaction(() => {
      if (name !== undefined) db.query("UPDATE boards SET name = ? WHERE id = ?").run(name.trim(), id);
      if (palette !== undefined) db.query("UPDATE boards SET palette = ? WHERE id = ?").run(JSON.stringify(palette), id);
      if (themeId !== undefined) db.query("UPDATE boards SET theme_id = ? WHERE id = ?").run(themeId as number | null, id);
    })();
    return c.json({ id, name: name?.trim() ?? board.name, palette: boardPalette(db, id), theme_id: boardThemeId(db, id) });
  });

  app.delete("/api/boards/:id", (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(id);
    if (!board) return c.text("Board not found", 404);
    snapshotBefore("delete-board");
    db.query("DELETE FROM boards WHERE id = ?").run(id);
    return c.json({ ok: true });
  });

  app.get("/api/boards/:id", (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id, name FROM boards WHERE id = ?").get(id) as
      | BoardRow
      | undefined;
    if (!board) return c.text("Board not found", 404);
    // ?cards=0: columns, tags and filters only, for agents that just need those.
    const withCards = !["0", "false"].includes(c.req.query("cards") ?? "");
    const cards = withCards
      ? (db
          .query(
            "SELECT id, board_id, number, column_id, position, title, notes, display FROM cards WHERE board_id = ? AND archived_at IS NULL",
          )
          .all(id) as CardRow[])
      : [];
    const links = withCards
      ? (db
          .query(
            "SELECT ct.card_id, ct.tag_id FROM card_tags ct JOIN cards c ON c.id = ct.card_id WHERE c.board_id = ? AND c.archived_at IS NULL ORDER BY ct.card_id, ct.tag_id",
          )
          .all(id) as { card_id: number; tag_id: number }[])
      : [];
    const tagMap = new Map<number, number[]>();
    for (const l of links) {
      const arr = tagMap.get(l.card_id) ?? [];
      arr.push(l.tag_id);
      tagMap.set(l.card_id, arr);
    }
    const cardsOut = cards.map((c) => ({ ...c, tag_ids: tagMap.get(c.id) ?? [] }));
    const columns = boardColumns(db, id);
    const colOrder = new Map(columns.map((col, i) => [col.id, i]));
    cardsOut.sort(
      (a, b) =>
        (colOrder.get(a.column_id) ?? 0) - (colOrder.get(b.column_id) ?? 0) ||
        a.position - b.position,
    );
    // count is the tag's cards on the board. A tag is archived when it has
    // cards and all of them are archived: derived, so restoring one of its
    // cards (or tagging a card on the board) brings it back by itself.
    const tags = (
      db
        .query(
          `SELECT t.id, t.name, t.color,
                  COUNT(CASE WHEN c.archived_at IS NULL THEN c.id END) AS count,
                  COUNT(c.id) AS total
           FROM tags t
           LEFT JOIN card_tags ct ON ct.tag_id = t.id
           LEFT JOIN cards c ON c.id = ct.card_id
           WHERE t.board_id = ?
           GROUP BY t.id ORDER BY t.name COLLATE NOCASE`,
        )
        .all(id) as (Omit<TagRow, "board_id"> & { count: number; total: number })[]
    ).map(({ total, ...t }) => ({ ...t, archived: t.count === 0 && total > 0 }));
    const { archived } = db
      .query("SELECT COUNT(*) AS archived FROM cards WHERE board_id = ? AND archived_at IS NOT NULL")
      .get(id) as { archived: number };
    return c.json({
      board: { ...board, palette: boardPalette(db, id), theme_id: boardThemeId(db, id) },
      columns: columns.map(columnOut),
      themes: boardThemes(db, id),
      ...(withCards ? { cards: cardsOut } : {}),
      tags,
      filters: boardFilters(db, id),
      archived_count: archived,
    });
  });

  app.get("/api/boards/:id/archived", (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(id);
    if (!board) return c.text("Board not found", 404);
    const cards = db
      .query(
        `SELECT id, board_id, number, column_id, position, title, notes, archived_at, display FROM cards
         WHERE board_id = ? AND archived_at IS NOT NULL ORDER BY archived_at DESC, id DESC`,
      )
      .all(id) as CardRow[];
    return c.json(cards.map((card) => ({ ...card, tag_ids: cardTagIds(db, card.id) })));
  });

  app.put("/api/boards/:id/filters", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const withIds = validateTagIds(db, boardId, optIdList(body, "with") ?? []);
    const withoutIds = validateTagIds(db, boardId, optIdList(body, "without") ?? []);
    if (withIds === null || withoutIds === null) return c.text("Tag not found", 400);
    if (withIds.some((t) => withoutIds.includes(t))) {
      return c.text("A tag cannot be in both with and without", 400);
    }
    // The whole filter is replaced: left out or null, created_by is cleared.
    const createdBy = body.created_by === null ? null : optString(body, "created_by")?.trim() || null;
    if (createdBy !== null) {
      try {
        parseCreatedBy(createdBy);
      } catch (err) {
        if (err instanceof FilterError) return c.text(err.message, 400);
        throw err;
      }
    }
    db.transaction(() => {
      db.query("DELETE FROM board_filters WHERE board_id = ?").run(boardId);
      const insert = db.query("INSERT INTO board_filters (board_id, tag_id, mode) VALUES (?, ?, ?)");
      for (const t of withIds) insert.run(boardId, t, "with");
      for (const t of withoutIds) insert.run(boardId, t, "without");
      db.query("DELETE FROM board_creator_filter WHERE board_id = ?").run(boardId);
      if (createdBy !== null) {
        db.query("INSERT INTO board_creator_filter (board_id, created_by) VALUES (?, ?)").run(boardId, createdBy);
      }
    })();
    return c.json(boardFilters(db, boardId));
  });
}
