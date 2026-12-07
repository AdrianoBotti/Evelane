import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { setup, open, card } from "./helpers";

// Collects every Content-Security-Policy violation the page reports, from the
// first script on.
async function watchViolations(page: Page): Promise<string[]> {
  const seen: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy/i.test(m.text())) seen.push(m.text());
  });
  await page.exposeFunction("__cspViolation", (s: string) => seen.push(s));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __cspViolation(s: string): void }).__cspViolation(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  return seen;
}

test.describe("security", () => {
  test("the page works under its Content-Security-Policy, with no violations, and logs the person as You", async ({ page, request }) => {
    const violations = await watchViolations(page);
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    const doc = page.waitForResponse((r) => new URL(r.url()).pathname === "/");
    await open(page, f.boardId);
    const headers = (await doc).headers();
    expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(headers["content-security-policy"]).toMatch(/script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    // The inline theme script ran (allowed by its hash).
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toMatch(/^(light|dark)$/);
    // Colors set by style attributes still apply.
    const color = await page.locator('[data-col="todo"]').evaluate((el) => getComputedStyle(el).getPropertyValue("--col-color").trim());
    expect(color).not.toBe("");
    await card(page, "todo", "A").click();
    await page.fill("#log-text", "from the page");
    await page.click("#log-add");
    await expect(page.locator("#log-list .log-entry .log-author")).toHaveText("You");
    const log = (await (await request.get(`/api/cards/${f.cards.A}/events`)).json()) as { kind: string; author_kind: string }[];
    expect(log.filter((e) => e.kind === "note").map((e) => e.author_kind)).toEqual(["human"]);
    await page.click("#drawer-close");
    expect(violations).toEqual([]);
  });

  test("a column id that isn't a plain word (as a restored snapshot can carry) is escaped, not markup", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const hostile = `to"do'><img id="pwned" src="/favicon.svg">`;
    // The board as if its column ids came from such a snapshot.
    await page.route(
      (url) => url.pathname === `/api/boards/${f.boardId}`,
      async (route) => {
        const r = await route.fetch();
        const body = (await r.text()).replaceAll('"todo"', JSON.stringify(hostile));
        await route.fulfill({ response: r, body });
      },
    );
    await open(page, f.boardId);
    await expect(page.locator(".column")).toHaveCount(4);
    await expect(page.locator("#pwned")).toHaveCount(0);
    const col = page.locator(".column").nth(1);
    expect(await col.getAttribute("data-col")).toBe(hostile);
    await expect(col.locator(".column-title")).toHaveText("To Do");
    await expect(col.locator('.card:has-text("A")')).toBeVisible();
  });
});
