// Throwaway server for the e2e suite: in-memory database, no seed data, the
// client served from ./public (built by the webServer command first), and
// snapshots in a temporary folder removed on exit.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createDb } from "../../src/server";

const port = Number(process.env.E2E_PORT ?? 4848);
const snapshotDir = mkdtempSync(join(tmpdir(), "evelane-e2e-snapshots-"));
const cleanup = () => rmSync(snapshotDir, { recursive: true, force: true });
process.on("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    cleanup();
    process.exit(0);
  });
}
const app = createApp(createDb(":memory:"), { seed: false, snapshotDir });

export default { hostname: "127.0.0.1", port, fetch: app.fetch };
