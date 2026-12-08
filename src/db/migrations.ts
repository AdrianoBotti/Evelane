// Numbered schema migrations, keyed on PRAGMA user_version: a database at
// version N has had migrations 1..N applied. Each migration runs in its own
// transaction together with the version bump, so a database is never left
// half-migrated. A database newer than this Evelane knows is refused, never
// opened: older code would ignore or misread what the newer one added.
//
// Adding a migration: append it to MIGRATIONS (never edit or reorder one that
// has shipped), and add a test that opens a database in the previous shape.
// The server takes a snapshot before running any (src/main.ts), so a newer
// database can always be rolled back by restoring that snapshot.
import type { Database } from "bun:sqlite";
import { VERSION } from "../version";
import { DEFAULT_COLUMNS, SCHEMA_1 } from "./schema";

export interface Migration {
  version: number;
  name: string;
  up(db: Database): void;
  // Rebuilds a table other tables reference: foreign keys are turned off
  // around it, or dropping the old table would cascade to its children.
  rebuildsTables?: boolean;
}

// Migration 1 is the schema as it was when versions began. Databases from
// before then are all version 0, in whatever shape their Evelane left them, so
// it brings any of those up to date step by step; on a database already in
// that shape every step is a no-op, so it is simply marked as version 1.
function migration1(db: Database) {
  db.exec(SCHEMA_1);
  const cardCols = db.query("PRAGMA table_info(cards)").all() as { name: string }[];
  // One tag per card, before card_tags.
  if (cardCols.some((c) => c.name === "tag_id")) {
    db.exec("INSERT OR IGNORE INTO card_tags (card_id, tag_id) SELECT id, tag_id FROM cards WHERE tag_id IS NOT NULL");
    db.exec("ALTER TABLE cards DROP COLUMN tag_id");
  }
  // Per-board card numbers: existing cards are numbered in creation order.
  const boardCols = db.query("PRAGMA table_info(boards)").all() as { name: string }[];
  if (!boardCols.some((c) => c.name === "next_card_number")) {
    db.exec("ALTER TABLE boards ADD COLUMN next_card_number INTEGER NOT NULL DEFAULT 1");
  }
  if (!cardCols.some((c) => c.name === "number")) {
    db.exec("ALTER TABLE cards ADD COLUMN number INTEGER NOT NULL DEFAULT 0");
    db.exec(
      "UPDATE cards SET number = (SELECT COUNT(*) FROM cards c2 WHERE c2.board_id = cards.board_id AND c2.id <= cards.id)",
    );
    db.exec("UPDATE boards SET next_card_number = 1 + (SELECT COUNT(*) FROM cards WHERE cards.board_id = boards.id)");
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS cards_board_number ON cards(board_id, number)");
  if (!cardCols.some((c) => c.name === "archived_at")) {
    db.exec("ALTER TABLE cards ADD COLUMN archived_at TEXT");
  }
  const eventCols = db.query("PRAGMA table_info(card_events)").all() as { name: string }[];
  const addEventCol = (name: string, def: string) => {
    if (!eventCols.some((c) => c.name === name)) db.exec(`ALTER TABLE card_events ADD COLUMN ${name} ${def}`);
  };
  addEventCol("edited_at", "TEXT");
  addEventCol("edited_by", "TEXT CHECK (edited_by IN ('You', 'Agent'))");
  addEventCol("on_behalf_of", "TEXT CHECK (on_behalf_of IN ('You'))");
  addEventCol("edited_on_behalf_of", "TEXT CHECK (edited_on_behalf_of IN ('You'))");
  // Boards from before columns existed get the default columns.
  const insertColumn = db.query("INSERT INTO columns (id, board_id, title, position, color) VALUES (?, ?, ?, ?, ?)");
  const bare = db
    .query("SELECT id FROM boards b WHERE NOT EXISTS (SELECT 1 FROM columns c WHERE c.board_id = b.id)")
    .all() as { id: number }[];
  for (const b of bare) DEFAULT_COLUMNS.forEach((col, i) => insertColumn.run(col.id, b.id, col.title, i, col.color));
}

// An actor is a kind (human or agent) plus a name; agents also carry their
// session. Before, the log and the journal knew only 'You' and 'Agent': 'You'
// becomes the human "You", 'Agent' an agent whose name is unknown, and
// on_behalf_of 'You' the person "You". card_events and changesets are rebuilt
// (their CHECK constraints named the two old values), keeping their ids and
// their AUTOINCREMENT counters, and the journal's recorded card_events rows are
// rewritten the same way, so older changes can still be reverted. Each step is
// skipped where it was already done, so a database already in this shape is
// left as it is.
const ACTOR_KIND = "CHECK (author_kind IN ('human', 'agent'))";

function migration2(db: Database) {
  const seq = (name: string) =>
    (db.query("SELECT seq FROM sqlite_sequence WHERE name = ?").get(name) as { seq: number } | null)?.seq ?? null;
  const kindOf = (col: string) => `CASE ${col} WHEN 'You' THEN 'human' WHEN 'Agent' THEN 'agent' END`;
  const nameOf = (col: string) => `CASE ${col} WHEN 'You' THEN 'You' END`;
  const keepSeq = (name: string, value: number | null) => {
    if (value === null) return;
    // An empty table's counter went with the old table: put it back.
    db.query("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?").run(value, name);
    db.query("INSERT INTO sqlite_sequence (name, seq) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)").run(
      name,
      value,
      name,
    );
  };
  const migrated = (table: string) =>
    (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === "author_kind");

  const eventsSeq = seq("card_events");
  if (!migrated("card_events")) db.exec(`
    CREATE TABLE card_events_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      -- Who wrote it: a person or an agent, by name (null only for an agent
      -- whose name is unknown), and the agent's session.
      author_kind TEXT NOT NULL ${ACTOR_KIND},
      author TEXT CHECK (author_kind = 'agent' OR author IS NOT NULL),
      session TEXT,
      -- The person an agent acted for, on their instruction; else null.
      on_behalf_of TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      -- The last edit of a manual entry, the same way; null if never edited
      -- (and edited_by_kind null for edits made before it was recorded).
      edited_at TEXT,
      edited_by_kind TEXT CHECK (edited_by_kind IN ('human', 'agent')),
      edited_by TEXT,
      edited_session TEXT,
      edited_on_behalf_of TEXT
    );
    INSERT INTO card_events_new (id, card_id, kind, text, author_kind, author, on_behalf_of, created_at,
      edited_at, edited_by_kind, edited_by, edited_on_behalf_of)
    SELECT id, card_id, kind, text, ${kindOf("author")}, ${nameOf("author")}, on_behalf_of, created_at,
      edited_at, ${kindOf("edited_by")}, ${nameOf("edited_by")}, edited_on_behalf_of
    FROM card_events;
    DROP TABLE card_events;
    ALTER TABLE card_events_new RENAME TO card_events;
    CREATE INDEX card_events_card ON card_events(card_id, id);
  `);
  keepSeq("card_events", eventsSeq);

  const changesetsSeq = seq("changesets");
  if (!migrated("changesets")) db.exec(`
    CREATE TABLE changesets_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER,
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      author_kind TEXT NOT NULL ${ACTOR_KIND},
      author TEXT CHECK (author_kind = 'agent' OR author IS NOT NULL),
      on_behalf_of TEXT,
      session TEXT,
      kind TEXT NOT NULL DEFAULT 'change' CHECK (kind IN ('change', 'undo', 'redo')),
      subject TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      reverts INTEGER,
      reverted_by INTEGER
    );
    INSERT INTO changesets_new (id, board_id, at, author_kind, author, on_behalf_of, session, kind, subject,
      summary, reverts, reverted_by)
    SELECT id, board_id, at, ${kindOf("author")}, ${nameOf("author")}, on_behalf_of, session, kind, subject,
      summary, reverts, reverted_by
    FROM changesets;
    DROP TABLE changesets;
    ALTER TABLE changesets_new RENAME TO changesets;
    CREATE INDEX changesets_board ON changesets(board_id, id);
    CREATE INDEX changesets_at ON changesets(at);
  `);
  keepSeq("changesets", changesetsSeq);

  // The journal's copies of log rows, in the new shape.
  for (const side of ["before", "after"]) {
    const j = (key: string) => `json_extract(${side}, '$.${key}')`;
    db.exec(`
      UPDATE changes SET ${side} = json_set(${side},
        '$.author_kind', ${kindOf(j("author"))},
        '$.author', ${nameOf(j("author"))},
        '$.session', NULL,
        '$.edited_by_kind', ${kindOf(j("edited_by"))},
        '$.edited_by', ${nameOf(j("edited_by"))},
        '$.edited_session', NULL)
      WHERE tbl = 'card_events' AND ${side} IS NOT NULL AND ${j("author_kind")} IS NULL
    `);
  }
}

// App-wide settings (the person's name, the backup folder), one row per key
// with a JSON value. Not journaled: settings stay out of undo and History.
function migration3(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
}

// The saved filter's "created by" part (the tag part is board_filters): one
// created_by value per board, as card search takes it.
function migration4(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS board_creator_filter (
    board_id INTEGER PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
    created_by TEXT NOT NULL
  )`);
}

// How the board is laid out, per column and per card: a column's width weight
// (its share of the row: 3 and 1 make 75% and 25%), a column whose cards show
// minified (title and tag dots only), and a card's own display, which
// overrides its column's ("auto" follows it, "full" or "minified").
// Each column is added only when missing: a database put back to version 0
// runs every migration again.
function migration5(db: Database) {
  const add = (table: string, column: string, definition: string) => {
    const has = (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
    if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  add("columns", "width", "REAL NOT NULL DEFAULT 1");
  add("columns", "minified", "INTEGER NOT NULL DEFAULT 0");
  add("cards", "display", "TEXT NOT NULL DEFAULT 'auto'");
}

// A board's own palette: the color slots it changed (src/palette.ts), as a
// JSON object of slot names to hex values; {} keeps the defaults.
function migration6(db: Database) {
  const has = (db.query("PRAGMA table_info(boards)").all() as { name: string }[]).some((c) => c.name === "palette");
  if (!has) db.exec("ALTER TABLE boards ADD COLUMN palette TEXT NOT NULL DEFAULT '{}'");
}

// A board's themes (src/themes.ts): its colors as a JSON object of the
// picked tokens, and its palette like the board's. The board's active theme is
// boards.theme_id, null for Default; no foreign key, as a theme belongs to the
// board (the routes clear it when the theme goes).
function migration7(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS themes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      colors TEXT NOT NULL,
      palette TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS themes_board ON themes(board_id);
  `);
  const has = (db.query("PRAGMA table_info(boards)").all() as { name: string }[]).some((c) => c.name === "theme_id");
  if (!has) db.exec("ALTER TABLE boards ADD COLUMN theme_id INTEGER");
}

// A theme's standard palette (src/themes.ts): the slot colors it started
// with, or made standard since; its palette holds only the slots changed from
// them. Like the palette, the slots that differ from src/palette.ts.
function migration8(db: Database) {
  const has = (db.query("PRAGMA table_info(themes)").all() as { name: string }[]).some((c) => c.name === "base");
  if (!has) db.exec("ALTER TABLE themes ADD COLUMN base TEXT NOT NULL DEFAULT '{}'");
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "schema at the start of versions", up: migration1 },
  { version: 2, name: "actors: kind and name in the log and the journal", up: migration2, rebuildsTables: true },
  { version: 3, name: "app settings", up: migration3 },
  { version: 4, name: "saved filter: created by", up: migration4 },
  { version: 5, name: "layout: column widths, minified columns and cards", up: migration5 },
  { version: 6, name: "a board's own color palette", up: migration6 },
  { version: 7, name: "a board's themes", up: migration7 },
  { version: 8, name: "a theme's standard palette", up: migration8 },
];

// The newest schema version this Evelane knows.
export const SCHEMA_VERSION = MIGRATIONS.length;

// A database written by a newer Evelane than this one.
export class NewerDatabaseError extends Error {
  constructor(
    readonly found: number,
    readonly known: number,
  ) {
    super(
      `the database is at schema version ${found}, but this Evelane (${VERSION}) knows only up to ${known}: ` +
        "it needs a newer Evelane",
    );
    this.name = "NewerDatabaseError";
  }
}

export function schemaVersion(db: Database): number {
  return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
}

// How many migrations the database still needs; throws NewerDatabaseError
// for a database newer than this Evelane.
export function pendingMigrations(db: Database, migrations: readonly Migration[] = MIGRATIONS): number {
  const found = schemaVersion(db);
  if (found > migrations.length) throw new NewerDatabaseError(found, migrations.length);
  return migrations.length - found;
}

// Brings the database up to SCHEMA_VERSION; returns the versions applied.
// `migrations` is for tests.
export function migrate(db: Database, migrations: readonly Migration[] = MIGRATIONS): number[] {
  pendingMigrations(db, migrations);
  const applied: number[] = [];
  for (const m of migrations) {
    if (m.version <= schemaVersion(db)) continue;
    const fkOn = (db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys === 1;
    // Only takes effect outside a transaction.
    if (m.rebuildsTables && fkOn) db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.transaction(() => {
        m.up(db);
        // Rebuilt without foreign key checks: make sure no row lost its parent.
        if (m.rebuildsTables) {
          const broken = db.query("PRAGMA foreign_key_check").all() as { table: string }[];
          if (broken.length > 0) {
            throw new Error(
              `migration ${m.version} left ${broken.length} row(s) pointing at missing rows (in ${[...new Set(broken.map((b) => b.table))].join(", ")})`,
            );
          }
        }
        db.exec(`PRAGMA user_version = ${m.version}`);
      })();
    } finally {
      if (m.rebuildsTables && fkOn) db.exec("PRAGMA foreign_keys = ON");
    }
    applied.push(m.version);
  }
  return applied;
}
