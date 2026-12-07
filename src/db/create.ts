import { Database } from "bun:sqlite";
import { installJournalTriggers } from "../journal";
import { migrate, NewerDatabaseError } from "./migrations";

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
