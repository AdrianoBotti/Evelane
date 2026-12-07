import { expect, test } from "./fixtures";
import type { Page, Route } from "@playwright/test";
import { setup, open } from "./helpers";

// Settings → Updates (src/client/update.ts). The e2e server is a dev build
// without an updater, so a release is faked by answering /api/version and
// /api/update in the page; nothing reaches GitHub.

// Answers /api/version with `version()` and /api/update with `update`;
// returns the update requests the page made.
async function fakeRelease(page: Page, version: () => string, update: (route: Route) => Promise<void>) {
  const calls: string[] = [];
  await page.route("**/api/version", (route) => route.fulfill({ json: { version: version(), schema_version: 1 } }));
  await page.route("**/api/update", (route) => {
    calls.push(route.request().method());
    return update(route);
  });
  return calls;
}

test.describe("updates", () => {
  test("a dev build says updates are off, with nothing to press", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    await page.click("#settings-toggle");
    await expect(page.locator("#settings-update-status")).toHaveText("Updates are off for development builds: this one was built from source.");
    await expect(page.locator("#settings-update-check")).toHaveCount(0);
    expect((await request.get("/api/update")).status()).toBe(409);
  });

  test("checks only when asked, installs, and reloads once the new version answers", async ({ page, request }) => {
    let running = "1.2.0";
    const calls = await fakeRelease(
      page,
      () => running,
      async (route) => {
        if (route.request().method() === "GET") {
          await route.fulfill({
            json: { current: "1.2.0", latest: "1.3.0", available: true, notes_url: "https://github.com/AdrianoBotti/Evelane/releases/tag/v1.3.0" },
          });
        } else {
          await route.fulfill({ status: 202, json: { version: "1.3.0", snapshot: "x_update", restarting: true } });
          running = "1.3.0"; // the server is back as the new version
        }
      },
    );
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    await expect(page.locator("#sidebar-version")).toHaveText("Evelane 1.2.0");
    await page.click("#settings-toggle");
    await expect(page.locator("#settings-update-status")).toHaveText("This is Evelane 1.2.0. Checking asks GitHub for the latest release.");
    expect(calls).toEqual([]); // nothing until asked
    await page.click("#settings-update-check");
    await expect(page.locator("#settings-update-status")).toContainText("Evelane 1.3.0 is available; this is 1.2.0.");
    await expect(page.locator("#settings-update-status a")).toHaveAttribute("href", "https://github.com/AdrianoBotti/Evelane/releases/tag/v1.3.0");
    expect(calls).toEqual(["GET"]);
    const reloaded = page.waitForEvent("load");
    await page.click("#settings-update-install");
    await reloaded;
    expect(calls).toEqual(["GET", "POST"]);
    await expect(page.locator("#sidebar-version")).toHaveText("Evelane 1.3.0");
  });

  test("up to date, and a failed check, say so", async ({ page, request }) => {
    let fail = true;
    await fakeRelease(
      page,
      () => "1.3.0",
      (route) =>
        fail
          ? route.fulfill({ status: 502, body: "Could not check for updates: could not reach GitHub" })
          : route.fulfill({ json: { current: "1.3.0", latest: "1.3.0", available: false, notes_url: null } }),
    );
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    await page.click("#settings-toggle");
    await page.click("#settings-update-check");
    await expect(page.locator(".settings [role=alert]").last()).toHaveText("Could not check for updates: could not reach GitHub");
    fail = false;
    await page.click("#settings-update-check");
    await expect(page.locator("#settings-update-status")).toHaveText("Evelane 1.3.0 is the latest version.");
    await expect(page.locator("#settings-update-check")).toHaveText("Check again");
  });

  test("a new version that doesn't come back says how to go back by hand", async ({ page, request }) => {
    await page.clock.install();
    await fakeRelease(
      page,
      () => "1.2.0", // never answers as the new version
      (route) =>
        route.request().method() === "GET"
          ? route.fulfill({ json: { current: "1.2.0", latest: "1.3.0", available: true, notes_url: null } })
          : route.fulfill({ status: 202, json: { version: "1.3.0", snapshot: "x_update", restarting: true } }),
    );
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    await page.click("#settings-toggle");
    await page.click("#settings-update-check");
    await page.click("#settings-update-install");
    await expect(page.locator("#settings-update-status")).toContainText("restarting");
    await page.clock.runFor(95_000);
    const alert = page.locator(".settings [role=alert]").last();
    await expect(alert).toContainText("Evelane 1.3.0 didn't come back");
    await expect(alert).toContainText("evelane rollback");
    await expect(alert).toContainText("rename evelane.old back to evelane (on Windows evelane.old.exe to evelane.exe)");
  });
});
