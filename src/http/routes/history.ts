import { Context, Hono } from "hono";
import { getChangeset, JournalConflict, listChangesets, redoTarget, revertChangeset, undoTarget } from "../../journal";
import { actorOf } from "../actor";
import { AppEnv, Ctx } from "../context";
import { addEvent } from "../helpers";

export function historyRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db } = ctx;

  // Reverts a changeset inside the open one; a refusal is a 409 with the reason.
  const revert = (c: Context<AppEnv>, targetId: number, refusedHint = "") => {
    try {
      const changeset = revertChangeset(db, targetId, c.get("changeset"), (cardId, kind, text) =>
        addEvent(db, cardId, kind, text, actorOf(db, c)),
      );
      return c.json({ changeset, reverted: targetId });
    } catch (err) {
      if (err instanceof JournalConflict) return c.text(err.message + refusedHint, 409);
      throw err;
    }
  };

  app.get("/api/boards/:id/changesets", (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(id);
    const any = db.query("SELECT 1 FROM changesets WHERE board_id = ? LIMIT 1").get(id);
    if (!board && !any) return c.text("Board not found", 404);
    const limit = c.req.query("limit") === undefined ? 50 : Number(c.req.query("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return c.text("limit must be 1-500", 400);
    const before = c.req.query("before");
    if (before !== undefined && !/^\d+$/.test(before)) return c.text("before must be a changeset id", 400);
    const changesets = listChangesets(db, id, limit, before === undefined ? null : Number(before));
    return c.json({
      changesets,
      next_before: changesets.length === limit ? changesets[changesets.length - 1].id : null,
    });
  });

  app.post("/api/changesets/:id/revert", (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || !getChangeset(db, id)) return c.text("Change not found", 404);
    return revert(c, id);
  });

  // Undo and redo the caller's own changes on a board (the web UI's are the
  // person's; an agent's are those of its X-Evelane-Session).
  for (const action of ["undo", "redo"] as const) {
    app.post(`/api/boards/:id/${action}`, (c) => {
      const boardId = Number(c.req.param("id"));
      if (!db.query("SELECT id FROM boards WHERE id = ?").get(boardId)) return c.text("Board not found", 404);
      const find = action === "undo" ? undoTarget : redoTarget;
      const target = find(db, boardId, actorOf(db, c), c.get("changeset"));
      if (target === null) return c.text(action === "undo" ? "Nothing to undo" : "Nothing to redo", 409);
      // A change that can't be reverted stops the stack there, rather than
      // skipping to older ones; History can still revert those one by one.
      return revert(c, target, ". Older changes can be reverted from History.");
    });
  }
}
