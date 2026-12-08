// App-wide settings, saved in the database (the settings table, migration 3)
// rather than in the environment, so a restart can't lose them. Not journaled:
// they stay out of undo and History. A whole-database restore brings back the
// settings the snapshot had.
import type { Database } from "bun:sqlite";

export interface Settings {
  // The name the person using the web UI goes by in the log and History, and
  // the person agents act for (X-Evelane-On-Behalf).
  person_name: string;
  // An absolute path where the latest snapshot of each day is also copied
  // (another disk, a NAS, a synced folder); null for none.
  backup_dir: string | null;
  // The column and card controls (move, minify, archive, delete): shown
  // always, rather than only while the pointer is over them.
  controls_always: boolean;
  // The filter bar's "Created by" row: shown always, rather than only while
  // it filters.
  show_created_by: boolean;
}

export const DEFAULT_SETTINGS: Settings = { person_name: "You", backup_dir: null, controls_always: false, show_created_by: false };

export const PERSON_NAME_MAX = 100;

export function getSettings(db: Database): Settings {
  const rows = db.query("SELECT key, value FROM settings").all() as { key: string; value: string }[];
  const settings: Settings = { ...DEFAULT_SETTINGS };
  for (const { key, value } of rows) {
    if (key in settings) (settings as unknown as Record<string, unknown>)[key] = JSON.parse(value);
  }
  return settings;
}

export function setSettings(db: Database, changes: Partial<Settings>) {
  const put = db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  db.transaction(() => {
    for (const [key, value] of Object.entries(changes)) {
      if (value !== undefined) put.run(key, JSON.stringify(value));
    }
  })();
}
