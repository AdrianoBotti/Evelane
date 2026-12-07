import { Database } from "bun:sqlite";
import { Context } from "hono";
import { CardRow, ColumnRow, EVENT_COLUMNS, EventKind, EventRow, NOW_ISO } from "../db/rows";
import { Creator } from "../filter";
import { Actor, ActorKind } from "../journal";
import { PALETTE_SLOTS, PaletteOverrides, slotColor, TAG_SLOTS } from "../palette";
import { optIdList } from "./body";

export function addEvent(db: Database, cardId: number, kind: EventKind, text: string, actor: Actor): EventRow {
  const info = db
    .query(
      "INSERT INTO card_events (card_id, kind, text, author_kind, author, session, on_behalf_of) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(cardId, kind, text, actor.kind, actor.name, actor.session, actor.onBehalfOf);
  return db
    .query(`SELECT ${EVENT_COLUMNS} FROM card_events WHERE id = ?`)
    .get(Number(info.lastInsertRowid)) as EventRow;
}

export function columnTitle(db: Database, boardId: number, colId: string): string {
  const row = db
    .query("SELECT title FROM columns WHERE board_id = ? AND id = ?")
    .get(boardId, colId) as { title: string } | undefined;
  return row?.title ?? colId;
}

export function tagNames(db: Database, ids: number[]): string[] {
  return ids.map((id) => {
    const row = db.query("SELECT name FROM tags WHERE id = ?").get(id) as { name: string } | undefined;
    return row?.name ?? `#${id}`;
  });
}

// ?compact=1 on a card write leaves the notes out of the response (the caller
// just sent them, or does not need them back).
export function compactCard<T extends { notes: string }>(c: Context, card: T): Omit<T, "notes"> | T {
  if (!["1", "true"].includes(c.req.query("compact") ?? "")) return card;
  const { notes: _notes, ...rest } = card;
  return rest;
}

// A column as the API shows it.
export function columnOut(col: Pick<ColumnRow, "id" | "title" | "position" | "color" | "width" | "minified">) {
  return { id: col.id, title: col.title, position: col.position, color: col.color, width: col.width, minified: col.minified === 1 };
}

export function boardColumns(db: Database, boardId: number): ColumnRow[] {
  return db
    .query(
      "SELECT id, board_id, title, position, color, width, minified FROM columns WHERE board_id = ? ORDER BY position, id",
    )
    .all(boardId) as ColumnRow[];
}

export function firstColumnId(db: Database, boardId: number): string {
  const row = db
    .query("SELECT id FROM columns WHERE board_id = ? ORDER BY position, id LIMIT 1")
    .get(boardId) as { id: string } | undefined;
  return row?.id ?? "backlog";
}

// Next position at the end of a column. Archived cards keep their old position
// but are not on the board, so they never count.
export function endOfColumn(db: Database, boardId: number, colId: string): number {
  const { max } = db
    .query(
      "SELECT COALESCE(MAX(position), -1) AS max FROM cards WHERE board_id = ? AND column_id = ? AND archived_at IS NULL",
    )
    .get(boardId, colId) as { max: number };
  return max + 1;
}

// A position strictly between two neighbours' (either may be missing: the
// start or end of the column), or null when the gap has run out.
export function positionBetween(prev: number | undefined, next: number | undefined): number | null {
  if (prev === undefined && next === undefined) return 0;
  if (prev === undefined) return Math.ceil(next! - 1);
  if (next === undefined) return Math.floor(prev) + 1;
  const mid = (prev + next) / 2;
  return mid > prev && mid < next ? mid : null;
}

export function archiveCard(db: Database, card: CardRow, actor: Actor) {
  db.query(`UPDATE cards SET archived_at = ${NOW_ISO}, updated_at = datetime('now') WHERE id = ?`).run(card.id);
  addEvent(db, card.id, "archived", `Archived from ${columnTitle(db, card.board_id, card.column_id)}`, actor);
}

// Puts an archived card back at the end of its column.
export function restoreCard(db: Database, card: CardRow, actor: Actor) {
  db.query(
    "UPDATE cards SET archived_at = NULL, position = ?, updated_at = datetime('now') WHERE id = ?",
  ).run(endOfColumn(db, card.board_id, card.column_id), card.id);
  addEvent(db, card.id, "restored", `Restored to ${columnTitle(db, card.board_id, card.column_id)}`, actor);
}

export function cardTagIds(db: Database, cardId: number): number[] {
  return (
    db.query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id").all(cardId) as {
      tag_id: number;
    }[]
  ).map((r) => r.tag_id);
}

export function boardFilters(
  db: Database,
  boardId: number,
): { with: number[]; without: number[]; created_by: string | null } {
  const rows = db
    .query("SELECT tag_id, mode FROM board_filters WHERE board_id = ? ORDER BY tag_id")
    .all(boardId) as { tag_id: number; mode: "with" | "without" }[];
  const creator = db.query("SELECT created_by FROM board_creator_filter WHERE board_id = ?").get(boardId) as {
    created_by: string;
  } | null;
  return {
    with: rows.filter((r) => r.mode === "with").map((r) => r.tag_id),
    without: rows.filter((r) => r.mode === "without").map((r) => r.tag_id),
    created_by: creator?.created_by ?? null,
  };
}

// Who created each card: its first created or split log event; cards whose
// log has none (from before the log) are left out.
export function cardCreators(db: Database, cardIds: number[]): Map<number, Creator> {
  const map = new Map<number, Creator>();
  if (cardIds.length === 0) return map;
  const rows = db
    .query(
      `SELECT card_id, author_kind, author, on_behalf_of FROM card_events WHERE id IN (
         SELECT MIN(id) FROM card_events WHERE kind IN ('created', 'split')
           AND card_id IN (SELECT value FROM json_each(?)) GROUP BY card_id)`,
    )
    .all(JSON.stringify(cardIds)) as { card_id: number; author_kind: ActorKind; author: string | null; on_behalf_of: string | null }[];
  for (const r of rows) map.set(r.card_id, { kind: r.author_kind, name: r.author, on_behalf_of: r.on_behalf_of });
  return map;
}

export function newColumnId(existing: ColumnRow[]): string {
  const used = new Set(existing.map((c) => c.id));
  let n = 0;
  let id: string;
  do {
    id = `col${n === 0 ? "" : n}`;
    n++;
  } while (used.has(id));
  return id;
}
export interface TagRow {
  id: number;
  board_id: number;
  name: string;
  color: string;
}

// The color a new tag or column gets when none is sent: one of the board's
// tag colors, picked by its name.
export function paletteColor(name: string, overrides: PaletteOverrides = {}): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return slotColor(overrides, TAG_SLOTS[h % TAG_SLOTS.length]);
}

// A board's palette as stored: the slots it changed. Anything unreadable
// counts as the defaults.
export function boardPalette(db: Database, boardId: number): PaletteOverrides {
  const row = db.query("SELECT palette FROM boards WHERE id = ?").get(boardId) as { palette: string } | null;
  return parsePalette(row?.palette);
}

export function parsePalette(stored: string | undefined): PaletteOverrides {
  try {
    const value = JSON.parse(stored ?? "{}") as Record<string, unknown>;
    const out: PaletteOverrides = {};
    for (const slot of PALETTE_SLOTS) {
      const v = value?.[slot];
      if (typeof v === "string" && isHexColor(v)) out[slot] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function isHexColor(s: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(s);
}

// Tag ids (from optIdList) that are all tags of the board, or null.
export function validateTagIds(db: Database, boardId: number, ids: number[]): number[] | null {
  for (const id of ids) {
    const tag = db.query("SELECT id FROM tags WHERE id = ? AND board_id = ?").get(id, boardId);
    if (!tag) return null;
  }
  return ids;
}

export function columnExists(db: Database, boardId: number, colId: string): boolean {
  return db.query("SELECT 1 FROM columns WHERE board_id = ? AND id = ?").get(boardId, colId) !== null;
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
