import { expect, test } from "./fixtures";
import { setup, open, card, box } from "./helpers";

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("controls shown on hover are always shown without one", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
    await expect(page.locator(`.tag-strip [data-filter="${f.tagId}"] .tag-edit`)).toHaveCSS("opacity", "1");
    await expect(page.locator('[data-col-delete="todo"]')).toHaveCSS("opacity", "1");
    await expect(card(page, "todo", "A").locator(".card-archive")).toHaveCSS("opacity", "1");
    await page.locator(`.tag-strip [data-filter="${f.tagId}"] .tag-edit`).tap();
    await expect(page.locator("#popover .popover-name")).toBeVisible();
  });
});

test.describe("logo", () => {
  test("the sidebar shows the mark, which is also the tab icon", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    const logo = page.locator("#sidebar h1 img.logo");
    await expect(logo).toBeVisible();
    expect(await logo.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", (await logo.getAttribute("src"))!);
    const svg = await request.get("/favicon.svg");
    expect(svg.headers()["content-type"]).toContain("image/svg+xml");
  });
});

test.describe("icon buttons", () => {
  test("card and column-header icons have a hit area of at least 1.5rem, clear of the title", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A card title long enough to reach the corner buttons of its card", column: "todo" }]);
    for (const size of [{ width: 1920, height: 1080 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await open(page, f.boardId);
      const rem = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
      const c = page.locator(".card").first();
      for (const sel of [".card .card-archive", ".card .card-delete", ".column-header .column-archive", ".column-header .column-delete"]) {
        const b = await box(page.locator(`.column[data-col="todo"] ${sel}`).first());
        expect(b.width).toBeGreaterThanOrEqual(1.5 * rem - 0.5);
        expect(b.height).toBeGreaterThanOrEqual(1.5 * rem - 0.5);
      }
      // The two card buttons don't overlap each other or the title's text.
      const archive = await box(c.locator(".card-archive"));
      const del = await box(c.locator(".card-delete"));
      expect(archive.x + archive.width).toBeLessThanOrEqual(del.x + 0.5);
      const textRight = await c.locator(".card-title").evaluate((el) => {
        const r = document.createRange();
        r.selectNodeContents(el);
        return Math.max(...[...r.getClientRects()].map((x) => x.right));
      });
      expect(textRight).toBeLessThanOrEqual(archive.x + 0.5);
    }
  });
});

test.describe("primary buttons", () => {
  test("the drawer has one primary button while the tag picker is open", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const primaries = page.locator("#drawer button.primary:visible");
    // An existing card: the log's Add.
    await card(page, "todo", "A").click();
    await page.click("#tag-toggle");
    await expect(page.locator("#new-tag-create")).toBeVisible();
    await expect(primaries).toHaveCount(1);
    await expect(primaries).toHaveId("log-add");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    // A new card: the drawer's Create.
    await page.click('[data-add="todo"]');
    await page.click("#tag-toggle");
    await expect(page.locator("#new-tag-create")).toBeVisible();
    await expect(primaries).toHaveCount(1);
    await expect(primaries).toHaveId("drawer-create");
  });
});

test.describe("section labels", () => {
  test("the split window's labels look like the drawer's section labels", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Epic", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "Epic").click();
    await page.click("#drawer-split");
    const label = page.locator('#split-modal label[for="split-column"]');
    await expect(label).toBeVisible();
    const style = (el: Element) => {
      const s = getComputedStyle(el);
      return [s.fontSize, s.fontWeight, s.textTransform, s.letterSpacing, s.color].join(" ");
    };
    expect(await label.evaluate(style)).toBe(await page.locator(".drawer-section h4").first().evaluate(style));
  });
});
