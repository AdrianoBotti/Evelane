import { expect, test } from "./fixtures";
import { setup, open, card, box } from "./helpers";

test.describe("Settings: board display", () => {
  test("always showing the controls and the Created by row, from Settings", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    try {
      await open(page, f.boardId, { sidebarOpen: true });
      await page.mouse.move(0, 0);
      const controls = [".card-delete", ".card-archive", ".card-minify", ".column-archive", ".column-minify"];
      for (const sel of controls) await expect(page.locator(sel).first()).toHaveCSS("opacity", "0");
      await expect(page.locator("[data-created-by]")).toHaveCount(0);

      await page.click("#settings-toggle");
      await page.fill("#settings-name", "draft"); // a switch keeps a typed draft
      await page.check("#settings-controls-always");
      await expect(page.locator("#toast-message")).toHaveText("Settings saved");
      await expect(page.locator("#settings-name")).toHaveValue("draft");
      await expect(page.locator("#settings-controls-always")).toBeChecked();
      await page.check("#settings-created-by");
      await expect(page.locator("[data-created-by]")).toBeVisible(); // the board redraws at once
      expect(await (await request.get("/api/settings")).json()).toMatchObject({ person_name: "You", controls_always: true, show_created_by: true });
      await page.keyboard.press("Escape");
      await page.mouse.move(0, 0);
      for (const sel of controls) await expect(page.locator(sel).first()).toHaveCSS("opacity", "1");

      // Saved in the database: a reload keeps it.
      await page.reload();
      await expect(page.locator(".card-delete").first()).toHaveCSS("opacity", "1");
      await expect(page.locator("[data-created-by]")).toBeVisible();
      await page.click("#settings-toggle");
      await page.uncheck("#settings-controls-always");
      await page.mouse.move(0, 0);
      await expect(page.locator(".card-delete").first()).toHaveCSS("opacity", "0");
    } finally {
      await request.patch("/api/settings", { data: { controls_always: false, show_created_by: false } });
    }
  });
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("controls shown on hover are always shown without one", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
    await expect(page.locator(`.tag-strip [data-filter="${f.tagId}"] .tag-dots`)).toHaveCSS("opacity", "1");
    await expect(page.locator(`.tag-strip [data-filter="${f.tagId}"] .tag-count`)).toHaveCSS("opacity", "1");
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

test.describe("tag chips", () => {
  const LONG = "A rather long tag name: it wraps on a phone, not on a desktop";

  // The widest line of an element's text, as the page lays it out.
  const widest = (el: Element) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const lines = new Map<number, [number, number]>();
    for (const r of range.getClientRects()) {
      const k = Math.round(r.top);
      const l = lines.get(k);
      lines.set(k, l ? [Math.min(l[0], r.left), Math.max(l[1], r.right)] : [r.left, r.right]);
    }
    return { lines: lines.size, width: Math.max(...[...lines.values()].map(([a, b]) => b - a)) };
  };

  test("a tag that wraps hugs its longest line, and unwraps when there is room again", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const tag = await (await request.post(`/api/boards/${f.boardId}/tags`, { data: { name: LONG } })).json();
    await request.patch(`/api/cards/${f.cards.A}`, { data: { tag_ids: [tag.id, f.tagId] } });
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, f.boardId);
    const long = card(page, "todo", "A").locator(".card-tag", { hasText: "rather long" });
    await expect(long).toHaveClass(/\bwrapped\b/);
    const text = await long.evaluate(widest);
    expect(text.lines).toBeGreaterThan(1);
    const pad = await long.evaluate((el) => {
      const s = getComputedStyle(el);
      return parseFloat(s.paddingLeft) + parseFloat(s.paddingRight);
    });
    // As wide as its text, not as the card.
    expect((await box(long)).width).toBeLessThanOrEqual(text.width + pad + 1.5);
    await expect(card(page, "todo", "A").locator(".card-tag", { hasText: /^x$/ })).not.toHaveClass(/\bwrapped\b/);
    // The filter bar's chip too.
    const name = page.locator(`.tag-strip [data-filter="${tag.id}"] .tag-name`);
    await expect(page.locator(`.tag-strip [data-filter="${tag.id}"]`)).toHaveClass(/\bwrapped\b/);
    expect((await box(name)).width).toBeLessThanOrEqual((await name.evaluate(widest)).width + 1.5);

    await page.setViewportSize({ width: 1920, height: 1080 });
    await expect(long).not.toHaveClass(/\bwrapped\b/);
    expect((await long.evaluate(widest)).lines).toBe(1);
  });

  test("a filter chip keeps no room for its hidden ⋯: it shows where the count was", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    const chip = page.locator(`.tag-strip [data-filter="${f.tagId}"]`);
    const edit = chip.locator(".tag-edit");
    const [c, name, count] = [await box(chip), await box(chip.locator(".tag-name")), await box(edit.locator(".tag-count"))];
    // About as much room after the count as before the name (⋯ may be a bit wider than one digit).
    const after = c.x + c.width - (count.x + count.width);
    expect(after).toBeGreaterThanOrEqual(name.x - c.x - 1);
    expect(after).toBeLessThanOrEqual(name.x - c.x + 8);
    await expect(edit.locator(".tag-dots")).toHaveCSS("opacity", "0");
    await chip.hover();
    await expect(edit.locator(".tag-dots")).toHaveCSS("opacity", "1");
    await expect(edit.locator(".tag-count")).toHaveCSS("opacity", "0");
    expect((await box(chip)).width).toBeCloseTo(c.width, 0);
    // The name filters; the count's place, showing ⋯ under the mouse, edits.
    await chip.locator(".tag-name").click();
    await expect(chip).toHaveClass(/\bwith\b/);
    await edit.click();
    await expect(page.locator("#popover .popover-name")).toBeVisible();
    // Screen readers hear the count with the name, once.
    await expect(chip.locator(".tag-filter")).toHaveAccessibleName("x (1 card)");
  });
});

test.describe("search box", () => {
  test("its placeholder fits a phone; screen readers still hear what it searches", async ({ page, request }) => {
    const f = await setup(request, []);
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, f.boardId);
    const search = page.locator("#board-search");
    await expect(search).toHaveAttribute("placeholder", "Search");
    await expect(search).toHaveAccessibleName("Search cards and tags");
    // The placeholder's text fits the field's box.
    const fits = await search.evaluate((el: HTMLInputElement) => {
      const s = getComputedStyle(el);
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
      return ctx.measureText(el.placeholder).width <= el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    });
    expect(fits).toBe(true);
    // The theme button keeps the title row's right end.
    const theme = await box(page.locator("#theme-toggle"));
    expect(390 - (theme.x + theme.width)).toBeLessThan(32);
  });
});
