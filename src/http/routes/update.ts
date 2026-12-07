import { Hono } from "hono";
import { UpdateRefused } from "../../update";
import { AppEnv, Ctx } from "../context";
import { errorText } from "../helpers";

// Self-update (src/update.ts), on demand only: nothing here runs unless asked.
export function updateRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { log, options, snapshotDir } = ctx;
  const { updater } = options;
  let installing = false;
  // Set once an update is in place: the server is about to restart, and a
  // second install would replace the .old that rollback needs.
  let restarting: string | null = null;

  const refusal = () => (updater ? updater.unavailable() : "Updates are not available on this server");

  // Asks GitHub Releases for the latest version: the only network call
  // Evelane makes, and only here.
  app.get("/api/update", async (c) => {
    const why = refusal();
    if (why || !updater) return c.text(why!, 409);
    try {
      return c.json(await updater.check());
    } catch (err) {
      if (err instanceof UpdateRefused) return c.text(err.message, 409);
      log("warn", `update check failed: ${errorText(err)}`);
      return c.text(`Could not check for updates: ${errorText(err)}`, 502);
    }
  });

  // Downloads, checks and installs the latest release, after an "update"
  // snapshot; the server then restarts on the new binary.
  app.post("/api/update", async (c) => {
    const why = refusal();
    if (why || !updater) return c.text(why!, 409);
    if (!snapshotDir) return c.text("Snapshots are not enabled on this server, so it won't update without a way back", 409);
    if (restarting) return c.text(`Evelane is restarting to finish updating to ${restarting}`, 409);
    if (installing) return c.text("An update is already being installed", 409);
    installing = true;
    try {
      let prepared: { version: string };
      try {
        prepared = await updater.prepare();
      } catch (err) {
        updater.discard();
        if (err instanceof UpdateRefused) return c.text(err.message, 409);
        log("warn", `update failed: ${errorText(err)}`);
        return c.text(`Update failed: ${errorText(err)}`, 502);
      }
      // The snapshot and the swap take their turn with the write requests, so
      // no write lands between the snapshot and the new program.
      const done = await ctx.exclusive((): { error: string } | { snapshot: string } => {
        let snapshot: string;
        try {
          snapshot = ctx.snapshot("update").id;
        } catch (err) {
          updater.discard();
          log("error", `update stopped: the snapshot before it failed: ${errorText(err)}`);
          return { error: `Update stopped: the snapshot before it failed (${errorText(err)})` };
        }
        try {
          updater.swap(snapshot);
        } catch (err) {
          updater.discard();
          log("error", `update failed while replacing the program: ${errorText(err)}`);
          return { error: `Update failed while replacing the program: ${errorText(err)}` };
        }
        restarting = prepared.version;
        return { snapshot };
      });
      if ("error" in done) return c.text(done.error, 500);
      const snapshot = done.snapshot;
      log("info", `updated to ${prepared.version} (snapshot ${snapshot}); restarting`);
      // After the response has gone out.
      setTimeout(() => options.onUpdated?.(prepared.version), 100);
      return c.json({ version: prepared.version, snapshot, restarting: true }, 202);
    } finally {
      installing = false;
    }
  });
}
