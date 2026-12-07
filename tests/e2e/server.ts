// Throwaway server for the e2e suite: in-memory database, no seed data, the
// client served from ./public (built by the webServer command first), and
// snapshots in a temporary data folder removed on exit.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createDb } from "../../src/server";

const port = Number(process.env.E2E_PORT ?? 4848);
const dataDir = mkdtempSync(join(tmpdir(), "evelane-e2e-data-"));
const snapshotDir = join(dataDir, "snapshots");
const cleanup = () => rmSync(dataDir, { recursive: true, force: true });
process.on("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    cleanup();
    process.exit(0);
  });
}
const app = createApp(createDb(":memory:"), { seed: false, snapshotDir, dataDir });

export default { hostname: "127.0.0.1", port, fetch: app.fetch };
