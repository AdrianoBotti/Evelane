import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  // `.e2e.ts`, so `bun test` (which picks up *.test.ts / *.spec.ts) skips them.
  testMatch: "**/*.e2e.ts",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  // Each worker runs its own throwaway server (tests/e2e/fixtures.ts), ports
  // from 4850 up; every test builds its own board, so tests can run in parallel.
  fullyParallel: true,
  // CI's runner is slower and shows timing-sensitive tests; one retry there,
  // which the report lists as "flaky" so they stay visible. Fewer workers
  // there: each has a server and a browser.
  retries: process.env.CI ? 1 : 0,
  workers: Number(process.env.E2E_WORKERS ?? (process.env.CI ? 2 : 4)),
  globalSetup: "./tests/e2e/global-setup.ts",
  reporter: "list",
  use: {
    headless: true,
    viewport: { width: 1600, height: 900 },
    // A failing test keeps its trace (network, console, DOM) in test-results/;
    // CI uploads it (see .github/workflows/ci.yml).
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
