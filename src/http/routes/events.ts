import { Hono } from "hono";
import { EVENT_COLUMNS, EventKind, EventRow, NOW_ISO } from "../../db/rows";
import { actorOf } from "../actor";
import { jsonBody, optString } from "../body";
import { AppEnv, Ctx } from "../context";
import { addEvent } from "../helpers";

export function eventRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db } = ctx;

  app.get("/api/cards/:id/events", (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT id FROM cards WHERE id = ?").get(id);
    if (!card) return c.text("Card not found", 404);
    const all = ["1", "true"].includes(c.req.query("all") ?? "");
    const last = c.req.query("last");
    if (last !== undefined && (!/^\d+$/.test(last) || Number(last) < 1)) {
      return c.text("last must be a positive integer", 400);
    }
    // ?last=N: only the newest N entries (still oldest first).
    const events = (
      db
        .query(
          `SELECT ${EVENT_COLUMNS} FROM card_events
           WHERE card_id = ? ${all ? "" : "AND kind = 'note'"} ORDER BY id ${last ? "DESC LIMIT ?" : ""}`,
        )
        .all(...(last ? [id, Math.min(Number(last), 1e9)] : [id])) as EventRow[]
    );
    if (last) events.reverse();
    return c.json(events);
  });

  app.post("/api/cards/:id/events", async (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT id FROM cards WHERE id = ?").get(id);
    if (!card) return c.text("Card not found", 404);
    const text = optString(await jsonBody(c), "text");
    if (text === undefined || !text.trim()) return c.text("Entry text is required", 400);
    const event = addEvent(db, id, "note", text.trim(), actorOf(db, c));
    return c.json(event, 201);
  });

  // Manual entries can be edited by anyone; the entry keeps its author and
  // creation time and gets `edited_at`/`edited_by`, so the change stays visible.
  app.patch("/api/cards/:id/events/:eventId", async (c) => {
    const id = Number(c.req.param("id"));
    const eventId = Number(c.req.param("eventId"));
    const event = db
      .query(`SELECT ${EVENT_COLUMNS} FROM card_events WHERE id = ? AND card_id = ?`)
      .get(eventId, id) as EventRow | undefined;
    if (!event) return c.text("Entry not found", 404);
    if (event.kind !== "note") return c.text("Automatic events cannot be edited", 409);
    const text = optString(await jsonBody(c), "text");
    if (text === undefined || !text.trim()) return c.text("Entry text is required", 400);
    if (text.trim() === event.text) return c.json(event);
    const editor = actorOf(db, c);
    db.query(
      `UPDATE card_events SET text = ?, edited_at = ${NOW_ISO}, edited_by_kind = ?, edited_by = ?, edited_session = ?,
         edited_on_behalf_of = ? WHERE id = ?`,
    ).run(text.trim(), editor.kind, editor.name, editor.session, editor.onBehalfOf, eventId);
    return c.json(db.query(`SELECT ${EVENT_COLUMNS} FROM card_events WHERE id = ?`).get(eventId));
  });

  app.delete("/api/cards/:id/events/:eventId", (c) => {
    const id = Number(c.req.param("id"));
    const eventId = Number(c.req.param("eventId"));
    const event = db
      .query("SELECT kind FROM card_events WHERE id = ? AND card_id = ?")
      .get(eventId, id) as { kind: EventKind } | undefined;
    if (!event) return c.text("Entry not found", 404);
    if (event.kind !== "note") return c.text("Automatic events cannot be deleted", 409);
    db.query("DELETE FROM card_events WHERE id = ?").run(eventId);
    return c.json({ ok: true });
  });
}
