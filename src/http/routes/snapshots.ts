import { Hono } from "hono";
import { copyFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { restoreBoardFrom } from "../../db/restore-board";
import { listSnapshots, snapshotFile, snapshotInfo, SnapshotInfo } from "../../snapshots";
import { actorOf } from "../actor";
import { jsonBody } from "../body";
import { AppEnv, Ctx } from "../context";

export function snapshotRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db, log, snapshotDir, snapshot, lastAttempt } = ctx;

  app.get("/api/snapshots", (c) =>
    c.json({ snapshots: snapshotDir ? listSnapshots(snapshotDir) : [], last_attempt: lastAttempt() }),
  );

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
}
