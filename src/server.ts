import { Hono, type Context } from "hono";
import { serveStatic } from "hono/bun";
import { streamSSE } from "hono/streaming";
import { matchedRoutes } from "hono/route";
import { Database } from "bun:sqlite";
import { appendFileSync, copyFileSync, existsSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { MAX_TAGS_PER_CARD } from "./limits";
import { FilterError, compileFilter, parseCreatedBy, textMatches, type Creator } from "./filter";
import { foldText } from "./text";
import { BadRequest, jsonBody, optBool, optIdList, optInt, optString, optStringList } from "./http/body";
import { requestGuard } from "./http/guard";
import { TAG_PALETTE } from "./palette";
import { DEFAULT_COLUMNS } from "./db/schema";
import { NewerDatabaseError, SCHEMA_VERSION, migrate } from "./db/migrations";
import { VERSION } from "./version";
import {
  SNAPSHOT_INTERVAL_MS,
  backupSnapshot,
  backupDirClash,
  checkBackupDir,
  latestSnapshotId,
  listSnapshots,
  snapshotFile,
  snapshotInfo,
  takeSnapshot,
  type SnapshotAttempt,
  type SnapshotInfo,
  type SnapshotReason,
} from "./snapshots";
import {
  JournalConflict,
  beginChangeset,
  endChangeset,
  getChangeset,
  installJournalTriggers,
  listChangesets,
  redoTarget,
  revertChangeset,
  undoTarget,
  type Actor,
  type ActorKind,
} from "./journal";
import { PERSON_NAME_MAX, getSettings, setSettings } from "./settings";

interface BoardRow {
  id: number;
  name: string;
}
interface ColumnRow {
  id: string;
  board_id: number;
  title: string;
  position: number;
  color: string;
}
interface CardRow {
  id: number;
  board_id: number;
  // The card's number on its board (#1, #2...), shown to people. Never reused.
  number: number;
  column_id: string;
  position: number;
  title: string;
  notes: string;
  // UTC ISO 8601 when the card was archived; null while it is on the board.
  archived_at: string | null;
}

// A card's log: manual entries (kind "note") written by people or agents, and
// automatic events recorded by the server when a card changes.
type EventKind =
  | "note"
  | "created"
  | "moved"
  | "title"
  | "notes"
  | "tags"
  | "split"
  | "archived"
  | "restored"
  | "snapshot_restored"
  | "undone"
  | "redone";
interface EventRow {
  id: number;
  card_id: number;
  kind: EventKind;
  text: string;
  // Who: a person or an agent, by name (null for an agent that didn't name
  // itself), the agent's session, and the person an agent acted for.
  author_kind: ActorKind;
  author: string | null;
  session: string | null;
  on_behalf_of: string | null;
  created_at: string;
  // When and by whom a manual entry's text was last changed; null if never
  // edited (edited_by_kind is null for edits made before it was recorded).
  edited_at: string | null;
  edited_by_kind: ActorKind | null;
  edited_by: string | null;
  edited_session: string | null;
  edited_on_behalf_of: string | null;
}

const EVENT_COLUMNS =
  "id, card_id, kind, text, author_kind, author, session, on_behalf_of, created_at, " +
  "edited_at, edited_by_kind, edited_by, edited_session, edited_on_behalf_of";
const NOW_ISO = "strftime('%Y-%m-%dT%H:%M:%SZ', 'now')";

// The web UI identifies itself with this header; any other client is an agent.
export const CLIENT_HEADER = "X-Evelane-Client";
// An agent sends `X-Evelane-On-Behalf: user` when the user told it to make
// the change (e.g. "approved, move it to Done"); the log names the person by
// the person_name setting. The server still decides the author, so an agent
// can't pose as the person; the web UI's own changes ignore it.
export const ON_BEHALF_HEADER = "X-Evelane-On-Behalf";
// Headers an agent sends so its changes and requests can be told apart: an id
// for its conversation, and which tool/model it is (its name in the log).
export const SESSION_HEADER = "X-Evelane-Session";
export const AGENT_HEADER = "X-Evelane-Agent";
// Every write that changed something answers with the id of its changeset
// (see src/journal.ts), which POST /api/changesets/:id/revert takes.
export const CHANGESET_HEADER = "X-Evelane-Changeset";
const STATS_LABEL_MAX = 100;
const CHANGES_PING_MS = 5000;

function isOnBehalfOfUser(header: string | undefined): boolean {
  return header?.trim().toLowerCase() === "user";
}

function badOnBehalf(header: string | undefined): boolean {
  return header !== undefined && !isOnBehalfOfUser(header);
}

function isWebClient(c: Context): boolean {
  return c.req.header(CLIENT_HEADER)?.trim().toLowerCase() === "web";
}

// Who is making the request: the web UI is the person, by the person_name
// setting; any other client is an agent, named by its X-Evelane-Agent and told
// apart from other agents by its X-Evelane-Session.
function actorOf(db: Database, c: Context): Actor {
  if (isWebClient(c)) return { kind: "human", name: getSettings(db).person_name, session: null, onBehalfOf: null };
  const forUser = isOnBehalfOfUser(c.req.header(ON_BEHALF_HEADER));
  return {
    kind: "agent",
    name: statsLabel(c.req.header(AGENT_HEADER)),
    session: statsLabel(c.req.header(SESSION_HEADER)),
    onBehalfOf: forUser ? getSettings(db).person_name : null,
  };
}

// Writes that are not journaled: request stats, snapshots (they have their own
// undo), app settings and the saved filter, which stay out of the undo stack.
function isJournaled(method: string, path: string): boolean {
  if (isStatsPath(path) || path === "/api/snapshots" || path.startsWith("/api/snapshots/")) return false;
  if (path === "/api/settings") return false;
  return !(method === "PUT" && /^\/api\/boards\/\d+\/filters$/.test(path));
}

function isStatsPath(path: string): boolean {
  return path === "/api/stats" || path.startsWith("/api/stats/");
}

// A stats header value: trimmed and capped; empty or missing is null.
function statsLabel(value: string | undefined): string | null {
  const v = value?.trim().slice(0, STATS_LABEL_MAX);
  return v ? v : null;
}

// The board and card a request is about, read from its path.
function requestTarget(db: Database, path: string): { boardId: number | null; cardId: number | null } {
  const m = /^\/api\/(boards|cards|tags)\/(\d+)(?:\/|$)/.exec(path);
  if (!m) return { boardId: null, cardId: null };
  const id = Number(m[2]);
  if (m[1] === "boards") return { boardId: id, cardId: null };
  const table = m[1] === "cards" ? "cards" : "tags";
  const row = db.query(`SELECT board_id FROM ${table} WHERE id = ?`).get(id) as { board_id: number } | undefined;
  return { boardId: row?.board_id ?? null, cardId: m[1] === "cards" ? id : null };
}

// Dimensions /api/stats/summary can group by, and the SQL for each.
const STATS_GROUPS: Record<string, string> = {
  route: "route",
  method: "method",
  session: "session",
  agent: "agent",
  user_agent: "user_agent",
  board: "board_id",
  card: "card_id",
  status: "status",
  on_behalf: "on_behalf",
  day: "substr(at, 1, 10)",
  hour: "substr(at, 1, 13)",
};

// est_tokens is a rough estimate: bytes sent plus bytes received, over 4.
const STATS_METRICS = `COUNT(*) AS calls,
  COALESCE(SUM(status >= 400), 0) AS errors,
  COALESCE(SUM(req_bytes), 0) AS req_bytes,
  COALESCE(SUM(res_bytes), 0) AS res_bytes,
  CAST(ROUND(COALESCE(SUM(req_bytes + res_bytes), 0) / 4.0) AS INTEGER) AS est_tokens,
  CAST(ROUND(COALESCE(AVG(res_bytes), 0)) AS INTEGER) AS avg_res_bytes,
  COALESCE(MAX(res_bytes), 0) AS max_res_bytes,
  CAST(ROUND(COALESCE(AVG(duration_ms), 0)) AS INTEGER) AS avg_ms,
  MIN(at) AS first_at,
  MAX(at) AS last_at`;

// An ISO 8601 time as stored in api_requests.at, or null if it doesn't parse.
function isoTime(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value)) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function whereSql(where: string[]): string {
  return where.length ? `WHERE ${where.join(" AND ")}` : "";
}

// The filters both stats reads take; an error message if one is invalid.
function statsFilter(c: Context): { where: string[]; args: (string | number)[] } | string {
  const where: string[] = [];
  const args: (string | number)[] = [];
  for (const [param, op] of [
    ["since", ">="],
    ["until", "<"],
  ] as const) {
    const value = c.req.query(param);
    if (value === undefined) continue;
    const at = isoTime(value);
    if (!at) return `${param} must be an ISO 8601 time`;
    where.push(`at ${op} ?`);
    args.push(at);
  }
  for (const param of ["session", "agent", "route"] as const) {
    const value = c.req.query(param);
    if (value === undefined) continue;
    where.push(`${param} = ?`);
    args.push(param === "route" ? value : value.trim().slice(0, STATS_LABEL_MAX)); // as stored
  }
  const method = c.req.query("method");
  if (method !== undefined) {
    where.push("method = ?");
    args.push(method.toUpperCase());
  }
  for (const [param, column] of [
    ["board", "board_id"],
    ["card", "card_id"],
    ["status", "status"],
  ] as const) {
    const value = c.req.query(param);
    if (value === undefined) continue;
    if (!/^\d+$/.test(value)) return `${param} must be a number`;
    where.push(`${column} = ?`);
    args.push(Number(value));
  }
  const errors = c.req.query("errors");
  if (errors !== undefined) {
    if (errors !== "0" && errors !== "1") return "errors must be 0 or 1";
    where.push(errors === "1" ? "status >= 400" : "status < 400");
  }
  return { where, args };
}

function addEvent(db: Database, cardId: number, kind: EventKind, text: string, actor: Actor): EventRow {
  const info = db
    .query(
      "INSERT INTO card_events (card_id, kind, text, author_kind, author, session, on_behalf_of) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(cardId, kind, text, actor.kind, actor.name, actor.session, actor.onBehalfOf);
  return db
    .query(`SELECT ${EVENT_COLUMNS} FROM card_events WHERE id = ?`)
    .get(Number(info.lastInsertRowid)) as EventRow;
}

function columnTitle(db: Database, boardId: number, colId: string): string {
  const row = db
    .query("SELECT title FROM columns WHERE board_id = ? AND id = ?")
    .get(boardId, colId) as { title: string } | undefined;
  return row?.title ?? colId;
}

function tagNames(db: Database, ids: number[]): string[] {
  return ids.map((id) => {
    const row = db.query("SELECT name FROM tags WHERE id = ?").get(id) as { name: string } | undefined;
    return row?.name ?? `#${id}`;
  });
}

// ?compact=1 on a card write leaves the notes out of the response (the caller
// just sent them, or does not need them back).
function compactCard<T extends { notes: string }>(c: Context, card: T): Omit<T, "notes"> | T {
  if (!["1", "true"].includes(c.req.query("compact") ?? "")) return card;
  const { notes: _notes, ...rest } = card;
  return rest;
}

function boardColumns(db: Database, boardId: number): ColumnRow[] {
  return db
    .query(
      "SELECT id, board_id, title, position, color FROM columns WHERE board_id = ? ORDER BY position, id",
    )
    .all(boardId) as ColumnRow[];
}

function firstColumnId(db: Database, boardId: number): string {
  const row = db
    .query("SELECT id FROM columns WHERE board_id = ? ORDER BY position, id LIMIT 1")
    .get(boardId) as { id: string } | undefined;
  return row?.id ?? "backlog";
}

// Next position at the end of a column. Archived cards keep their old position
// but are not on the board, so they never count.
function endOfColumn(db: Database, boardId: number, colId: string): number {
  const { max } = db
    .query(
      "SELECT COALESCE(MAX(position), -1) AS max FROM cards WHERE board_id = ? AND column_id = ? AND archived_at IS NULL",
    )
    .get(boardId, colId) as { max: number };
  return max + 1;
}

function archiveCard(db: Database, card: CardRow, actor: Actor) {
  db.query(`UPDATE cards SET archived_at = ${NOW_ISO}, updated_at = datetime('now') WHERE id = ?`).run(card.id);
  addEvent(db, card.id, "archived", `Archived from ${columnTitle(db, card.board_id, card.column_id)}`, actor);
}

// Puts an archived card back at the end of its column.
function restoreCard(db: Database, card: CardRow, actor: Actor) {
  db.query(
    "UPDATE cards SET archived_at = NULL, position = ?, updated_at = datetime('now') WHERE id = ?",
  ).run(endOfColumn(db, card.board_id, card.column_id), card.id);
  addEvent(db, card.id, "restored", `Restored to ${columnTitle(db, card.board_id, card.column_id)}`, actor);
}

function cardTagIds(db: Database, cardId: number): number[] {
  return (
    db.query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id").all(cardId) as {
      tag_id: number;
    }[]
  ).map((r) => r.tag_id);
}

function boardFilters(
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
function cardCreators(db: Database, cardIds: number[]): Map<number, Creator> {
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

function newColumnId(existing: ColumnRow[]): string {
  const used = new Set(existing.map((c) => c.id));
  let n = 0;
  let id: string;
  do {
    id = `col${n === 0 ? "" : n}`;
    n++;
  } while (used.has(id));
  return id;
}
interface TagRow {
  id: number;
  board_id: number;
  name: string;
  color: string;
}

// The open changeset of a journaled write, for routes that revert.
type AppEnv = { Variables: { changeset: number } };

export interface StaticAssets {
  html: string;
  css: string;
  js: string;
  favicon: string;
}

function paletteColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return TAG_PALETTE[h % TAG_PALETTE.length];
}

function isHexColor(s: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(s);
}

// Tag ids (from optIdList) that are all tags of the board, or null.
function validateTagIds(db: Database, boardId: number, ids: number[]): number[] | null {
  for (const id of ids) {
    const tag = db.query("SELECT id FROM tags WHERE id = ? AND board_id = ?").get(id, boardId);
    if (!tag) return null;
  }
  return ids;
}

function columnExists(db: Database, boardId: number, colId: string): boolean {
  return db.query("SELECT 1 FROM columns WHERE board_id = ? AND id = ?").get(boardId, colId) !== null;
}

// Takes the board's next card number. Call inside the transaction that inserts the card.
function takeCardNumber(db: Database, boardId: number): number {
  const { n } = db
    .query("UPDATE boards SET next_card_number = next_card_number + 1 WHERE id = ? RETURNING next_card_number - 1 AS n")
    .get(boardId) as { n: number };
  return n;
}

// Opens the database and brings its schema up to date (src/db/migrations.ts).
// Throws NewerDatabaseError, without changing anything, for a database written
// by a newer Evelane.
export function createDb(path: string): Database {
  const db = new Database(path, { create: true });
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    installJournalTriggers(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

export function seed(db: Database) {
  const { n } = db.query("SELECT COUNT(*) AS n FROM boards").get() as { n: number };
  if (n > 0) return;

  const examples: { column: string; title: string; notes: string }[] = [
    { column: "done", title: "Welcome to Kanban", notes: "Click a card to edit its title and notes." },
    { column: "doing", title: "Drag cards between columns", notes: "Click and drag a card to move it." },
    { column: "todo", title: "Filter with tags", notes: "Click a tag to show or hide matching cards." },
    { column: "backlog", title: "Add your first card", notes: "Use the + button at the top of a column." },
  ];

  const info = db.query("INSERT INTO boards (name) VALUES (?)").run("Example Board");
  const boardId = Number(info.lastInsertRowid);
  const insertColumn = db.query(
    "INSERT INTO columns (id, board_id, title, position, color) VALUES (?, ?, ?, ?, ?)",
  );
  DEFAULT_COLUMNS.forEach((col, i) => insertColumn.run(col.id, boardId, col.title, i, col.color));
  const insert = db.query(
    "INSERT INTO cards (board_id, number, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    examples.forEach((e) => insert.run(boardId, takeCardNumber(db, boardId), e.column, 0, e.title, e.notes));
  })();
}

// "2026-12-06 09:15 UTC", for log entries.
function utcMinute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

// Replaces one board (columns, tags, cards, card tags, filters, log) with its
// copy in a snapshot; other boards and the request stats are untouched. A
// board deleted since the snapshot comes back with its id. `copy` is a copy of
// the snapshot's file, which this migrates (a snapshot may predate the
// current schema), reads and deletes. Returns the board, or an error.
function restoreBoardFrom(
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
         + (SELECT COUNT(*) FROM snap.card_events s JOIN snap.cards sc ON sc.id = s.card_id
             JOIN main.card_events m ON m.id = s.id JOIN main.cards mc ON mc.id = m.card_id
             WHERE sc.board_id = ?1 AND mc.board_id != ?1) AS taken`,
      )
      .get(boardId) as { taken: number };
    if (taken > 0) return { error: "The snapshot's ids are now used by another board", status: 409 };
    const board = db.query("SELECT id, name, next_card_number FROM snap.boards WHERE id = ?").get(boardId) as BoardRow & {
      next_card_number: number;
    };
    db.transaction(() => {
      db.query("DELETE FROM main.cards WHERE board_id = ?").run(boardId);
      db.query("DELETE FROM main.tags WHERE board_id = ?").run(boardId);
      db.query("DELETE FROM main.columns WHERE board_id = ?").run(boardId);
      db.query("DELETE FROM main.board_filters WHERE board_id = ?").run(boardId);
      // Card numbers are never reused: keep the higher of the two counters.
      const updated = db
        .query("UPDATE main.boards SET name = ?, next_card_number = MAX(next_card_number, ?) WHERE id = ?")
        .run(board.name, board.next_card_number, boardId);
      if (updated.changes === 0) {
        db.query(
          `INSERT INTO main.boards (id, name, created_at, next_card_number)
           SELECT id, name, created_at, next_card_number FROM snap.boards WHERE id = ?`,
        ).run(boardId);
      }
      db.query(
        `INSERT INTO main.columns (id, board_id, title, position, color)
         SELECT id, board_id, title, position, color FROM snap.columns WHERE board_id = ?`,
      ).run(boardId);
      db.query(
        "INSERT INTO main.tags (id, board_id, name, color) SELECT id, board_id, name, color FROM snap.tags WHERE board_id = ?",
      ).run(boardId);
      db.query(
        `INSERT INTO main.cards (id, board_id, number, column_id, position, title, notes, archived_at, created_at, updated_at)
         SELECT id, board_id, number, column_id, position, title, notes, archived_at, created_at, updated_at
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

// Writes timestamped lines to the console and the log file; without a file it
// is silent (tests).
// The log file is rotated by size: when a line would take it past
// LOG_MAX_BYTES it becomes evelane.log.1 (the previous .1 becomes .2, and so
// on), keeping LOG_KEEP old files.
export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_KEEP = 2;

function rotateLog(logFile: string, keep: number) {
  try {
    unlinkSync(`${logFile}.${keep}`);
  } catch {
    // none yet
  }
  for (let i = keep - 1; i >= 1; i--) {
    try {
      renameSync(`${logFile}.${i}`, `${logFile}.${i + 1}`);
    } catch {
      // none yet
    }
  }
  renameSync(logFile, `${logFile}.1`);
}

export function createLogger(
  logFile: string | null,
  opts: { maxBytes?: number; keep?: number } = {},
): (level: string, msg: string) => void {
  const { maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP } = opts;
  return (level, msg) => {
    if (!logFile) return;
    const line = `${new Date().toISOString()} [${level}] ${msg}\n`;
    console.log(line.trimEnd());
    try {
      // Sized on every line: the server and main.ts each have a logger on the file.
      let size = 0;
      try {
        size = statSync(logFile).size;
      } catch {
        // no file yet
      }
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) rotateLog(logFile, keep);
      appendFileSync(logFile, line);
    } catch {
      // ignore logging failures
    }
  };
}

// Request stats are kept this long; older rows are deleted at start and hourly.
export const STATS_RETENTION_DAYS = 90;

export function pruneRequestStats(db: Database, now = new Date()): number {
  const cutoff = new Date(now.getTime() - STATS_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return db.query("DELETE FROM api_requests WHERE at < ?").run(cutoff).changes;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createApp(
  db: Database,
  options: {
    seed?: boolean;
    logFile?: string;
    assets?: StaticAssets;
    // Where snapshots go; without it there are none (tests, mostly).
    snapshotDir?: string;
    // How often to check for changes to snapshot; an hour unless set (tests).
    snapshotIntervalMs?: number;
    // The address the server listens on (HOST), accepted in the Host header
    // besides the loopback names; see src/http/guard.ts.
    host?: string;
    // The data folder (src/datadir.ts), shown by GET /api/info.
    dataDir?: string;
    // The snapshot main.ts took (or failed to take) at start, if any.
    startSnapshot?: SnapshotAttempt | null;
    // Aborted when the server stops (src/main.ts): open change feeds end, so
    // the requests in flight can drain.
    signal?: AbortSignal;
  } = {},
): Hono<AppEnv> {
  if (options.seed !== false) seed(db);

  const { logFile = null, assets, snapshotDir } = options;
  const log = createLogger(logFile);

  const app = new Hono<AppEnv>();

  app.use(async (c, next) => {
    const start = performance.now();
    await next();
    const ms = Math.round(performance.now() - start);
    log("http", `${c.req.method} ${c.req.path} ${c.res.status} ${ms}ms`);
  });

  // Before everything else: requests from other websites never reach a route.
  app.use(requestGuard(options.host));

  // Request stats (see api_requests). Registered before the other /api
  // middleware so rejected requests (bad header, 404) are recorded too.
  const recordRequest = db.query(
    `INSERT INTO api_requests (at, session, agent, user_agent, method, route, path, query, board_id,
       card_id, on_behalf, status, req_bytes, res_bytes, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  app.use("/api/*", async (c, next) => {
    const path = c.req.path;
    if (isWebClient(c) || path === "/api/changes" || isStatsPath(path)) return next();
    const at = new Date().toISOString();
    const start = performance.now();
    // Resolve the board before the handler runs, so a deleted card still counts for its board.
    const target = requestTarget(db, path);
    const method = c.req.method;
    const reqBytes = method === "GET" || method === "HEAD" ? 0 : (await c.req.raw.clone().arrayBuffer()).byteLength;
    await next();
    // Stats are best-effort: a failure here must not fail a request that already ran.
    try {
      const durationMs = Math.round(performance.now() - start);
      const resBytes = (await c.res.clone().arrayBuffer()).byteLength;
      // The route the request was for, even when a middleware answered it first.
      const handler = matchedRoutes(c).findLast((r) => r.method !== "ALL" && !r.path.includes("*"));
      const route = handler?.path ?? "(no route)";
      recordRequest.run(
        at,
        statsLabel(c.req.header(SESSION_HEADER)),
        statsLabel(c.req.header(AGENT_HEADER)),
        statsLabel(c.req.header("User-Agent")),
        method,
        route,
        path,
        new URL(c.req.url).search.slice(1),
        target.boardId,
        target.cardId,
        isOnBehalfOfUser(c.req.header(ON_BEHALF_HEADER)) ? 1 : 0,
        c.res.status,
        reqBytes,
        resBytes,
        durationMs,
      );
    } catch (err) {
      log("error", `request stats not recorded: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  app.use("/api/*", async (c, next) => {
    if (badOnBehalf(c.req.header(ON_BEHALF_HEADER))) {
      return c.text(`${ON_BEHALF_HEADER} must be "user"`, 400);
    }
    await next();
  });

  // Change feed: every successful write bumps `version` and tells the open
  // streams, so a UI (or an agent) sees changes made by anyone else.
  let version = 0;
  const watchers = new Set<(v: number) => void>();
  // Stopping: wake every feed, which then sees the signal and ends.
  options.signal?.addEventListener("abort", () => {
    for (const notify of watchers) notify(version);
  });
  app.use("/api/*", async (c, next) => {
    await next();
    // Taking a snapshot changes no board.
    const path = c.req.path;
    if (c.req.method === "GET" || c.res.status >= 400 || isStatsPath(path) || path === "/api/snapshots") return;
    version++;
    for (const notify of watchers) notify(version);
  });

  // Change journal (see src/journal.ts). Writes run one at a time, so the
  // changeset that is open while a handler awaits is its own; each journaled
  // write that changed something becomes one changeset.
  let writeQueue: Promise<void> = Promise.resolve();
  app.use("/api/*", async (c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD") return next();
    const previous = writeQueue;
    let release!: () => void;
    writeQueue = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      if (!isJournaled(method, c.req.path)) return await next();
      const id = beginChangeset(db, actorOf(db, c));
      c.set("changeset", id);
      try {
        await next();
      } finally {
        // The write has committed: a journal failure is logged, never a 500.
        try {
          const kept = endChangeset(db, id);
          if (kept !== null) c.res.headers.set(CHANGESET_HEADER, String(kept));
        } catch (err) {
          log("error", `changeset ${id} not closed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      release();
    }
  });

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

  // ---------- Snapshots (see src/snapshots.ts) ----------

  let snapshotVersion = version; // the version the last snapshot holds
  // Copies a snapshot to the backup folder, if one is set; a failure is logged.
  const backup = (id: string) => {
    const backupDir = getSettings(db).backup_dir;
    if (!backupDir || !snapshotDir) return;
    try {
      backupSnapshot(snapshotDir, id, backupDir);
    } catch (err) {
      log("error", `backup of snapshot ${id} to ${backupDir} failed: ${errorText(err)}`);
    }
  };
  // The snapshot main.ts took at start, before the settings could be read.
  if (options.startSnapshot?.id) backup(options.startSnapshot.id);
  // The latest attempt, failed or not, starting with main.ts's at start.
  let lastAttempt: SnapshotAttempt | null = options.startSnapshot ?? null;
  const snapshot = (reason: SnapshotReason): SnapshotInfo => {
    let taken: SnapshotInfo;
    try {
      taken = takeSnapshot(db, snapshotDir!, reason);
    } catch (err) {
      lastAttempt = { at: new Date().toISOString(), reason, id: null, error: errorText(err) };
      throw err;
    }
    lastAttempt = { at: taken.created_at, reason, id: taken.id, error: null };
    snapshotVersion = version;
    log("info", `snapshot ${taken.id}`);
    backup(taken.id);
    return taken;
  };
  // Before a destructive operation: a failed snapshot is logged, and the
  // operation still runs.
  const snapshotBefore = (reason: SnapshotReason) => {
    if (!snapshotDir) return;
    try {
      snapshot(reason);
    } catch (err) {
      log("error", `snapshot before ${reason} failed: ${errorText(err)}`);
    }
  };
  // Hourly: a snapshot when something changed, and old request stats go.
  const hourly = () => {
    if (snapshotDir && version !== snapshotVersion) snapshotBefore("hourly");
    try {
      pruneRequestStats(db);
    } catch (err) {
      log("error", `pruning request stats failed: ${errorText(err)}`);
    }
  };
  hourly();
  const timer = setInterval(hourly, options.snapshotIntervalMs ?? SNAPSHOT_INTERVAL_MS);
  timer.unref?.();

  app.get("/api/snapshots", (c) =>
    c.json({ snapshots: snapshotDir ? listSnapshots(snapshotDir) : [], last_attempt: lastAttempt }),
  );

  // The running Evelane's version ("dev" unless built from a release tag) and
  // its database's schema version.
  app.get("/api/version", (c) => c.json({ version: VERSION, schema_version: SCHEMA_VERSION }));

  // Where this server keeps its data; null for what it doesn't have.
  app.get("/api/info", (c) =>
    c.json({
      data_dir: options.dataDir ?? null,
      snapshot_dir: snapshotDir ?? null,
      backup_dir: getSettings(db).backup_dir,
    }),
  );

  // ---------- App settings (src/settings.ts) ----------

  app.get("/api/settings", (c) => c.json(getSettings(db)));

  app.patch("/api/settings", async (c) => {
    const body = await jsonBody(c);
    const personName = optString(body, "person_name")?.trim();
    if (personName !== undefined && (personName === "" || personName.length > PERSON_NAME_MAX)) {
      return c.text(`person_name must be 1-${PERSON_NAME_MAX} characters`, 400);
    }
    // null turns the copies off; a folder must be absolute, writable, and not
    // the snapshot folder itself (each copy prunes the folder it lands in).
    let backupDir: string | null | undefined;
    if (body.backup_dir === null) backupDir = null;
    else {
      backupDir = optString(body, "backup_dir")?.trim();
      if (backupDir === "") backupDir = null;
    }
    if (backupDir) {
      if (!isAbsolute(backupDir)) return c.text("backup_dir must be an absolute path", 400);
      // Checked again once the folder exists, so links to it are followed.
      const clash = () => snapshotDir !== undefined && backupDirClash(backupDir!, snapshotDir);
      const clashText = "backup_dir must be outside the snapshots folder";
      if (clash()) return c.text(clashText, 400);
      const existed = existsSync(backupDir);
      try {
        checkBackupDir(backupDir);
        if (clash()) {
          if (!existed) rmdirSync(backupDir);
          return c.text(clashText, 400);
        }
        // The latest snapshot goes there now, so the folder is known to work.
        const latest = snapshotDir ? latestSnapshotId(snapshotDir) : null;
        if (latest) backupSnapshot(snapshotDir!, latest, backupDir);
      } catch (err) {
        return c.text(`backup_dir can't be used: ${errorText(err)}`, 400);
      }
    }
    setSettings(db, { person_name: personName, backup_dir: backupDir });
    if (backupDir !== undefined) log("info", backupDir ? `backup folder set to ${backupDir}` : "backup folder turned off");
    return c.json(getSettings(db));
  });

  app.post("/api/snapshots", (c) => {
    if (!snapshotDir) return c.text("Snapshots are not enabled on this server", 409);
    return c.json(snapshot("manual"), 201);
  });

  // Restores one board from a snapshot, after taking a snapshot of the
  // present, which the response returns so the restore can be undone.
  app.post("/api/snapshots/:id/restore", async (c) => {
    if (!snapshotDir) return c.text("Snapshots are not enabled on this server", 409);
    const id = c.req.param("id");
    const file = snapshotFile(snapshotDir, id);
    const from = file ? snapshotInfo(snapshotDir, id) : null;
    if (!file || !from) return c.text("Snapshot not found", 404);
    const board_id = (await jsonBody(c)).board_id;
    if (!Number.isInteger(board_id)) return c.text("board_id must be a board id", 400);
    if (!from.boards.some((b) => b.id === board_id)) return c.text("Board not found in this snapshot", 404);
    // Copied first: the snapshot taken next prunes old ones, maybe this one.
    const copy = join(snapshotDir, `.restore-${crypto.randomUUID()}.tmp`);
    copyFileSync(file, copy);
    let before: SnapshotInfo;
    try {
      before = snapshot("restore");
    } catch (err) {
      unlinkSync(copy);
      throw err;
    }
    let result: ReturnType<typeof restoreBoardFrom>;
    try {
      result = restoreBoardFrom(db, from, copy, board_id as number, actorOf(db, c));
    } catch (err) {
      // The transaction rolled back: the board is as it was.
      log("error", `restore of board ${board_id} from ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
      return c.text("The snapshot could not be restored; the board is unchanged", 500);
    }
    if ("error" in result) return c.text(result.error, result.status);
    log("info", `board ${result.id} restored from snapshot ${id}`);
    return c.json({ board: result, snapshot: before });
  });

  app.get("/api/changes", (c) =>
    streamSSE(c, async (stream) => {
      let wake: (() => void) | null = null;
      let latest = version;
      const notify = (v: number) => {
        latest = v;
        wake?.();
      };
      watchers.add(notify);
      stream.onAbort(() => {
        watchers.delete(notify);
        wake?.();
      });
      let sent = -1;
      try {
        while (!stream.aborted && !options.signal?.aborted) {
          if (latest !== sent) {
            sent = latest;
            await stream.writeSSE({ event: "change", data: JSON.stringify({ version: sent }) });
          } else {
            // A comment line keeps idle connections open (Bun drops them after 10 s).
            await stream.write(": ping\n\n");
          }
          // A change during the write above: send it now, not after the ping wait.
          if (latest !== sent || stream.aborted || options.signal?.aborted) continue;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, CHANGES_PING_MS);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = null;
        }
      } finally {
        watchers.delete(notify);
      }
    }),
  );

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
    const name = optString(await jsonBody(c), "name");
    if (!name || !name.trim()) return c.text("Board name is required", 400);
    db.query("UPDATE boards SET name = ? WHERE id = ?").run(name.trim(), id);
    return c.json({ id, name: name.trim() });
  });

  app.delete("/api/boards/:id", (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(id);
    if (!board) return c.text("Board not found", 404);
    snapshotBefore("delete-board");
    db.query("DELETE FROM boards WHERE id = ?").run(id);
    return c.json({ ok: true });
  });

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
            "SELECT id, board_id, number, column_id, position, title, notes FROM cards WHERE board_id = ? AND archived_at IS NULL",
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
      board,
      columns: columns.map(({ id: cid, title, position, color }) => ({ id: cid, title, position, color })),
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
        `SELECT id, board_id, number, column_id, position, title, notes, archived_at FROM cards
         WHERE board_id = ? AND archived_at IS NOT NULL ORDER BY archived_at DESC, id DESC`,
      )
      .all(id) as CardRow[];
    return c.json(cards.map((card) => ({ ...card, tag_ids: cardTagIds(db, card.id) })));
  });

  // Card search: compact rows (no notes) so agents can find a card without
  // reading the whole board or the whole archive. `filter` is an expression
  // (src/filter.ts); the other parameters AND with it.
  app.get("/api/boards/:id/cards", (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(id);
    if (!board) return c.text("Board not found", 404);
    const filterText = c.req.query("filter") ?? "";
    const tags = db.query("SELECT id, name FROM tags WHERE board_id = ?").all(id) as {
      id: number;
      name: string;
    }[];
    const columns = boardColumns(db, id);
    let compiled;
    try {
      compiled = compileFilter(filterText, { tags, columns });
    } catch (err) {
      if (err instanceof FilterError) return c.text(err.message, 400);
      throw err;
    }
    // archived: in the filter and the archived parameter would fight: refuse both.
    const archivedParam = c.req.query("archived");
    if (archivedParam !== undefined && compiled.mentionsArchived) {
      return c.text("Give archived either as a parameter or as archived: in filter, not both", 400);
    }
    const archived = archivedParam ?? (compiled.mentionsArchived ? "all" : "0");
    if (!["0", "1", "all"].includes(archived)) return c.text("archived must be 0, 1 or all", 400);
    const q = c.req.query("q")?.trim();
    const number = c.req.query("number");
    if (number !== undefined && !/^#?\d+$/.test(number)) return c.text("number must be a card number", 400);
    const column = c.req.query("column");
    const tagParams = c.req.queries("tag") ?? [];
    for (const tag of tagParams) if (!/^\d+$/.test(tag)) return c.text("tag must be a tag id", 400);
    const createdByParam = c.req.query("created_by");
    let createdBy: ReturnType<typeof parseCreatedBy> | null = null;
    try {
      if (createdByParam !== undefined) createdBy = parseCreatedBy(createdByParam.trim());
    } catch (err) {
      if (err instanceof FilterError) return c.text(err.message, 400);
      throw err;
    }

    // The plain parameters narrow in SQL; the filter and q run on what is left.
    const where = ["c.board_id = ?"];
    const args: (string | number)[] = [id];
    if (archived === "0") where.push("c.archived_at IS NULL");
    else if (archived === "1") where.push("c.archived_at IS NOT NULL");
    if (number !== undefined) {
      where.push("c.number = ?");
      args.push(Number(number.replace("#", "")));
    }
    if (column !== undefined) {
      where.push("c.column_id = ?");
      args.push(column);
    }
    for (const tag of tagParams) {
      where.push("EXISTS (SELECT 1 FROM card_tags ct WHERE ct.card_id = c.id AND ct.tag_id = ?)");
      args.push(Number(tag));
    }
    const needText = Boolean(q) || compiled.usesText;
    type Row = Pick<CardRow, "id" | "number" | "column_id" | "title" | "archived_at"> & { notes: string };
    const rows = db
      .query(
        `SELECT c.id, c.number, c.column_id, c.title, ${needText ? "c.notes" : "'' AS notes"}, c.archived_at
         FROM cards c
         LEFT JOIN columns col ON col.id = c.column_id AND col.board_id = c.board_id
         WHERE ${where.join(" AND ")} ORDER BY col.position, c.position, c.id`,
      )
      .all(...args) as Row[];
    const tagsOf = (list: { id: number }[]) => {
      const map = new Map<number, number[]>();
      if (list.length === 0) return map;
      const links = db
        .query(
          "SELECT card_id, tag_id FROM card_tags WHERE card_id IN (SELECT value FROM json_each(?)) ORDER BY card_id, tag_id",
        )
        .all(JSON.stringify(list.map((r) => r.id))) as { card_id: number; tag_id: number }[];
      for (const l of links) {
        const arr = map.get(l.card_id) ?? [];
        arr.push(l.tag_id);
        map.set(l.card_id, arr);
      }
      return map;
    };
    // one object per card, so its folded text is computed at most once
    const cardsIn = rows.map((r) => ({
      ...r,
      archived: r.archived_at !== null,
      tag_ids: [] as number[],
      creator: undefined as Creator | null | undefined,
    }));
    const foldedQ = q ? foldText(q) : "";
    let kept = foldedQ ? cardsIn.filter((r) => textMatches(r, foldedQ)) : cardsIn;
    let tagMap: Map<number, number[]> | undefined;
    if (compiled.usesTags) {
      tagMap = tagsOf(kept);
      for (const r of kept) r.tag_ids = tagMap.get(r.id) ?? [];
    }
    if (createdBy || compiled.usesCreator) {
      const creators = cardCreators(db, kept.map((r) => r.id));
      for (const r of kept) r.creator = creators.get(r.id) ?? null;
      if (createdBy) kept = kept.filter((r) => createdBy(r.creator));
    }
    kept = kept.filter((r) => compiled.test(r));
    tagMap = tagsOf(kept);
    return c.json(
      kept.map((r) => ({
        id: r.id,
        number: r.number,
        column_id: r.column_id,
        title: r.title,
        archived_at: r.archived_at,
        tag_ids: tagMap!.get(r.id) ?? [],
      })),
    );
  });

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

  app.post("/api/boards/:id/tags", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const name = optString(body, "name");
    const color = optString(body, "color");
    if (!name || !name.trim()) return c.text("Tag name is required", 400);
    const nextColor = color?.trim() ? color.trim() : paletteColor(name.trim());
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

  app.post("/api/boards/:id/cards", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const title = optString(body, "title");
    const notes = optString(body, "notes") ?? "";
    const column_id = optString(body, "column_id");
    const tag_ids = optIdList(body, "tag_ids") ?? [];
    if (!title || !title.trim()) return c.text("Card title is required", 400);
    if (column_id !== undefined && !columnExists(db, boardId, column_id)) return c.text("Column not found", 400);
    const column = column_id ?? firstColumnId(db, boardId);
    const tagIds = validateTagIds(db, boardId, tag_ids);
    if (tagIds === null) return c.text("Tag not found", 400);
    if (tagIds.length > MAX_TAGS_PER_CARD) return c.text(`A card can have at most ${MAX_TAGS_PER_CARD} tags`, 400);
    const actor = actorOf(db, c);
    const max = endOfColumn(db, boardId, column) - 1;
    const { id, number } = db.transaction(() => {
      const number = takeCardNumber(db, boardId);
      const info = db
        .query(
          "INSERT INTO cards (board_id, number, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(boardId, number, column, max + 1, title.trim(), notes);
      const id = Number(info.lastInsertRowid);
      const insertLink = db.query("INSERT INTO card_tags (card_id, tag_id) VALUES (?, ?)");
      for (const t of tagIds) insertLink.run(id, t);
      addEvent(db, id, "created", `Created in ${columnTitle(db, boardId, column)}`, actor);
      return { id, number };
    })();
    return c.json(
      compactCard(c, {
        id,
        board_id: boardId,
        number,
        column_id: column,
        position: max + 1,
        title: title.trim(),
        notes,
        archived_at: null,
        tag_ids: tagIds,
      }),
      201,
    );
  });

  app.patch("/api/cards/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow | undefined;
    if (!card) return c.text("Card not found", 404);

    const body = await jsonBody(c);
    const title = optString(body, "title");
    const notes = optString(body, "notes");
    const column_id = optString(body, "column_id");
    const tag_ids = optIdList(body, "tag_ids");
    const position = optInt(body, "position");
    const archived = optBool(body, "archived");
    if (column_id !== undefined && !columnExists(db, card.board_id, column_id)) {
      return c.text("Column not found", 400);
    }
    const wasArchived = card.archived_at !== null;
    const archiving = archived === true && !wasArchived;
    const restoring = archived === false && wasArchived;
    const moveRequested = column_id !== undefined || position !== undefined;
    if (moveRequested && (archiving || (wasArchived && !restoring))) {
      return c.text("An archived card cannot be moved; restore it first", 409);
    }

    const nextTitle = title?.trim() ?? card.title;
    if (!nextTitle) return c.text("Card title is required", 400);

    let nextTagIds: number[] | null = null;
    if (tag_ids !== undefined) {
      nextTagIds = validateTagIds(db, card.board_id, tag_ids);
      if (nextTagIds === null) return c.text("Tag not found", 400);
      if (nextTagIds.length > MAX_TAGS_PER_CARD) return c.text(`A card can have at most ${MAX_TAGS_PER_CARD} tags`, 400);
    }

    const targetColumn = column_id ?? card.column_id;
    // Restoring puts the card back on the board: into column_id if given,
    // otherwise its own column, at `position` or the end.
    const moving = moveRequested || restoring;
    const actor = actorOf(db, c);
    const nextNotes = notes ?? card.notes;
    const oldTagIds = (
      db.query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id").all(id) as {
        tag_id: number;
      }[]
    ).map((r) => r.tag_id);

    db.transaction(() => {
      if (moving) {
        // `position` is the 0-based index among the *other* cards in the target
        // column; the card is inserted there and the column is renumbered.
        const others = db
          .query(
            "SELECT id FROM cards WHERE board_id = ? AND column_id = ? AND id != ? AND archived_at IS NULL ORDER BY position, id",
          )
          .all(card.board_id, targetColumn, id) as { id: number }[];
        const idx = position === undefined ? others.length : Math.max(0, Math.min(position, others.length));
        others.splice(idx, 0, { id });
        const setPos = db.query("UPDATE cards SET position = ? WHERE id = ?");
        others.forEach((r, i) => setPos.run(i, r.id));
        if (targetColumn !== card.column_id && !restoring) {
          const oldOthers = db
            .query(
              "SELECT id FROM cards WHERE board_id = ? AND column_id = ? AND id != ? AND archived_at IS NULL ORDER BY position, id",
            )
            .all(card.board_id, card.column_id, id) as { id: number }[];
          oldOthers.forEach((r, i) => setPos.run(i, r.id));
        }
        db.query(
          "UPDATE cards SET column_id = ?, title = ?, notes = ?, updated_at = datetime('now') WHERE id = ?",
        ).run(targetColumn, nextTitle, nextNotes, id);
      } else {
        db.query(
          "UPDATE cards SET title = ?, notes = ?, updated_at = datetime('now') WHERE id = ?",
        ).run(nextTitle, nextNotes, id);
      }

      if (nextTagIds !== null) {
        db.query("DELETE FROM card_tags WHERE card_id = ?").run(id);
        const insertLink = db.query("INSERT INTO card_tags (card_id, tag_id) VALUES (?, ?)");
        for (const t of nextTagIds) insertLink.run(id, t);
      }

      if (archiving) archiveCard(db, card, actor);
      // Not restoreCard(): the move above has already placed the card, possibly
      // in another column or at a given position.
      if (restoring) {
        db.query("UPDATE cards SET archived_at = NULL WHERE id = ?").run(id);
        addEvent(db, id, "restored", `Restored to ${columnTitle(db, card.board_id, targetColumn)}`, actor);
      }

      // Log what changed. Reordering within a column is not logged, and edits
      // never record the old or new text.
      if (targetColumn !== card.column_id && !restoring) {
        const from = columnTitle(db, card.board_id, card.column_id);
        const to = columnTitle(db, card.board_id, targetColumn);
        addEvent(db, id, "moved", `Moved from ${from} to ${to}`, actor);
      }
      if (nextTitle !== card.title) addEvent(db, id, "title", "Title edited", actor);
      if (nextNotes !== card.notes) addEvent(db, id, "notes", "Notes edited", actor);
      if (nextTagIds !== null) {
        const added = nextTagIds.filter((t) => !oldTagIds.includes(t));
        const removed = oldTagIds.filter((t) => !nextTagIds!.includes(t));
        const parts: string[] = [];
        if (added.length > 0) parts.push(`added ${tagNames(db, added).join(", ")}`);
        if (removed.length > 0) parts.push(`removed ${tagNames(db, removed).join(", ")}`);
        if (parts.length > 0) addEvent(db, id, "tags", `Tags changed: ${parts.join("; ")}`, actor);
      }
    })();

    const tagRows = db
      .query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id")
      .all(id) as { tag_id: number }[];
    const updated = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow;
    return c.json(compactCard(c, { ...updated, tag_ids: tagRows.map((r) => r.tag_id) }));
  });

  app.post("/api/cards/:id/split", async (c) => {
    const id = Number(c.req.param("id"));
    const epic = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow | undefined;
    if (!epic) return c.text("Card not found", 404);
    if (epic.archived_at !== null) return c.text("An archived card cannot be split; restore it first", 409);

    const body = await jsonBody(c);
    const tasks = optStringList(body, "tasks");
    const column_id = optString(body, "column_id");
    // The epic stays by default: it is the plan its tasks came from.
    const delete_epic = optBool(body, "delete_epic") ?? false;

    const titles = (tasks ?? []).map((t) => t.trim()).filter(Boolean);
    if (titles.length === 0) return c.text("At least one task is required", 400);
    if (column_id !== undefined && !columnExists(db, epic.board_id, column_id)) {
      return c.text("Column not found", 400);
    }
    const column = column_id ?? epic.column_id;
    const actor = actorOf(db, c);

    const result = db.transaction(() => {
      const epicTags = db
        .query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id")
        .all(id) as { tag_id: number }[];
      let tagIds = epicTags.map((r) => r.tag_id);
      if (tagIds.length === 0) {
        const existing = db
          .query("SELECT id FROM tags WHERE board_id = ? AND name = ? COLLATE NOCASE")
          .get(epic.board_id, epic.title) as { id: number } | undefined;
        if (existing) {
          tagIds = [existing.id];
        } else {
          const info = db
            .query("INSERT INTO tags (board_id, name, color) VALUES (?, ?, ?)")
            .run(epic.board_id, epic.title, paletteColor(epic.title));
          tagIds = [Number(info.lastInsertRowid)];
        }
      }

      const max = endOfColumn(db, epic.board_id, column) - 1;
      const insert = db.query(
        "INSERT INTO cards (board_id, number, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?, '')",
      );
      const insertLink = db.query("INSERT INTO card_tags (card_id, tag_id) VALUES (?, ?)");
      const created = titles.map((t, i) => {
        const number = takeCardNumber(db, epic.board_id);
        const info = insert.run(epic.board_id, number, column, max + i + 1, t);
        const cid = Number(info.lastInsertRowid);
        for (const tagId of tagIds) insertLink.run(cid, tagId);
        addEvent(db, cid, "split", `Created by split from #${epic.number} (${epic.title})`, actor);
        return { id: cid, number, title: t };
      });

      if (delete_epic) db.query("DELETE FROM cards WHERE id = ?").run(id);
      const tags = tagIds.map((tid) =>
        db.query("SELECT id, name, color FROM tags WHERE id = ?").get(tid),
      );
      return { tags, tasks: created };
    })();

    return c.json(result, 201);
  });

  app.get("/api/cards/:id", (c) => {
    const card = db
      .query(
        "SELECT id, board_id, number, column_id, position, title, notes, archived_at FROM cards WHERE id = ?",
      )
      .get(Number(c.req.param("id"))) as CardRow | undefined;
    if (!card) return c.text("Card not found", 404);
    return c.json({ ...card, tag_ids: cardTagIds(db, card.id) });
  });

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

  app.delete("/api/cards/:id", (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT id FROM cards WHERE id = ?").get(id);
    if (!card) return c.text("Card not found", 404);
    db.query("DELETE FROM cards WHERE id = ?").run(id);
    return c.json({ ok: true });
  });

  // ---------- Request stats ----------

  // Raw rows, newest first; page with `before` (the last id you got).
  app.get("/api/stats/requests", (c) => {
    const filter = statsFilter(c);
    if (typeof filter === "string") return c.text(filter, 400);
    const limit = c.req.query("limit") === undefined ? 100 : Number(c.req.query("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return c.text("limit must be 1-1000", 400);
    const before = c.req.query("before");
    const where = [...filter.where];
    const args = [...filter.args];
    if (before !== undefined) {
      if (!/^\d+$/.test(before)) return c.text("before must be a request id", 400);
      where.push("id < ?");
      args.push(Number(before));
    }
    const rows = db
      .query(
        `SELECT id, at, session, agent, user_agent, method, route, path, query, board_id, card_id,
           on_behalf, status, req_bytes, res_bytes, duration_ms
         FROM api_requests ${whereSql(where)} ORDER BY id DESC LIMIT ?`,
      )
      .all(...args, limit) as { id: number; on_behalf: number }[];
    return c.json({
      requests: rows.map((r) => ({ ...r, on_behalf: r.on_behalf === 1 })),
      next_before: rows.length === limit ? rows[rows.length - 1].id : null,
    });
  });

  // Aggregates over the filtered rows, grouped by one or more dimensions.
  app.get("/api/stats/summary", (c) => {
    const filter = statsFilter(c);
    if (typeof filter === "string") return c.text(filter, 400);
    const groupBy = (c.req.query("group_by") ?? "route")
      .split(",")
      .map((g) => g.trim())
      .filter(Boolean);
    const unknown = groupBy.filter((g) => !(g in STATS_GROUPS));
    if (unknown.length) {
      return c.text(`group_by must be any of ${Object.keys(STATS_GROUPS).join(", ")}`, 400);
    }
    const where = whereSql(filter.where);
    const totals = db
      .query(`SELECT ${STATS_METRICS}, COUNT(DISTINCT session) AS sessions FROM api_requests ${where}`)
      .get(...filter.args);
    const keys = [...new Set(groupBy)];
    const groups = keys.length
      ? db
          .query(
            `SELECT ${keys.map((k) => `${STATS_GROUPS[k]} AS ${k}`).join(", ")}, ${STATS_METRICS}
             FROM api_requests ${where}
             GROUP BY ${keys.map((k) => STATS_GROUPS[k]).join(", ")}
             ORDER BY est_tokens DESC, calls DESC`,
          )
          .all(...filter.args)
      : [];
    return c.json({ group_by: keys, totals, groups });
  });

  // Forget recorded requests: all of them, or those before a time.
  app.delete("/api/stats", (c) => {
    const before = c.req.query("before");
    if (before === undefined) {
      const info = db.query("DELETE FROM api_requests").run();
      return c.json({ deleted: info.changes });
    }
    const at = isoTime(before);
    if (!at) return c.text("before must be an ISO 8601 time", 400);
    const info = db.query("DELETE FROM api_requests WHERE at < ?").run(at);
    return c.json({ deleted: info.changes });
  });

  if (assets) {
    app.get("/", (c) => c.html(assets.html));
    app.get("/style.css", (c) =>
      c.body(assets.css, 200, { "Content-Type": "text/css; charset=utf-8" }),
    );
    app.get("/index.js", (c) =>
      c.body(assets.js, 200, { "Content-Type": "application/javascript; charset=utf-8" }),
    );
    app.get("/favicon.svg", (c) =>
      c.body(assets.favicon, 200, { "Content-Type": "image/svg+xml; charset=utf-8" }),
    );
  } else {
    app.use("*", serveStatic({ root: "./public" }));
    app.get("*", serveStatic({ path: "./public/index.html" }));
  }
  app.notFound((c) => c.text("Not found", 404));

  app.onError((err, c) => {
    if (err instanceof BadRequest) return c.text(err.message, 400);
    // A body read some other way than jsonBody that isn't JSON.
    if (err instanceof SyntaxError) return c.text("The body must be valid JSON", 400);
    log("error", err instanceof Error ? (err.stack ?? err.message) : String(err));
    return c.text("Internal Server Error", 500);
  });

  return app;
}

