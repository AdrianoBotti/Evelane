import { Hono } from "hono";
import { ColumnRow } from "../../db/rows";
import { jsonBody, optInt, optString } from "../body";
import { AppEnv, Ctx } from "../context";
import { boardColumns, firstColumnId, isHexColor, newColumnId, paletteColor } from "../helpers";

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
    const nextColor = color?.trim() ? color.trim() : paletteColor(title.trim());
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
    const col = db
      .query("SELECT id, title, position, color FROM columns WHERE board_id = ? AND id = ?")
      .get(boardId, id) as { id: string; title: string; position: number; color: string };
    return c.json(col, 201);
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
      db.query("UPDATE columns SET title = ?, color = ? WHERE board_id = ? AND id = ?").run(
        nextTitle,
        nextColor,
        boardId,
        colId,
      );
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
    const updated = db
      .query("SELECT id, title, position, color FROM columns WHERE board_id = ? AND id = ?")
      .get(boardId, colId) as { id: string; title: string; position: number; color: string };
    return c.json(updated);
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
      // column, which is where a restore puts them.
      db.query("UPDATE cards SET column_id = ? WHERE board_id = ? AND column_id = ?").run(
        firstColumnId(db, boardId),
        boardId,
        colId,
      );
    })();
    return c.json({ ok: true });
  });
}
