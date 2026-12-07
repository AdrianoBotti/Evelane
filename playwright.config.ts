import { defineConfig } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 4848);

export default defineConfig({
  testDir: "./tests/e2e",
  // `.e2e.ts`, so `bun test` (which picks up *.test.ts / *.spec.ts) skips them.
  testMatch: "**/*.e2e.ts",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    headless: true,
    viewport: { width: 1600, height: 900 },
    // A failing test keeps its trace (network, console, DOM) in test-results/;
    // CI uploads it (see .github/workflows/ci.yml).
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  webServer: {
    // Never the real server on 4747: its own in-memory database, fresh client build.
    command: `bun run build:client && E2E_PORT=${port} bun tests/e2e/server.ts`,
    url: `http://127.0.0.1:${port}/api/boards`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
