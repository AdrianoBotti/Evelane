// The change journal: every write request to the API becomes a changeset, a
// list of row changes (before and after, as JSON) that SQLite triggers record
// on the board tables. Reverting a changeset puts each row back as it was,
// which is what undo, redo and the History panel's Revert do. A revert is
// itself a changeset, so reverting it again is a redo.
//
// Triggers are TEMP (per connection) and only record while a changeset is
// open (a row in temp.journal_ctx), so seeding, migrations and snapshot
// restores are never journaled.
import type { Database } from "bun:sqlite";
import { MAX_CHANGESETS_PER_BOARD } from "./limits";

// Who made a change: a person or an agent, by name (null for an agent that
// didn't say which it is), the agent's session, and the person an agent acted
// for on their instruction.
export type ActorKind = "human" | "agent";
export interface Actor {
  kind: ActorKind;
  name: string | null;
  // The agent's X-Evelane-Session, to tell one agent's changes from another's.
  session: string | null;
  onBehalfOf: string | null;
}
export type ChangesetKind = "change" | "undo" | "redo";
export interface ChangesetRow {
  id: number;
  board_id: number | null;
  at: string;
  author_kind: ActorKind;
  author: string | null;
  session: string | null;
  on_behalf_of: string | null;
  kind: ChangesetKind;
  summary: string;
  // The changeset this one reverted (undo and redo), and the one that
  // reverted this one; null when there is none.
  reverts: number | null;
  reverted_by: number | null;
}

// Changesets older than this are dropped, and so are a board's beyond its
// newest MAX_CHANGESETS_PER_BOARD; snapshots cover what is older.
export const JOURNAL_RETENTION_DAYS = 30;

type Row = Record<string, unknown>;
interface TableSpec {
  name: string;
  columns: string[];
  key: string[];
  // Columns an update records besides the ones it changed, so a change can be
  // put in words (card number, title, column) without the row's other, maybe
  // large, columns. Inserts and deletes record every column.
  context: string[];
  // Columns that other changes rewrite as a side effect (positions renumbered,
  // updated_at): a difference there is no conflict, and a revert puts them
  // back only if they are unchanged since.
  soft: string[];
  // Columns a revert never puts back on an existing row (card numbers are
  // never reused, so a board's counter only grows).
  keep: string[];
  // A table whose rows are restored best effort, never a conflict: the saved
  // filter, which changes without being journaled.
  loose: boolean;
}

const EVENT_COLUMNS = [
  "id",
  "card_id",
  "kind",
  "text",
  "author_kind",
  "author",
  "session",
  "on_behalf_of",
  "created_at",
  "edited_at",
  "edited_by_kind",
  "edited_by",
  "edited_session",
  "edited_on_behalf_of",
];

// Parents before children: the order rows are put back in.
const TABLES: TableSpec[] = [
  { name: "boards", columns: ["id", "name", "created_at", "next_card_number", "palette", "theme_id"], key: ["id"], context: ["name"], soft: [], keep: ["next_card_number"], loose: false },
  { name: "themes", columns: ["id", "board_id", "name", "colors", "palette", "base", "created_at"], key: ["id"], context: ["board_id", "name"], soft: [], keep: [], loose: false },
  { name: "columns", columns: ["id", "board_id", "title", "position", "color", "width"], key: ["board_id", "id"], context: ["title"], soft: ["position"], keep: [], loose: false },
  { name: "tags", columns: ["id", "board_id", "name", "color"], key: ["id"], context: ["board_id", "name"], soft: [], keep: [], loose: false },
  {
    name: "cards",
    columns: ["id", "board_id", "number", "column_id", "position", "title", "notes", "archived_at", "created_at", "updated_at"],
    key: ["id"],
    context: ["board_id", "number", "column_id", "title"],
    soft: ["position", "updated_at"],
    keep: [],
    loose: false,
  },
  { name: "card_tags", columns: ["card_id", "tag_id"], key: ["card_id", "tag_id"], context: [], soft: [], keep: [], loose: false },
  { name: "board_filters", columns: ["board_id", "tag_id", "mode"], key: ["board_id", "tag_id"], context: ["mode"], soft: [], keep: [], loose: true },
  { name: "board_creator_filter", columns: ["board_id", "created_by"], key: ["board_id"], context: [], soft: [], keep: [], loose: true },
  { name: "card_events", columns: EVENT_COLUMNS, key: ["id"], context: ["card_id", "kind"], soft: [], keep: [], loose: false },
];
const SPEC = new Map(TABLES.map((t) => [t.name, t]));

// View settings the journal leaves out on purpose: minifying a column or a
// card is how the board looks, not a change of its content, so it stays out of
// undo and History (and a toggle alone makes no changeset).
const UNJOURNALED: Record<string, string[]> = { columns: ["minified"], cards: ["display"] };

// The columns the triggers record, per table, and the ones they leave out on
// purpose: a test compares them with the schema, so a column added later
// can't silently escape the journal.
export function journaledColumns(): Record<string, string[]> {
  return Object.fromEntries(TABLES.map((t) => [t.name, [...t.columns]]));
}
export function unjournaledColumns(): Record<string, string[]> {
  return Object.fromEntries(Object.entries(UNJOURNALED).map(([t, cols]) => [t, [...cols]]));
}

const CHANGESET_COLUMNS =
  "id, board_id, at, author_kind, author, session, on_behalf_of, kind, summary, reverts, reverted_by";

// The journal's own tables (changesets, changes) are in the schema, src/db/schema.ts.

// The per-connection part: the open changeset and the triggers.
export function installJournalTriggers(db: Database) {
  db.exec("CREATE TEMP TABLE IF NOT EXISTS journal_ctx (changeset_id INTEGER NOT NULL)");
  for (const t of TABLES) {
    const obj = (p: string) => `json_object(${t.columns.map((c) => `'${c}', ${p}.${c}`).join(", ")})`;
    // An update records its key, its context and the columns it changed.
    const always = new Set([...t.key, ...t.context]);
    const part = (p: string) =>
      `(SELECT json_group_object(k, v) FROM (${t.columns
        .map((c) =>
          always.has(c)
            ? `SELECT '${c}' AS k, ${p}.${c} AS v`
            : `SELECT '${c}', ${p}.${c} WHERE OLD.${c} IS NOT NEW.${c}`,
        )
        .join(" UNION ALL ")}))`;
    const key = (p: string) => `json_array(${t.key.map((c) => `${p}.${c}`).join(", ")})`;
    const open = "EXISTS (SELECT 1 FROM journal_ctx)";
    const record = (keyOf: string, before: string, after: string) =>
      `INSERT INTO changes (changeset_id, tbl, row_key, before, after)
       SELECT changeset_id, '${t.name}', ${keyOf}, ${before}, ${after} FROM journal_ctx;`;
    const changed = t.columns.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
    db.exec(`
      CREATE TEMP TRIGGER IF NOT EXISTS journal_${t.name}_insert AFTER INSERT ON ${t.name} WHEN ${open}
      BEGIN ${record(key("NEW"), "NULL", obj("NEW"))} END;
      CREATE TEMP TRIGGER IF NOT EXISTS journal_${t.name}_update AFTER UPDATE ON ${t.name} WHEN ${open} AND (${changed})
      BEGIN ${record(key("OLD"), part("OLD"), part("NEW"))} END;
      CREATE TEMP TRIGGER IF NOT EXISTS journal_${t.name}_delete AFTER DELETE ON ${t.name} WHEN ${open}
      BEGIN ${record(key("OLD"), obj("OLD"), "NULL")} END;
    `);
  }
}

// Opens a changeset: writes from now on are recorded into it.
export function beginChangeset(db: Database, actor: Actor): number {
  const { id } = db
    .query("INSERT INTO changesets (author_kind, author, on_behalf_of, session) VALUES (?, ?, ?, ?) RETURNING id")
    .get(actor.kind, actor.name, actor.onBehalfOf, actor.session) as { id: number };
  db.exec("DELETE FROM journal_ctx");
  db.query("INSERT INTO journal_ctx (changeset_id) VALUES (?)").run(id);
  return id;
}

// Closes the changeset: drops it if nothing changed, otherwise fills in its
// board and summary. Returns its id, or null if it was dropped.
export function endChangeset(db: Database, id: number): number | null {
  db.exec("DELETE FROM journal_ctx");
  const cs = db.query("SELECT board_id, summary, reverts FROM changesets WHERE id = ?").get(id) as
    | { board_id: number | null; summary: string; reverts: number | null }
    | undefined;
  if (!cs) return null;
  const changes = collapse(db, id);
  if (changes.length === 0 && cs.reverts === null) {
    db.query("DELETE FROM changesets WHERE id = ?").run(id);
    return null;
  }
  const boardId = cs.board_id ?? boardOf(db, changes);
  let subject: string | null = null;
  if (!cs.summary) {
    try {
      subject = summarize(db, changes);
    } catch {
      subject = "Changed the board"; // the change is kept even if it can't be put in words
    }
  }
  db.query(
    `UPDATE changesets SET board_id = ?, subject = COALESCE(?, subject), summary = COALESCE(?, summary) WHERE id = ?`,
  ).run(boardId, subject, subject, id);
  db.query(`DELETE FROM changesets WHERE at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)`).run(
    `-${JOURNAL_RETENTION_DAYS} days`,
  );
  if (boardId !== null) {
    db.query(
      `DELETE FROM changesets WHERE board_id = ?1 AND id <= (
         SELECT id FROM changesets WHERE board_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)`,
    ).run(boardId, MAX_CHANGESETS_PER_BOARD);
  }
  return id;
}

export function getChangeset(db: Database, id: number): ChangesetRow | null {
  return (db.query(`SELECT ${CHANGESET_COLUMNS} FROM changesets WHERE id = ?`).get(id) as ChangesetRow | null) ?? null;
}

// A board's changesets, newest first; `before` pages back.
export function listChangesets(db: Database, boardId: number, limit: number, before: number | null): ChangesetRow[] {
  return db
    .query(
      `SELECT ${CHANGESET_COLUMNS} FROM changesets
       WHERE board_id = ? AND id < ? AND (summary != '' OR reverts IS NOT NULL) ORDER BY id DESC LIMIT ?`,
    )
    .all(boardId, before ?? Number.MAX_SAFE_INTEGER, limit) as ChangesetRow[];
}

// The caller's own changes: a person's are every person's (one person per
// server, whatever name they went by), an agent's those of its session.
const ACTOR_MATCH = "author_kind = ? AND (author_kind = 'human' OR session IS ?)";

// What undo reverts: the actor's latest change (or redo) on the board that is
// not reverted yet. `below` is the changeset of the undo request itself.
export function undoTarget(db: Database, boardId: number, actor: Actor, below: number): number | null {
  const row = db
    .query(
      `SELECT id FROM changesets WHERE board_id = ? AND id < ? AND ${ACTOR_MATCH}
       AND kind IN ('change', 'redo') AND reverted_by IS NULL ORDER BY id DESC LIMIT 1`,
    )
    .get(boardId, below, actor.kind, actor.session) as { id: number } | null;
  return row?.id ?? null;
}

// What redo reverts: the actor's latest undo on the board not reverted yet,
// unless the actor has made a new change since (which ends the redo chain).
export function redoTarget(db: Database, boardId: number, actor: Actor, below: number): number | null {
  const row = db
    .query(
      `SELECT id FROM changesets WHERE board_id = ?1 AND id < ?2
       AND author_kind = ?3 AND (author_kind = 'human' OR session IS ?4)
       AND kind = 'undo' AND reverted_by IS NULL
       AND id > COALESCE((SELECT MAX(id) FROM changesets WHERE board_id = ?1 AND id < ?2
         AND author_kind = ?3 AND (author_kind = 'human' OR session IS ?4) AND kind = 'change'), 0)
       ORDER BY id DESC LIMIT 1`,
    )
    .get(boardId, below, actor.kind, actor.session) as { id: number } | null;
  return row?.id ?? null;
}

// Why a revert was refused; the message is shown to people as is.
export class JournalConflict extends Error {}

// Reverts changeset `targetId` inside the open changeset `currentId`, in one
// transaction: either every row goes back or nothing changes. `log` adds an
// automatic entry to a card's log. Throws JournalConflict when a row was
// changed since, or something it needs was deleted.
export function revertChangeset(
  db: Database,
  targetId: number,
  currentId: number,
  log: (cardId: number, kind: "undone" | "redone", text: string) => void,
): ChangesetRow {
  const target = db
    .query(`SELECT ${CHANGESET_COLUMNS}, subject FROM changesets WHERE id = ?`)
    .get(targetId) as (ChangesetRow & { subject: string }) | null;
  if (!target) throw new JournalConflict("Change not found");
  if (target.reverted_by !== null) {
    throw new JournalConflict(target.kind === "undo" ? "Already redone" : "Already undone");
  }
  const kind: ChangesetKind = target.kind === "undo" ? "redo" : "undo";
  const verb = kind === "undo" ? "Undo" : "Redo";
  const changes = collapse(db, targetId);

  db.transaction(() => {
    // 1. Every row must still be as the change left it.
    for (const ch of changes) {
      const spec = SPEC.get(ch.tbl)!;
      if (spec.loose || autoEventInsert(ch)) continue;
      const now = currentRow(db, spec, ch.key);
      // An update is checked on the columns it changed, so an edit to another
      // field of the same card since is no conflict; a row it added must be
      // untouched, since removing it would lose the edit.
      const cols =
        ch.after === null ? [] : ch.before === null ? hardColumns(spec) : changedColumns(spec, ch).filter((c) => isHard(spec, c));
      const changedSince =
        ch.after === null ? now !== null : now === null || cols.some((c) => !same(now[c], ch.after![c]));
      if (changedSince) {
        throw new JournalConflict(`Can't ${verb.toLowerCase()}: ${describe(db, changes, ch, now)} ${whatHappened(ch, now)} since${who(db, ch, targetId, currentId)}`);
      }
    }
    // 2. Put the rows back: remove what the change added (children first),
    // restore what it updated, and bring back what it deleted (parents first).
    try {
      const byTable = (rev: boolean) => {
        const order = rev ? [...TABLES].reverse() : TABLES;
        return order.flatMap((t) => changes.filter((ch) => ch.tbl === t.name));
      };
      for (const ch of byTable(true)) {
        if (ch.before !== null || autoEventInsert(ch)) continue;
        const spec = SPEC.get(ch.tbl)!;
        db.query(`DELETE FROM ${spec.name} WHERE ${keyWhere(spec)}`).run(...keyValues(ch.key));
      }
      for (const ch of changes) {
        if (ch.before === null || ch.after === null) continue;
        const spec = SPEC.get(ch.tbl)!;
        const now = currentRow(db, spec, ch.key);
        if (!now) continue; // a loose row gone since
        const set = changedColumns(spec, ch).filter((c) => {
          if (spec.keep.includes(c) || spec.key.includes(c)) return false;
          if (spec.soft.includes(c)) return same(now[c], ch.after![c]);
          return true;
        });
        if (set.length === 0) continue;
        db.query(`UPDATE ${spec.name} SET ${set.map((c) => `${c} = ?`).join(", ")} WHERE ${keyWhere(spec)}`).run(
          ...set.map((c) => sqlValue(ch.before![c])),
          ...keyValues(ch.key),
        );
      }
      for (const ch of byTable(false)) {
        if (ch.after !== null || ch.before === null) continue;
        const spec = SPEC.get(ch.tbl)!;
        db.query(
          `INSERT ${spec.loose ? "OR IGNORE " : ""}INTO ${spec.name} (${spec.columns.join(", ")}) VALUES (${spec.columns.map(() => "?").join(", ")})`,
        ).run(...spec.columns.map((c) => sqlValue(ch.before![c])));
      }
    } catch (err) {
      if (err instanceof JournalConflict) throw err;
      const code = (err as { code?: unknown }).code;
      if (code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
        throw new JournalConflict(`Can't ${verb.toLowerCase()}: something it needs was deleted since`);
      }
      if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
        throw new JournalConflict(`Can't ${verb.toLowerCase()}: something with the same name was created since`);
      }
      throw err;
    }
    // 3. Removing rows must not take along rows added since (a card's later
    // log entries, a board's later cards): those deletes cascade, and land in
    // the open changeset.
    const removed = new Set(changes.filter((ch) => ch.before === null).map((ch) => `${ch.tbl} ${ch.key}`));
    for (const ch of collapse(db, currentId)) {
      if (ch.after !== null || ch.before === null || removed.has(`${ch.tbl} ${ch.key}`)) continue;
      if (SPEC.get(ch.tbl)!.loose || (ch.tbl === "card_events" && ch.before.kind !== "note")) continue;
      throw new JournalConflict(`Can't ${verb.toLowerCase()}: ${describe(db, changes, ch, null)} was added since`);
    }
    // 4. Cards must land in a column that exists.
    for (const ch of changes) {
      if (ch.tbl !== "cards" || ch.before === null) continue;
      const card = db.query("SELECT board_id, column_id FROM cards WHERE id = ?").get(ch.before.id as number) as
        | { board_id: number; column_id: string }
        | null;
      if (!card) continue;
      const col = db.query("SELECT 1 FROM columns WHERE board_id = ? AND id = ?").get(card.board_id, card.column_id);
      if (!col) throw new JournalConflict(`Can't ${verb.toLowerCase()}: the column of ${cardLabel(ch.before)} was deleted since`);
    }
    renumber(db, changes);
    // 5. Each card it touched says so in its log; automatic events stay.
    const subject = target.subject || target.summary;
    for (const cardId of touchedCards(changes)) {
      if (db.query("SELECT 1 FROM cards WHERE id = ?").get(cardId)) {
        log(cardId, kind === "undo" ? "undone" : "redone", `${kind === "undo" ? "Undone" : "Redone"}: ${subject}`);
      }
    }
    db.query(
      "UPDATE changesets SET kind = ?, reverts = ?, subject = ?, summary = ?, board_id = ? WHERE id = ?",
    ).run(kind, targetId, subject, `${verb}: ${subject}`, target.board_id, currentId);
    db.query("UPDATE changesets SET reverted_by = ? WHERE id = ?").run(currentId, targetId);
  })();
  return getChangeset(db, currentId)!;
}

// ---------- Rows ----------

interface Change {
  tbl: string;
  key: string;
  before: Row | null;
  after: Row | null;
}

// One entry per row the changeset touched, in the order first touched: its
// state before the first change and after the last. Rows that ended as they
// began are left out.
function collapse(db: Database, changesetId: number): Change[] {
  const raw = db
    .query("SELECT tbl, row_key, before, after FROM changes WHERE changeset_id = ? ORDER BY id")
    .all(changesetId) as { tbl: string; row_key: string; before: string | null; after: string | null }[];
  const byRow = new Map<string, Change>();
  for (const r of raw) {
    const id = `${r.tbl} ${r.row_key}`;
    const before = r.before === null ? null : (JSON.parse(r.before) as Row);
    const after = r.after === null ? null : (JSON.parse(r.after) as Row);
    const seen = byRow.get(id);
    if (!seen) {
      byRow.set(id, { tbl: r.tbl, key: r.row_key, before, after });
      continue;
    }
    // An update records only the columns it changed (changesets from before
    // that recorded all of them): the row's state before is the earliest
    // value recorded of each column, after is the latest.
    if (before && seen.before) seen.before = { ...before, ...seen.before };
    seen.after = after && seen.after ? { ...seen.after, ...after } : after;
  }
  return [...byRow.values()].filter((ch) => {
    if (ch.before === null || ch.after === null) return ch.before !== ch.after;
    return SPEC.get(ch.tbl)!.columns.some((c) => !same(ch.before![c], ch.after![c]));
  });
}

function same(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null);
}

function isHard(spec: TableSpec, col: string): boolean {
  return !spec.soft.includes(col) && !spec.keep.includes(col);
}

function hardColumns(spec: TableSpec): string[] {
  return spec.columns.filter((c) => isHard(spec, c));
}

function changedColumns(spec: TableSpec, ch: Change): string[] {
  return spec.columns.filter((c) => !same(ch.before![c], ch.after![c]));
}

// An automatic log entry added by the change: kept on revert, never a conflict.
function autoEventInsert(ch: Change): boolean {
  return ch.tbl === "card_events" && ch.before === null && ch.after?.kind !== "note";
}

function sqlValue(v: unknown): string | number | null {
  return v === undefined || v === null ? null : (v as string | number);
}

function keyWhere(spec: TableSpec): string {
  return spec.key.map((c) => `${c} = ?`).join(" AND ");
}

function keyValues(key: string): (string | number)[] {
  return JSON.parse(key) as (string | number)[];
}

function currentRow(db: Database, spec: TableSpec, key: string): Row | null {
  const row = db
    .query(
      `SELECT json_object(${spec.columns.map((c) => `'${c}', ${c}`).join(", ")}) AS j FROM ${spec.name} WHERE ${keyWhere(spec)}`,
    )
    .get(...keyValues(key)) as { j: string } | null;
  return row ? (JSON.parse(row.j) as Row) : null;
}

// Positions are only an order: close the gaps a revert leaves.
function renumber(db: Database, changes: Change[]) {
  const columns = new Set<string>();
  const boards = new Set<number>();
  for (const ch of changes) {
    for (const r of [ch.before, ch.after]) {
      if (!r) continue;
      if (ch.tbl === "cards") columns.add(JSON.stringify([r.board_id, r.column_id]));
      if (ch.tbl === "columns") boards.add(r.board_id as number);
    }
  }
  const setCard = db.query("UPDATE cards SET position = ? WHERE id = ? AND position IS NOT ?");
  for (const c of columns) {
    const [boardId, columnId] = JSON.parse(c) as [number, string];
    const ids = db
      .query("SELECT id, position FROM cards WHERE board_id = ? AND column_id = ? AND archived_at IS NULL ORDER BY position, id")
      .all(boardId, columnId) as { id: number; position: number }[];
    ids.forEach((r, i) => setCard.run(i, r.id, i));
  }
  const setColumn = db.query("UPDATE columns SET position = ? WHERE board_id = ? AND id = ? AND position IS NOT ?");
  for (const boardId of boards) {
    const ids = db.query("SELECT id FROM columns WHERE board_id = ? ORDER BY position, id").all(boardId) as { id: string }[];
    ids.forEach((r, i) => setColumn.run(i, boardId, r.id, i));
  }
}

function touchedCards(changes: Change[]): number[] {
  const ids = new Set<number>();
  for (const ch of changes) {
    const r = ch.after ?? ch.before!;
    if (ch.tbl === "cards") ids.add(r.id as number);
    if (ch.tbl === "card_tags") ids.add(r.card_id as number);
    if (ch.tbl === "card_events" && r.kind === "note") ids.add(r.card_id as number);
  }
  return [...ids].sort((a, b) => a - b);
}

// The cards a changeset touched, when it touched nothing else (the change feed
// tells UIs which cards to re-read); null when other rows changed too: columns,
// tags, boards (a board's card counter alone doesn't count), filters.
export function cardsOfChangeset(db: Database, changesetId: number): number[] | null {
  const ids = new Set<number>();
  for (const ch of collapse(db, changesetId)) {
    const r = ch.after ?? ch.before!;
    if (ch.tbl === "cards") ids.add(r.id as number);
    else if (ch.tbl === "card_tags" || ch.tbl === "card_events") ids.add(r.card_id as number);
    else if (
      ch.tbl === "boards" &&
      ch.before &&
      ch.after &&
      SPEC.get("boards")!.columns.every((c) => c === "next_card_number" || same(ch.before![c], ch.after![c]))
    ) {
      continue;
    } else return null;
  }
  return [...ids].sort((a, b) => a - b);
}

// ---------- Words ----------

function boardOf(db: Database, changes: Change[]): number | null {
  for (const ch of changes) {
    const r = ch.after ?? ch.before!;
    if (ch.tbl === "boards") return r.id as number;
    if (typeof r.board_id === "number") return r.board_id;
  }
  for (const ch of changes) {
    const r = ch.after ?? ch.before!;
    if (typeof r.card_id === "number") {
      const card = cardRow(db, changes, r.card_id);
      if (card) return card.board_id as number;
    }
  }
  return null;
}

// A card as the changeset saw it, or as it is now.
function cardRow(db: Database, changes: Change[], id: number): Row | null {
  const ch = changes.find((c) => c.tbl === "cards" && (c.after ?? c.before)!.id === id);
  if (ch) return (ch.after ?? ch.before)!;
  return (db.query("SELECT id, board_id, number, title FROM cards WHERE id = ?").get(id) as Row | null) ?? null;
}

function cardLabel(card: Row | null): string {
  return card ? `#${card.number} "${card.title}"` : "a deleted card";
}

function columnName(db: Database, changes: Change[], boardId: unknown, id: unknown): string {
  const ch = changes.find((c) => c.tbl === "columns" && (c.after ?? c.before)!.id === id && (c.after ?? c.before)!.board_id === boardId);
  if (ch) return String((ch.after ?? ch.before)!.title);
  const row = db.query("SELECT title FROM columns WHERE board_id = ? AND id = ?").get(boardId as number, id as string) as
    | { title: string }
    | null;
  return row?.title ?? String(id);
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// What a changeset did, in a few words.
function summarize(db: Database, changes: Change[]): string {
  const of = (tbl: string) => changes.filter((ch) => ch.tbl === tbl);
  const added = (list: Change[]) => list.filter((ch) => ch.before === null);
  const deleted = (list: Change[]) => list.filter((ch) => ch.after === null);
  const updated = (list: Change[]) => list.filter((ch) => ch.before !== null && ch.after !== null);
  const diff = (ch: Change, col: string) => !same(ch.before![col], ch.after![col]);

  const boards = of("boards");
  if (added(boards).length) return `Created board "${added(boards)[0].after!.name}"`;
  if (deleted(boards).length) return `Deleted board "${deleted(boards)[0].before!.name}"`;
  const renamedBoard = updated(boards).find((ch) => diff(ch, "name"));
  if (renamedBoard) return `Renamed the board to "${renamedBoard.after!.name}"`;
  const repainted = updated(boards).find((ch) => diff(ch, "palette"));
  if (repainted) return repainted.after!.palette === "{}" ? "Reset the board's palette" : "Changed the board's palette";

  const themes = of("themes");
  if (added(themes).length) return `Added theme "${added(themes)[0].after!.name}"`;
  if (deleted(themes).length) return `Deleted theme "${deleted(themes)[0].before!.name}"`;
  for (const ch of updated(themes)) {
    if (diff(ch, "name")) return `Renamed theme "${ch.before!.name}" to "${ch.after!.name}"`;
    if (diff(ch, "colors")) return `Changed the colors of theme "${ch.after!.name}"`;
    if (diff(ch, "palette") || diff(ch, "base")) return `Changed the palette of theme "${ch.after!.name}"`;
  }
  const switched = updated(boards).find((ch) => diff(ch, "theme_id"));
  if (switched) {
    const id = switched.after!.theme_id;
    if (id === null) return "Set the board's theme to Default";
    const row = db.query("SELECT name FROM themes WHERE id = ?").get(id as number) as { name: string } | null;
    return row ? `Set the board's theme to "${row.name}"` : "Changed the board's theme";
  }

  const columns = of("columns");
  if (added(columns).length) return `Added column "${added(columns)[0].after!.title}"`;
  if (deleted(columns).length) return `Deleted column "${deleted(columns)[0].before!.title}"`;
  for (const ch of updated(columns)) {
    if (diff(ch, "title")) return `Renamed column "${ch.before!.title}" to "${ch.after!.title}"`;
    if (diff(ch, "color")) return `Changed the color of column "${ch.after!.title}"`;
  }
  const resized = updated(columns).filter((ch) => diff(ch, "width"));
  if (resized.length === 1) return `Resized column "${resized[0].after!.title}"`;
  if (resized.length === 2) return `Resized columns "${resized[0].after!.title}" and "${resized[1].after!.title}"`;
  if (resized.length > 2) return `Resized ${resized.length} columns`;

  const events = of("card_events");
  const split = added(events).find((ch) => ch.after!.kind === "split");
  if (split) {
    const from = /#\d+/.exec(String(split.after!.text))?.[0] ?? "a card";
    return `Split ${from} into ${count(added(of("cards")).length, "card")}`;
  }
  const cards = of("cards");
  if (deleted(cards).length === 1) return `Deleted ${cardLabel(deleted(cards)[0].before)}`;
  if (deleted(cards).length > 1) return `Deleted ${count(deleted(cards).length, "card")}`;
  if (added(cards).length === 1) return `Created ${cardLabel(added(cards)[0].after)}`;
  if (added(cards).length > 1) return `Created ${count(added(cards).length, "card")}`;

  const tags = of("tags");
  if (added(tags).length) return `Added tag "${added(tags)[0].after!.name}"`;
  if (deleted(tags).length) return `Deleted tag "${deleted(tags)[0].before!.name}"`;
  for (const ch of updated(tags)) {
    if (diff(ch, "name")) return `Renamed tag "${ch.before!.name}" to "${ch.after!.name}"`;
    if (diff(ch, "color")) return `Changed the color of tag "${ch.after!.name}"`;
  }

  // Card edits, ignoring cards whose position was only renumbered.
  const edits = updated(cards)
    .map((ch) => {
      const what: string[] = [];
      if (diff(ch, "archived_at")) what.push(ch.after!.archived_at ? "archived" : "restored");
      else if (diff(ch, "column_id")) what.push("moved");
      if (diff(ch, "title")) what.push("renamed");
      if (diff(ch, "notes")) what.push("notes");
      return { ch, what };
    })
    .filter((e) => e.what.length > 0);
  const tagged = new Set(of("card_tags").map((ch) => (ch.after ?? ch.before)!.card_id as number));
  for (const e of edits) tagged.delete(e.ch.after!.id as number);
  if (edits.length > 1) {
    const kinds = new Set(edits.map((e) => e.what.join()));
    if (kinds.size === 1 && edits[0].what.length === 1 && edits[0].what[0] === "archived") return `Archived ${count(edits.length, "card")}`;
    if (kinds.size === 1 && edits[0].what.length === 1 && edits[0].what[0] === "restored") return `Restored ${count(edits.length, "card")}`;
    return `Changed ${count(edits.length, "card")}`;
  }
  if (edits.length === 1) {
    const { ch, what } = edits[0];
    const label = cardLabel(ch.after);
    if (what.length > 1 || tagged.size > 0 || of("card_tags").length > 0) {
      return what.length === 1 && what[0] === "moved" && of("card_tags").length === 0
        ? `Moved ${label} to ${columnName(db, changes, ch.after!.board_id, ch.after!.column_id)}`
        : `Edited ${label}`;
    }
    if (what[0] === "archived") return `Archived ${label}`;
    if (what[0] === "restored") return `Restored ${label}`;
    if (what[0] === "moved") return `Moved ${label} to ${columnName(db, changes, ch.after!.board_id, ch.after!.column_id)}`;
    if (what[0] === "renamed") return `Renamed #${ch.after!.number} to "${ch.after!.title}"`;
    return `Edited the notes of ${label}`;
  }
  if (tagged.size === 1) return `Changed the tags of ${cardLabel(cardRow(db, changes, [...tagged][0]))}`;
  if (tagged.size > 1) return `Changed the tags of ${count(tagged.size, "card")}`;

  const notes = events.filter((ch) => (ch.after ?? ch.before)!.kind === "note");
  if (notes.length) {
    const ch = notes[0];
    const card = cardLabel(cardRow(db, changes, (ch.after ?? ch.before)!.card_id as number));
    if (ch.before === null) return `Added a log entry to ${card}`;
    if (ch.after === null) return `Deleted a log entry from ${card}`;
    return `Edited a log entry on ${card}`;
  }

  // Only positions changed: a reorder. The moved card is the one stamped.
  const moved = updated(cards).find((ch) => diff(ch, "updated_at")) ?? updated(cards)[0];
  if (moved) return `Reordered ${cardLabel(moved.after)}`;
  if (updated(columns).length) return "Reordered the columns";
  return "Changed the board";
}

// The row a conflict is about, for the message.
function describe(db: Database, changes: Change[], ch: Change, now: Row | null): string {
  const r = (now ?? ch.after ?? ch.before)!;
  switch (ch.tbl) {
    case "boards":
      return `board "${r.name}"`;
    case "themes":
      return `theme "${r.name}"`;
    case "columns":
      return `column "${r.title}"`;
    case "tags":
      return `tag "${r.name}"`;
    case "cards":
      return `card ${cardLabel(r)}`;
    case "card_tags":
      return `a tag of card ${cardLabel(cardRow(db, changes, r.card_id as number))}`;
    case "card_events":
      return `a log entry of card ${cardLabel(cardRow(db, changes, r.card_id as number))}`;
    default:
      return "the board's filter";
  }
}

function whatHappened(ch: Change, now: Row | null): string {
  if (ch.after === null) return "was added back";
  if (now === null) return "was deleted";
  return "was changed";
}

// "claude-code/opus, for Adriano": how a person reads an actor. An agent that
// didn't name itself is "Agent".
export function actorLabel(kind: ActorKind, name: string | null, onBehalfOf: string | null): string {
  const who = name ?? (kind === "agent" ? "Agent" : "You");
  return onBehalfOf ? `${who}, for ${onBehalfOf}` : who;
}

// ", by Agent: Moved #12 to Done": the latest change to the row after the target.
function who(db: Database, ch: Change, targetId: number, currentId: number): string {
  const row = db
    .query(
      `SELECT cs.author_kind, cs.author, cs.on_behalf_of, cs.summary FROM changes c JOIN changesets cs ON cs.id = c.changeset_id
       WHERE c.tbl = ? AND c.row_key = ? AND c.changeset_id > ? AND c.changeset_id != ? ORDER BY c.id DESC LIMIT 1`,
    )
    .get(ch.tbl, ch.key, targetId, currentId) as
    | { author_kind: ActorKind; author: string | null; on_behalf_of: string | null; summary: string }
    | null;
  if (!row) return "";
  return ` (by ${actorLabel(row.author_kind, row.author, row.on_behalf_of)}: ${row.summary})`;
}
