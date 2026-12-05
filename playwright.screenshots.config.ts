import { defineConfig, devices } from "@playwright/test";

// `bun run screenshots`: captures every screen and state of the UI for design
// review, at the reference screen sizes. Not a test suite: nothing is compared.
// Output: screenshots/<set>/<size>-<theme>/NN-name.png plus a manifest.json per
// folder; SHOTS_SET picks <set> (default "current"; e.g. SHOTS_SET=before).

const port = Number(process.env.SHOTS_PORT ?? 4849);

const sizes = [
  { name: "hd", use: { viewport: { width: 1920, height: 1080 } } },
  { name: "2k", use: { viewport: { width: 2560, height: 1440 } } },
  {
    name: "phone",
    use: {
      viewport: devices["iPhone 13"].viewport,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    },
  },
];

// The system color scheme each size is captured in. Add "light" when the app
// has a light theme.
const themes: ("dark" | "light")[] = ["dark"];

export default defineConfig({
  testDir: "./tests/screenshots",
  testMatch: "**/*.shots.ts",
  timeout: 60_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: { baseURL: `http://127.0.0.1:${port}`, headless: true, browserName: "chromium" },
  projects: sizes.flatMap((s) =>
    themes.map((theme) => ({
      name: `${s.name}-${theme}`,
      use: { ...s.use, colorScheme: theme },
    })),
  ),
  webServer: {
    // The e2e throwaway server: in-memory database, fresh client build.
    command: `bun run build:client && E2E_PORT=${port} bun tests/e2e/server.ts`,
    url: `http://127.0.0.1:${port}/api/boards`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
