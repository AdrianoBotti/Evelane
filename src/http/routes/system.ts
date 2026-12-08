import { Hono } from "hono";
import { existsSync, rmdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { SCHEMA_VERSION } from "../../db/migrations";
import { getSettings, PERSON_NAME_MAX, setSettings } from "../../settings";
import { backupDirClash, backupSnapshot, checkBackupDir, latestSnapshotId } from "../../snapshots";
import { VERSION } from "../../version";
import { jsonBody, optBool, optString } from "../body";
import { AppEnv, Ctx } from "../context";
import { errorText } from "../helpers";

export function systemRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db, log, options, snapshotDir, snapshot } = ctx;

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
    const controlsAlways = optBool(body, "controls_always");
    const showCreatedBy = optBool(body, "show_created_by");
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
    setSettings(db, { person_name: personName, backup_dir: backupDir, controls_always: controlsAlways, show_created_by: showCreatedBy });
    if (backupDir !== undefined) log("info", backupDir ? `backup folder set to ${backupDir}` : "backup folder turned off");
    return c.json(getSettings(db));
  });
}
