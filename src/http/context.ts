import type { Database } from "bun:sqlite";
import type { SnapshotAttempt, SnapshotInfo, SnapshotReason } from "../snapshots";
import type { Logger } from "../log";
import type { Updater } from "../update";

// The open changeset of a journaled write, for routes that revert.
export type AppEnv = { Variables: { changeset: number } };

// The client's files when embedded (the compiled binary, scripts/embed.ts), by
// the path they are served at ("/index.html", "/icons/icon-192.png", ...).
export type StaticAssets = Record<string, { type: string; body: string | Uint8Array }>;

export interface AppOptions {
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
  // Self-update (src/update.ts); without it the update routes refuse.
  updater?: Updater;
  // Called once an update is in place: stop and start the new binary (src/main.ts).
  onUpdated?: (version: string) => void;
}

// What the route modules (src/http/routes/) share, built once by createApp.
export interface Ctx {
  db: Database;
  log: Logger;
  options: AppOptions;
  snapshotDir: string | undefined;
  // Change feed: the number of writes so far, and who to tell about each.
  getVersion: () => number;
  // Told after every write: the new version and the cards it touched (null: anything).
  watchers: Set<(v: number, cards: number[] | null) => void>;
  // Runs fn in turn with the write requests (one at a time), for work that
  // must not interleave with them outside a write request's own handling.
  exclusive: <T>(fn: () => T | Promise<T>) => Promise<T>;
  // Snapshots (src/http/snapshot-service.ts).
  snapshot: (reason: SnapshotReason) => SnapshotInfo;
  snapshotBefore: (reason: SnapshotReason) => void;
  lastAttempt: () => SnapshotAttempt | null;
}
