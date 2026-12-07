import { Hono } from "hono";
import { jsonBody, optString } from "../body";
import { AppEnv, Ctx } from "../context";
import { boardPalette, isHexColor, paletteColor, TagRow } from "../helpers";

export function tagRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db, snapshotBefore } = ctx;

  app.post("/api/boards/:id/tags", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const name = optString(body, "name");
    const color = optString(body, "color");
    if (!name || !name.trim()) return c.text("Tag name is required", 400);
    const nextColor = color?.trim() ? color.trim() : paletteColor(name.trim(), boardPalette(db, boardId));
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
    snapshotBefore("delete-tag");
    db.query("DELETE FROM tags WHERE id = ?").run(id);
    return c.json({ ok: true });
  });

  app.patch("/api/tags/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const tag = db.query("SELECT * FROM tags WHERE id = ?").get(id) as TagRow | undefined;
    if (!tag) return c.text("Tag not found", 404);
    const body = await jsonBody(c);
    const name = optString(body, "name");
    const color = optString(body, "color");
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
}
