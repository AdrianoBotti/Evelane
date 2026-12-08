import { Database } from "bun:sqlite";
import { unlinkSync } from "node:fs";
import { addEvent } from "../http/helpers";
import { Actor } from "../journal";
import { SnapshotInfo } from "../snapshots";
import { createDb } from "./create";
import { NewerDatabaseError } from "./migrations";
import { BoardRow, EVENT_COLUMNS } from "./rows";

// "2026-12-06 09:15 UTC", for log entries.
export function utcMinute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

// Replaces one board (columns, tags, themes, cards, card tags, filters, log) with its
// copy in a snapshot; other boards and the request stats are untouched. A
// board deleted since the snapshot comes back with its id. `copy` is a copy of
// the snapshot's file, which this migrates (a snapshot may predate the
// current schema), reads and deletes. Returns the board, or an error.
export function restoreBoardFrom(
  db: Database,
  snapshot: SnapshotInfo,
  copy: string,
  boardId: number,
  actor: Actor,
): BoardRow | { error: string; status: 409 } {
  let attached = false;
  try {
    try {
      createDb(copy).close();
    } catch (err) {
      if (err instanceof NewerDatabaseError) {
        return { error: "The snapshot was taken by a newer Evelane than this one", status: 409 };
      }
      throw err;
    }
    db.query("ATTACH DATABASE ? AS snap").run(copy);
    attached = true;
    // Ids are never reused, so the board's rows can only collide with another
    // board's after the whole database was restored to an older copy.
    const { taken } = db
      .query(
        `SELECT
           (SELECT COUNT(*) FROM snap.cards s JOIN main.cards m ON m.id = s.id
             WHERE s.board_id = ?1 AND m.board_id != ?1)
         + (SELECT COUNT(*) FROM snap.tags s JOIN main.tags m ON m.id = s.id
             WHERE s.board_id = ?1 AND m.board_id != ?1)
         + (SELECT COUNT(*) FROM snap.themes s JOIN main.themes m ON m.id = s.id
             WHERE s.board_id = ?1 AND m.board_id != ?1)
         + (SELECT COUNT(*) FROM snap.card_events s JOIN snap.cards sc ON sc.id = s.card_id
             JOIN main.card_events m ON m.id = s.id JOIN main.cards mc ON mc.id = m.card_id
             WHERE sc.board_id = ?1 AND mc.board_id != ?1) AS taken`,
      )
      .get(boardId) as { taken: number };
    if (taken > 0) return { error: "The snapshot's ids are now used by another board", status: 409 };
    const board = db.query("SELECT id, name, next_card_number, palette, theme_id FROM snap.boards WHERE id = ?").get(boardId) as BoardRow & {
      next_card_number: number;
      palette: string;
      theme_id: number | null;
    };
    db.transaction(() => {
      db.query("DELETE FROM main.cards WHERE board_id = ?").run(boardId);
      db.query("DELETE FROM main.tags WHERE board_id = ?").run(boardId);
      db.query("DELETE FROM main.themes WHERE board_id = ?").run(boardId);
      db.query("DELETE FROM main.columns WHERE board_id = ?").run(boardId);
      db.query("DELETE FROM main.board_filters WHERE board_id = ?").run(boardId);
      // Card numbers are never reused: keep the higher of the two counters.
      const updated = db
        .query(
          "UPDATE main.boards SET name = ?, palette = ?, theme_id = ?, next_card_number = MAX(next_card_number, ?) WHERE id = ?",
        )
        .run(board.name, board.palette, board.theme_id, board.next_card_number, boardId);
      if (updated.changes === 0) {
        db.query(
          `INSERT INTO main.boards (id, name, created_at, next_card_number, palette, theme_id)
           SELECT id, name, created_at, next_card_number, palette, theme_id FROM snap.boards WHERE id = ?`,
        ).run(boardId);
      }
      db.query(
        `INSERT INTO main.themes (id, board_id, name, colors, palette, base, created_at)
         SELECT id, board_id, name, colors, palette, base, created_at FROM snap.themes WHERE board_id = ?`,
      ).run(boardId);
      db.query(
        `INSERT INTO main.columns (id, board_id, title, position, color, width, minified)
         SELECT id, board_id, title, position, color, width, minified FROM snap.columns WHERE board_id = ?`,
      ).run(boardId);
      db.query(
        "INSERT INTO main.tags (id, board_id, name, color) SELECT id, board_id, name, color FROM snap.tags WHERE board_id = ?",
      ).run(boardId);
      db.query(
        `INSERT INTO main.cards (id, board_id, number, column_id, position, title, notes, archived_at, created_at, updated_at, display)
         SELECT id, board_id, number, column_id, position, title, notes, archived_at, created_at, updated_at, display
         FROM snap.cards WHERE board_id = ?`,
      ).run(boardId);
      db.query(
        `INSERT INTO main.card_tags (card_id, tag_id)
         SELECT ct.card_id, ct.tag_id FROM snap.card_tags ct JOIN snap.cards c ON c.id = ct.card_id WHERE c.board_id = ?`,
      ).run(boardId);
      db.query(
        "INSERT INTO main.board_filters (board_id, tag_id, mode) SELECT board_id, tag_id, mode FROM snap.board_filters WHERE board_id = ?",
      ).run(boardId);
      db.query("DELETE FROM main.board_creator_filter WHERE board_id = ?").run(boardId);
      db.query(
        "INSERT INTO main.board_creator_filter (board_id, created_by) SELECT board_id, created_by FROM snap.board_creator_filter WHERE board_id = ?",
      ).run(boardId);
      db.query(
        `INSERT INTO main.card_events (${EVENT_COLUMNS})
         SELECT ${EVENT_COLUMNS.split(", ").map((c) => `e.${c}`).join(", ")}
         FROM snap.card_events e JOIN snap.cards c ON c.id = e.card_id WHERE c.board_id = ?`,
      ).run(boardId);
      // Each card's log says who restored the board, and to when.
      const text = `Board restored to the snapshot of ${utcMinute(snapshot.created_at)}`;
      const cardIds = db.query("SELECT id FROM main.cards WHERE board_id = ? ORDER BY id").all(boardId) as { id: number }[];
      for (const { id } of cardIds) addEvent(db, id, "snapshot_restored", text, actor);
    })();
    return { id: boardId, name: board.name };
  } finally {
    if (attached) db.exec("DETACH DATABASE snap");
    for (const f of [copy, `${copy}-wal`, `${copy}-shm`]) {
      try {
        unlinkSync(f);
      } catch {
        // not there
      }
    }
  }
}
