import { Database } from "bun:sqlite";
import { Logger } from "../log";
import { getSettings } from "../settings";
import { backupSnapshot, SNAPSHOT_INTERVAL_MS, SnapshotAttempt, SnapshotInfo, SnapshotReason, takeSnapshot } from "../snapshots";
import { AppOptions, Ctx } from "./context";
import { errorText } from "./helpers";
import { pruneRequestStats } from "./stats";

export interface SnapshotService {
  snapshot: Ctx["snapshot"];
  snapshotBefore: Ctx["snapshotBefore"];
  lastAttempt: Ctx["lastAttempt"];
}

// Takes snapshots (on request, before destructive operations, hourly) and copies them to the backup folder.
export function createSnapshotService(db: Database, log: Logger, options: AppOptions, getVersion: () => number): SnapshotService {
  const { snapshotDir } = options;
  const version = getVersion;

  let snapshotVersion = version(); // the version the last snapshot holds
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
    snapshotVersion = version();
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
    if (snapshotDir && version() !== snapshotVersion) snapshotBefore("hourly");
    try {
      pruneRequestStats(db);
    } catch (err) {
      log("error", `pruning request stats failed: ${errorText(err)}`);
    }
  };
  hourly();
  const timer = setInterval(hourly, options.snapshotIntervalMs ?? SNAPSHOT_INTERVAL_MS);
  timer.unref?.();
  return { snapshot, snapshotBefore, lastAttempt: () => lastAttempt };
}
