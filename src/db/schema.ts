// The database schema as migration 1 creates it (src/db/migrations.ts):
// every table Evelane had when schema versions began. Later migrations change
// it from there; this text never changes, so migration 1 always means the same.
import { PALETTE } from "../palette";

export const SCHEMA_1 = `
  CREATE TABLE IF NOT EXISTS boards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    -- Number for the board's next card; only grows, so numbers are never reused.
    next_card_number INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    UNIQUE(board_id, name)
  );
  CREATE TABLE IF NOT EXISTS columns (
    id TEXT NOT NULL,
    board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    color TEXT NOT NULL,
    PRIMARY KEY (board_id, id)
  );
  CREATE TABLE IF NOT EXISTS cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    column_id TEXT NOT NULL,
    position REAL NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    -- Set while the card is archived: hidden from the board, kept with its
    -- column, tags, number and log until it is restored.
    archived_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS card_tags (
    card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (card_id, tag_id)
  );
  -- The board's saved tag filter: show cards "with" any of these tags,
  -- hide cards "without" them. Deleting a tag or board drops its rows.
  CREATE TABLE IF NOT EXISTS board_filters (
    board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('with', 'without')),
    PRIMARY KEY (board_id, tag_id)
  );
  -- Per-card log. kind "note" is a manual entry (deletable); every other
  -- kind is an automatic event (permanent). Deleting a card drops its log.
  CREATE TABLE IF NOT EXISTS card_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('You', 'Agent')),
    on_behalf_of TEXT CHECK (on_behalf_of IN ('You')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    edited_at TEXT,
    edited_by TEXT CHECK (edited_by IN ('You', 'Agent')),
    edited_on_behalf_of TEXT CHECK (edited_on_behalf_of IN ('You'))
  );
  CREATE INDEX IF NOT EXISTS card_events_card ON card_events(card_id, id);
  -- Request stats: one row per agent request to the API (the web UI and the
  -- stats routes themselves are not recorded), to measure how agents use it.
  -- Not tied to boards or cards by foreign key: rows outlive what they name.
  CREATE TABLE IF NOT EXISTS api_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    session TEXT,
    agent TEXT,
    user_agent TEXT,
    method TEXT NOT NULL,
    route TEXT NOT NULL,
    path TEXT NOT NULL,
    query TEXT NOT NULL DEFAULT '',
    board_id INTEGER,
    card_id INTEGER,
    on_behalf INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL,
    req_bytes INTEGER NOT NULL,
    res_bytes INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS api_requests_at ON api_requests(at);
  CREATE INDEX IF NOT EXISTS api_requests_session ON api_requests(session, id);
  -- The change journal behind undo, redo and History (src/journal.ts).
  CREATE TABLE IF NOT EXISTS changesets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Not a foreign key: a deleted board keeps its changesets, so its
    -- deletion can be undone.
    board_id INTEGER,
    at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    author TEXT NOT NULL CHECK (author IN ('You', 'Agent')),
    on_behalf_of TEXT CHECK (on_behalf_of IN ('You')),
    session TEXT,
    kind TEXT NOT NULL DEFAULT 'change' CHECK (kind IN ('change', 'undo', 'redo')),
    -- What the original change did, e.g. "Moved #12 \"Fix login\" to Done";
    -- summary is the same with "Undo: " or "Redo: " in front for a revert.
    subject TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    reverts INTEGER,
    reverted_by INTEGER
  );
  CREATE INDEX IF NOT EXISTS changesets_board ON changesets(board_id, id);
  CREATE INDEX IF NOT EXISTS changesets_at ON changesets(at);
  CREATE TABLE IF NOT EXISTS changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    changeset_id INTEGER NOT NULL REFERENCES changesets(id) ON DELETE CASCADE,
    tbl TEXT NOT NULL,
    row_key TEXT NOT NULL,
    before TEXT,
    after TEXT
  );
  CREATE INDEX IF NOT EXISTS changes_changeset ON changes(changeset_id, id);
  CREATE INDEX IF NOT EXISTS changes_row ON changes(tbl, row_key, changeset_id);
`;

// The columns a new board starts with (and that boards from before columns
// existed were given). The board's own data from then on: nothing may assume them.
export const DEFAULT_COLUMNS = [
  { id: "backlog", title: "Backlog", color: PALETTE.neutral },
  { id: "todo", title: "To Do", color: PALETTE.blue },
  { id: "doing", title: "In Progress", color: PALETTE.amber },
  { id: "done", title: "Done", color: PALETTE.green },
] as const;
