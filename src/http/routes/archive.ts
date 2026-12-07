import { Hono } from "hono";
import { CardRow } from "../../db/rows";
import { actorOf } from "../actor";
import { jsonBody, optInt, optString } from "../body";
import { AppEnv, Ctx } from "../context";
import { archiveCard, boardColumns, columnExists, restoreCard } from "../helpers";

export function archiveRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db, snapshotBefore } = ctx;

  // Bulk archive: every card on the board with the tag and/or in the column.
  app.post("/api/boards/:id/archive", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const tag_id = optInt(body, "tag_id");
    const column_id = optString(body, "column_id");
    if (tag_id === undefined && column_id === undefined) {
      return c.text("Give a tag_id, a column_id or both", 400);
    }
    const where = ["c.board_id = ?", "c.archived_at IS NULL"];
    const params: (string | number)[] = [boardId];
    if (tag_id !== undefined) {
      const tag = db.query("SELECT id FROM tags WHERE id = ? AND board_id = ?").get(tag_id, boardId);
      if (!tag) return c.text("Tag not found", 400);
      where.push("EXISTS (SELECT 1 FROM card_tags ct WHERE ct.card_id = c.id AND ct.tag_id = ?)");
      params.push(tag_id);
    }
    if (column_id !== undefined) {
      if (!columnExists(db, boardId, column_id)) return c.text("Column not found", 400);
      where.push("c.column_id = ?");
      params.push(column_id);
    }
    const actor = actorOf(db, c);
    const cards = db
      .query(`SELECT c.* FROM cards c WHERE ${where.join(" AND ")} ORDER BY c.id`)
      .all(...params) as CardRow[];
    if (cards.length > 0) snapshotBefore("archive");
    db.transaction(() => {
      for (const card of cards) archiveCard(db, card, actor);
    })();
    return c.json({ ids: cards.map((card) => card.id) });
  });

  // Bulk restore, e.g. to undo a bulk archive. Cards go back to the end of
  // their columns in their old order. Ids that are not archived cards of this
  // board (already restored, deleted since) are skipped, so one deleted card
  // doesn't block the undo of the others.
  app.post("/api/boards/:id/restore", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const { card_ids } = await jsonBody(c);
    if (!Array.isArray(card_ids) || card_ids.length === 0 || !card_ids.every((v) => Number.isInteger(v))) {
      return c.text("card_ids must be a non-empty array of card ids", 400);
    }
    const cards: CardRow[] = [];
    for (const cardId of new Set(card_ids as number[])) {
      const card = db.query("SELECT * FROM cards WHERE id = ? AND board_id = ?").get(cardId, boardId) as
        | CardRow
        | undefined;
      if (card && card.archived_at !== null) cards.push(card);
    }
    const colOrder = new Map(boardColumns(db, boardId).map((col, i) => [col.id, i]));
    cards.sort(
      (a, b) =>
        (colOrder.get(a.column_id) ?? 0) - (colOrder.get(b.column_id) ?? 0) ||
        a.position - b.position ||
        a.id - b.id,
    );
    const actor = actorOf(db, c);
    db.transaction(() => {
      for (const card of cards) restoreCard(db, card, actor);
    })();
    return c.json({ ids: cards.map((card) => card.id) });
  });
}
