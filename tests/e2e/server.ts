// Throwaway server for the e2e suite: in-memory database, no seed data, the
// client served from ./public (built by the webServer command first).
import { createApp, createDb } from "../../src/server";

const port = Number(process.env.E2E_PORT ?? 4848);
const app = createApp(createDb(":memory:"), { seed: false });

export default { hostname: "127.0.0.1", port, fetch: app.fetch };
