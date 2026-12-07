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

export const MIGRATIONS: readonly Migration[] = [{ version: 1, name: "schema at the start of versions", up: migration1 }];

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
    db.transaction(() => {
      m.up(db);
      db.exec(`PRAGMA user_version = ${m.version}`);
    })();
    applied.push(m.version);
  }
  return applied;
}
