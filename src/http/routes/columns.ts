import { Hono } from "hono";
import { ColumnRow } from "../../db/rows";
import { COLUMN_WIDTH_MAX, COLUMN_WIDTH_MIN, roundColumnWidth } from "../../limits";
import { jsonBody, optBool, optInt, optNumber, optString } from "../body";
import { AppEnv, Ctx } from "../context";
import { boardColumns, boardPalette, columnOut, firstColumnId, isHexColor, newColumnId, paletteColor } from "../helpers";

export function columnRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db, snapshotBefore } = ctx;

  app.post("/api/boards/:id/columns", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const title = optString(body, "title");
    const position = optInt(body, "position");
    const color = optString(body, "color");
    if (!title || !title.trim()) return c.text("Column title is required", 400);
    const existing = boardColumns(db, boardId);
    if (existing.some((col) => col.title.toLowerCase() === title.trim().toLowerCase())) {
      return c.text("Column already exists", 409);
    }
    const nextColor = color?.trim() ? color.trim() : paletteColor(title.trim(), boardPalette(db, boardId));
    if (!isHexColor(nextColor)) return c.text("Color must be a hex value like #ff0000", 400);
    const id = newColumnId(existing);
    const pos = position === undefined ? existing.length : Math.max(0, Math.min(position, existing.length));
    const ordered = existing.map((col) => col.id);
    ordered.splice(pos, 0, id);
    db.transaction(() => {
      db.query("INSERT INTO columns (id, board_id, title, position, color) VALUES (?, ?, ?, ?, ?)").run(
        id,
        boardId,
        title.trim(),
        pos,
        nextColor,
      );
      const setPos = db.query("UPDATE columns SET position = ? WHERE id = ? AND board_id = ?");
      ordered.forEach((cid, i) => setPos.run(i, cid, boardId));
    })();
    const col = db.query("SELECT * FROM columns WHERE board_id = ? AND id = ?").get(boardId, id) as ColumnRow;
    return c.json(columnOut(col), 201);
  });

  // Several column widths at once: a resize between two columns changes both,
  // and is one change (one undo, one History entry).
  app.patch("/api/boards/:id/columns", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const widths = body.widths;
    if (widths === undefined) return c.text("widths is required", 400);
    if (widths === null || typeof widths !== "object" || Array.isArray(widths)) {
      return c.text("widths must be an object of column ids to widths", 400);
    }
    const ids = new Set(boardColumns(db, boardId).map((col) => col.id));
    const entries = Object.entries(widths as Record<string, unknown>);
    for (const [colId, w] of entries) {
      if (!ids.has(colId)) return c.text(`Column not found: ${colId}`, 400);
      if (typeof w !== "number" || !Number.isFinite(w) || w < COLUMN_WIDTH_MIN || w > COLUMN_WIDTH_MAX) {
        return c.text(`widths.${colId} must be a number between ${COLUMN_WIDTH_MIN} and ${COLUMN_WIDTH_MAX}`, 400);
      }
    }
    db.transaction(() => {
      const set = db.query("UPDATE columns SET width = ? WHERE board_id = ? AND id = ?");
      for (const [colId, w] of entries) set.run(roundColumnWidth(w as number), boardId, colId);
    })();
    return c.json(boardColumns(db, boardId).map(columnOut));
  });

  app.patch("/api/boards/:id/columns/:colId", async (c) => {
    const boardId = Number(c.req.param("id"));
    const colId = c.req.param("colId");
    const col = db
      .query("SELECT * FROM columns WHERE board_id = ? AND id = ?")
      .get(boardId, colId) as ColumnRow | undefined;
    if (!col) return c.text("Column not found", 404);
    const body = await jsonBody(c);
    const title = optString(body, "title");
    const position = optInt(body, "position");
    const color = optString(body, "color");
    const width = optNumber(body, "width");
    const minified = optBool(body, "minified");
    if (width !== undefined && (width < COLUMN_WIDTH_MIN || width > COLUMN_WIDTH_MAX)) {
      return c.text(`width must be between ${COLUMN_WIDTH_MIN} and ${COLUMN_WIDTH_MAX}`, 400);
    }
    const nextTitle = title !== undefined ? title.trim() : col.title;
    if (!nextTitle) return c.text("Column title is required", 400);
    const nextColor = color?.trim() || col.color;
    if (!isHexColor(nextColor)) return c.text("Color must be a hex value like #ff0000", 400);
    if (nextTitle.toLowerCase() !== col.title.toLowerCase()) {
      const dup = db
        .query("SELECT id FROM columns WHERE board_id = ? AND title = ? COLLATE NOCASE AND id != ?")
        .get(boardId, nextTitle, colId);
      if (dup) return c.text("Column already exists", 409);
    }
    db.transaction(() => {
      const nextWidth = width === undefined ? col.width : roundColumnWidth(width);
      db.query("UPDATE columns SET title = ?, color = ?, width = ? WHERE board_id = ? AND id = ?").run(
        nextTitle,
        nextColor,
        nextWidth,
        boardId,
        colId,
      );
      // A view setting, left out of the journal (src/journal.ts).
      if (minified !== undefined) {
        db.query("UPDATE columns SET minified = ? WHERE board_id = ? AND id = ?").run(minified ? 1 : 0, boardId, colId);
      }
      if (position !== undefined) {
        const ordered = boardColumns(db, boardId).map((c) => c.id);
        const from = ordered.indexOf(colId);
        if (from >= 0) {
          ordered.splice(from, 1);
          const to = Math.max(0, Math.min(position, ordered.length));
          ordered.splice(to, 0, colId);
          const setPos = db.query("UPDATE columns SET position = ? WHERE id = ? AND board_id = ?");
          ordered.forEach((cid, i) => setPos.run(i, cid, boardId));
        }
      }
    })();
    const updated = db.query("SELECT * FROM columns WHERE board_id = ? AND id = ?").get(boardId, colId) as ColumnRow;
    return c.json(columnOut(updated));
  });

  app.delete("/api/boards/:id/columns/:colId", (c) => {
    const boardId = Number(c.req.param("id"));
    const colId = c.req.param("colId");
    const col = db
      .query("SELECT * FROM columns WHERE board_id = ? AND id = ?")
      .get(boardId, colId) as ColumnRow | undefined;
    if (!col) return c.text("Column not found", 404);
    if (boardColumns(db, boardId).length <= 1) {
      return c.text("A board needs at least one column", 409);
    }
    const { n } = db
      .query("SELECT COUNT(*) AS n FROM cards WHERE board_id = ? AND column_id = ? AND archived_at IS NULL")
      .get(boardId, colId) as { n: number };
    if (n > 0) return c.text("Column must be empty before it can be deleted", 409);
    snapshotBefore("delete-column");
    db.transaction(() => {
      db.query("DELETE FROM columns WHERE board_id = ? AND id = ?").run(boardId, colId);
      const setPos = db.query("UPDATE columns SET position = ? WHERE id = ? AND board_id = ?");
      boardColumns(db, boardId).forEach((c, i) => setPos.run(i, c.id, boardId));
      // Archived cards don't block the delete; they now belong to the first
      // column, which is where a restore puts them, following its display.
      db.query("UPDATE cards SET column_id = ?, display = 'auto' WHERE board_id = ? AND column_id = ?").run(
        firstColumnId(db, boardId),
        boardId,
        colId,
      );
    })();
    return c.json({ ok: true });
  });
}
