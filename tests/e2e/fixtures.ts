// Every worker gets its own throwaway server (tests/e2e/server.ts: in-memory
// database, own snapshot folder), so tests in parallel never see each other's
// boards or settings. Ports: E2E_PORT (default 4850) plus the worker's index;
// the screenshots server keeps 4849 (playwright.screenshots.config.ts).
import { test as base, expect } from "@playwright/test";
import { spawn } from "node:child_process";

const BASE_PORT = Number(process.env.E2E_PORT ?? 4850);

export const test = base.extend<{}, { server: string }>({
  server: [
    async ({}, use, workerInfo) => {
      const port = BASE_PORT + workerInfo.parallelIndex;
      const url = `http://127.0.0.1:${port}`;
      // A server left over from an aborted run would be shared silently.
      const taken = await fetch(`${url}/api/boards`).then(() => true, () => false);
      if (taken) throw new Error(`port ${port} already answers: stop the old e2e server or set E2E_PORT`);
      const proc = spawn("bun", ["tests/e2e/server.ts"], {
        env: { ...process.env, E2E_PORT: String(port) },
        stdio: "ignore",
      });
      const deadline = Date.now() + 30_000;
      for (;;) {
        try {
          if ((await fetch(`${url}/api/boards`)).ok) break;
        } catch {
          // not listening yet
        }
        if (proc.exitCode !== null) throw new Error(`e2e server on port ${port} exited (is the port in use?)`);
        if (Date.now() > deadline) throw new Error(`e2e server on port ${port} did not start`);
        await new Promise((r) => setTimeout(r, 50));
      }
      await use(url);
      proc.kill("SIGTERM");
      await new Promise((r) => (proc.exitCode !== null ? r(null) : proc.once("exit", r)));
    },
    { scope: "worker", auto: true },
  ],
  baseURL: async ({ server }, use) => use(server),
});

export { expect };
