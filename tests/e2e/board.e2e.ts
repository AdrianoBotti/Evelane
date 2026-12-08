import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { setup, open, columnTitles, cardOrder, card, drag, settled, flushTimers, box } from "./helpers";

test.describe("columns", () => {
  test("dragging a column header moves the column and its cards", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const first = await box(page.locator(".column").first());
    const header = await box(page.locator('[data-col-drag="done"]'));
    await drag(page, { x: header.x + 30, y: header.y + header.height / 2 }, { x: first.x + 10, y: first.y + 20 });
    await expect
      .poll(() => columnTitles(request, f.boardId))
      .toEqual(["Done", "Backlog", "To Do", "In Progress"]);
    expect(await cardOrder(request, f.boardId, "todo")).toBe("A");
    await expect(page.locator(".column-header h3")).toContainText(["Done", "Backlog", "To Do", "In Progress"]);
  });
});

test.describe("columns and tags in place", () => {
  const boardData = async (request: APIRequestContext, boardId: number) =>
    (await (await request.get(`/api/boards/${boardId}`)).json()) as {
      columns: { id: string; title: string; color: string }[];
      tags: { id: number; name: string; color: string }[];
    };
  const popover = (page: Page) => page.locator("#popover");

  test("a column is renamed in its header: Enter saves, Escape cancels, a taken name is refused", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await page.click('[data-col-title="todo"]');
    const input = page.locator('[data-col="todo"] .rename-input');
    await expect(input).toBeFocused();
    await input.fill("Next");
    await input.press("Enter");
    await expect(page.locator('[data-col-title="todo"]')).toHaveText("Next");
    expect((await boardData(request, f.boardId)).columns.find((c) => c.id === "todo")!.title).toBe("Next");

    await page.click('[data-col-title="todo"]');
    await input.fill("Ignored");
    await input.press("Escape");
    await expect(page.locator('[data-col-title="todo"]')).toHaveText("Next");

    await page.click('[data-col-title="todo"]');
    await input.fill("done");
    await input.press("Enter");
    await expect(page.locator("#toast-message")).toHaveText('Column "done" already exists on this board.');
    await expect(page.locator('[data-col-title="todo"]')).toHaveText("Next");
    await expect(page.locator("#dialog")).toBeHidden();
  });

  test("a column's color is picked in its popover, which stays open", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.click('[data-col-color="todo"]');
    await expect(popover(page)).toBeVisible();
    await expect(page.locator('[data-col-color="todo"]')).toHaveAttribute("aria-expanded", "true");
    await popover(page).locator('.swatch[data-swatch="pink"]').click();
    await expect.poll(async () => (await boardData(request, f.boardId)).columns.find((c) => c.id === "todo")!.color).toBe("#d347b2");
    await expect(popover(page).locator('.swatch[data-swatch="pink"]')).toHaveAttribute("aria-pressed", "true");
    // A second click on the dot closes it.
    await page.click('[data-col-color="todo"]');
    await expect(popover(page)).toBeHidden();
  });

  test("the popover sits next to its anchor, inside the window", async ({ page, request }) => {
    const f = await setup(request, []);
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, f.boardId);
    await page.click('[data-col-color="backlog"]');
    const a = await box(page.locator('[data-col-color="backlog"]'));
    const p = await box(popover(page));
    expect(p.y).toBeGreaterThanOrEqual(a.y + a.height - 1);
    expect(p.y - (a.y + a.height)).toBeLessThan(20);
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(p.x + p.width).toBeLessThanOrEqual(390);
  });

  test("a new column is named in place at the end of the row", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.click("[data-add-column]");
    const input = page.locator(".new-column .rename-input");
    await input.press("Escape");
    await expect(page.locator(".new-column")).toHaveCount(0);

    await page.click("[data-add-column]");
    await input.fill("To Do");
    await input.press("Enter");
    await expect(page.locator("#toast-message")).toHaveText('Column "To Do" already exists on this board.');
    await expect(input).toHaveValue("To Do"); // what was typed is kept
    await input.fill("Review");
    await input.press("Enter");
    await expect(page.locator(".new-column")).toHaveCount(0);
    await expect(page.locator(".column-header h3").last()).toContainText("Review");
    expect(await columnTitles(request, f.boardId)).toEqual(["Backlog", "To Do", "In Progress", "Done", "Review"]);
    await expect(page.locator(".columns > :last-child")).toHaveClass(/add-column/);
  });

  test("a tag's popover is reached by keyboard, renames it and changes its color", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    const chipEl = page.locator(`.tag-strip [data-filter="${f.tagId}"]`);
    await chipEl.locator(".tag-filter").focus();
    await page.keyboard.press("Tab");
    const edit = chipEl.locator(".tag-edit");
    await expect(edit).toBeFocused();
    await expect(edit).toHaveCSS("opacity", "1");
    await page.keyboard.press("Enter");
    const name = popover(page).locator(".popover-name");
    await expect(name).toBeFocused();
    await name.fill("renamed");
    await name.press("Enter");
    await expect(chipEl.locator(".tag-name")).toHaveText("renamed");
    await expect(card(page, "todo", "A").locator(".card-tag")).toHaveText("renamed");
    await popover(page).locator('.swatch[data-swatch="green"]').click();
    await expect.poll(async () => (await boardData(request, f.boardId)).tags[0].color).toBe("#34915d");
    await page.keyboard.press("Escape");
    await expect(popover(page)).toBeHidden();
    await expect(edit).toBeFocused(); // back where it came from
  });

  test("a tag name typed in the popover is saved when it closes, and dropped on Escape", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    const chipEl = page.locator(`.tag-strip [data-filter="${f.tagId}"]`);
    await chipEl.click({ button: "right" });
    await popover(page).locator(".popover-name").fill("kept");
    await page.click(".tag-strip-label"); // a press outside
    await expect(popover(page)).toBeHidden();
    await expect.poll(async () => (await boardData(request, f.boardId)).tags[0].name).toBe("kept");

    await chipEl.click({ button: "right" });
    await popover(page).locator(".popover-name").fill("dropped");
    await page.keyboard.press("Escape");
    await expect(popover(page)).toBeHidden();
    expect((await boardData(request, f.boardId)).tags[0].name).toBe("kept");
  });

  test("tabbing out of a tag's popover closes it and saves the name", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    await page.locator(`.tag-strip [data-filter="${f.tagId}"]`).click({ button: "right" });
    await popover(page).locator(".popover-name").fill("tabbed");
    await popover(page).click({ position: { x: 3, y: 3 } }); // its padding keeps it open
    await flushTimers(page); // the focusout check has run
    await expect(popover(page)).toBeVisible();
    await page.locator("#popover .danger").focus(); // the last control
    await page.keyboard.press("Tab");
    await expect(popover(page)).toBeHidden();
    await expect.poll(async () => (await boardData(request, f.boardId)).tags[0].name).toBe("tabbed");
  });

  test("Escape in a column rename cancels it and keeps the open card", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.focus('[data-col-title="todo"]');
    await page.keyboard.press("Enter"); // a keyboard click keeps the drawer
    await expect(page.locator('[data-col="todo"] .rename-input')).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-col-title="todo"]')).toHaveText("To Do");
    await expect(page.locator("#drawer")).toBeVisible();
  });

  test("a name typed for a tag being deleted is dropped", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    const edit = page.locator(`[data-tag-edit="${f.tagId}"]`);
    await edit.focus();
    await page.keyboard.press("Enter");
    await popover(page).locator(".popover-name").fill("not saved");
    await popover(page).locator("button", { hasText: "Delete tag" }).click();
    await expect(page.locator("#toast-message")).toHaveText('Tag "x" deleted');
    await page.click("#toast-undo");
    await expect.poll(async () => (await boardData(request, f.boardId)).tags.map((t) => t.name)).toEqual(["x"]);
  });

  test("a column with cards isn't offered for delete; an empty one goes at once, with Undo", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await page.locator('[data-col="todo"]').hover();
    await page.click('[data-col-delete="todo"]');
    await expect(page.locator("#toast-message")).toHaveText('Column "To Do" has cards: move or archive them first.');
    await expect(page.locator("#dialog")).toBeHidden();
    await page.locator('[data-col="backlog"]').hover();
    await page.click('[data-col-delete="backlog"]');
    await expect(page.locator("#dialog")).toBeHidden(); // no confirm: the toast has Undo
    await expect(page.locator('[data-col="backlog"]')).toHaveCount(0);
    await expect(page.locator("#toast-message")).toHaveText('Column "Backlog" deleted');
    await page.click("#toast-undo");
    await expect(page.locator("[data-col]").first()).toHaveAttribute("data-col", "backlog");
  });

  test("the confirm and split windows share one layout", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId, { sidebarOpen: true });
    // The board's delete is the one confirm left.
    await page.locator(".board-item.active .board-name").hover();
    await page.locator(".board-item.active .board-delete").click();
    await expect(page.locator("#dialog-title")).toHaveText(/^Delete board /);
    await expect(page.locator("#dialog-actions button").first()).toBeFocused(); // Cancel
    const confirm = await page.locator("#dialog .modal-card").evaluate((e) => [getComputedStyle(e).width, e.firstElementChild!.tagName]);
    await page.keyboard.press("Escape");
    await card(page, "todo", "A").click();
    await page.click("#drawer-split");
    const split = await page.locator("#split-modal .modal-card").evaluate((e) => [getComputedStyle(e).width, e.firstElementChild!.tagName]);
    expect(split).toEqual(confirm);
    await expect(page.locator("#split-modal .modal-actions button")).toHaveText(["Cancel", "Split"]);
  });
});

test.describe("preferences", () => {
  test("reload keeps the open board and the sidebar state", async ({ page, request }) => {
    const other = await setup(request, []);
    const f = await setup(request, []);
    await open(page, other.boardId);
    await expect(page.locator("#sidebar")).toHaveClass(/collapsed/);
    await page.click("#sidebar-toggle");
    await page.locator(".board-item").filter({ has: page.locator(`text=e2e`) }).last().locator(".board-name").click();
    const name = (await (await request.get(`/api/boards/${f.boardId}`)).json()).board.name;
    await expect(page.locator("#board-title")).toHaveText(name);

    await page.reload();
    await expect(page.locator("#board-title")).toHaveText(name);
    await expect(page.locator("#sidebar")).not.toHaveClass(/collapsed/);
  });

  test("falls back to the first board when the saved one is gone", async ({ page, request }) => {
    await setup(request, []); // at least one board remains
    const f = await setup(request, []);
    await request.delete(`/api/boards/${f.boardId}`);
    await open(page, f.boardId);
    const boards = await (await request.get("/api/boards")).json();
    await expect(page.locator("#board-title")).toHaveText(boards[0].name);
  });
});

test.describe("filter bar and add column", () => {
  const chip = (page: Page, tagId: number) => page.locator(`.tag-chip[data-filter="${tagId}"]`);

  test("Reset shows only while a filter or a search is on", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    await expect(page.locator(".filter-tags .tag-strip-label")).toHaveText("Tags");
    await expect(page.locator(".tag-reset")).toHaveCount(0);
    await chip(page, f.tagId).locator(".tag-filter").click();
    await expect(page.locator(".tag-reset")).toBeVisible();
    await page.click(".tag-reset");
    await expect(page.locator(".tag-reset")).toHaveCount(0);
    await page.fill("#board-search", "A");
    await expect(page.locator(".tag-reset")).toBeVisible();
  });

  for (const size of [
    { name: "desktop", width: 1600, height: 900 },
    { name: "phone", width: 390, height: 844 },
  ]) {
    test(`Created by is a row of its own, hidden until Settings show it, and shown while it filters (${size.name})`, async ({ page, request }) => {
      const f = await setup(request, [{ title: "By agent", column: "todo" }]);
      await request.delete(`/api/tags/${f.tagId}`);
      await request.post(`/api/boards/${f.boardId}/cards`, {
        data: { title: "By person", column_id: "todo" },
        headers: { "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" },
      });
      await page.setViewportSize({ width: size.width, height: size.height });
      try {
        await open(page, f.boardId);
        // No tags and Created by hidden: no filter bar at all.
        await expect(page.locator(".filter-bar")).toBeHidden();
        await expect(page.locator("[data-created-by]")).toHaveCount(0);

        await request.patch("/api/settings", { data: { show_created_by: true } });
        await page.reload();
        const row = page.locator(".filter-bar .creator-filter");
        await expect(row.locator(".tag-strip-label")).toHaveText("Created by");
        const rowBox = (await row.boundingBox())!;
        expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(size.width);
        await page.getByLabel("Created by").selectOption({ label: "A person" });
        await expect(page.locator('[data-dropzone="todo"] .card-title')).toHaveText(["By person"]);

        // Hidden by the setting, it stays while it filters, with Reset.
        await request.patch("/api/settings", { data: { show_created_by: false } });
        await page.reload();
        await expect(page.locator("[data-created-by]")).toHaveValue("human");
        await page.click("[data-filter-reset]");
        await expect(page.locator('[data-dropzone="todo"] .card-title')).toHaveCount(2);
        await expect(page.locator("[data-created-by]")).toHaveCount(0);
      } finally {
        await request.patch("/api/settings", { data: { show_created_by: false } });
      }
    });
  }

  test("desktop: wrapped tag chips line up under the first chip, not under the label", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    for (let i = 0; i < 24; i++) await request.post(`/api/boards/${f.boardId}/tags`, { data: { name: `a fairly long tag name ${i}` } });
    try {
      await request.patch("/api/settings", { data: { show_created_by: true } });
      await page.setViewportSize({ width: 1280, height: 900 });
      await open(page, f.boardId);
      const chips = page.locator(".filter-tags .tag-chip");
      await expect(chips).toHaveCount(25);
      const xs = await chips.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().left)));
      const ys = await chips.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
      expect(new Set(ys).size).toBeGreaterThan(1); // they wrap
      const lineStarts = xs.filter((_, i) => i === 0 || ys[i] !== ys[i - 1]);
      expect(new Set(lineStarts).size).toBe(1); // every line starts at the same x
      const labelBox = (await page.locator(".filter-tags .tag-strip-label").boundingBox())!;
      expect(lineStarts[0]).toBeGreaterThan(labelBox.x + labelBox.width);
      // The Created by row's select starts where the chips do: one column.
      const select = (await page.locator("[data-created-by]").boundingBox())!;
      expect(Math.abs(select.x - lineStarts[0])).toBeLessThanOrEqual(1);
    } finally {
      await request.patch("/api/settings", { data: { show_created_by: false } });
    }
  });

  test("phone: the tags row is one line that scrolls sideways", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    for (let i = 0; i < 12; i++) await request.post(`/api/boards/${f.boardId}/tags`, { data: { name: `tag ${i}` } });
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, f.boardId);
    const items = page.locator(".filter-tags .filter-items");
    const chips = items.locator(".tag-chip");
    await expect(chips).toHaveCount(13);
    const ys = await chips.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
    expect(new Set(ys).size).toBe(1);
    expect(await items.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    // Reset stays in view at the row's end while the chips scroll.
    await chips.first().locator(".tag-filter").click();
    const reset = (await page.locator(".filter-tags .tag-reset").boundingBox())!;
    expect(reset.x + reset.width).toBeLessThanOrEqual(390);
    const bar = (await page.locator(".filter-bar").boundingBox())!;
    expect(bar.height).toBeLessThan(60);
  });

  test("a tag is deleted from its popover without a confirm; Undo puts it back on its cards", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    await chip(page, f.tagId).hover();
    await chip(page, f.tagId).locator(".tag-edit").click();
    await page.locator("#popover button", { hasText: "Delete tag" }).click();
    await expect(page.locator("#dialog")).toBeHidden(); // no confirm: the toast has Undo
    await expect(page.locator("#popover")).toBeHidden();
    await expect(chip(page, f.tagId)).toHaveCount(0);
    const d = await (await request.get(`/api/boards/${f.boardId}`)).json();
    expect(d.tags).toEqual([]);
    await expect(card(page, "todo", "A").locator(".card-tag")).toHaveCount(0);
    await expect(page.locator("#toast-message")).toHaveText('Tag "x" deleted');
    await page.click("#toast-undo");
    await expect(chip(page, f.tagId)).toBeVisible();
    await expect(card(page, "todo", "A").locator(".card-tag")).toHaveText("x");
  });

  test("the add-column button is a slim button that ends the columns row", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const add = page.locator(".columns > :last-child");
    await expect(add).toHaveClass(/add-column/);
    const b = await box(add);
    const col = await box(page.locator(".column").first());
    expect(b.width).toBeLessThan(col.width / 4);
    await add.click();
    await expect(page.locator(".new-column .rename-input")).toBeFocused();
  });

  test("a column dragged to the end lands before the add-column button", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const header = await box(page.locator('[data-col-drag="backlog"]'));
    const last = await box(page.locator(".column").last());
    await drag(page, { x: header.x + 30, y: header.y + header.height / 2 }, { x: last.x + last.width - 10, y: last.y + 20 });
    await expect
      .poll(() => columnTitles(request, f.boardId))
      .toEqual(["To Do", "In Progress", "Done", "Backlog"]);
    await expect(page.locator(".columns > :last-child")).toHaveClass(/add-column/);
  });
});

test.describe("redesign", () => {
  const drawerEl = (page: Page) => page.locator("#drawer");
  test("the theme follows the system setting", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const look = () =>
      page.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        return { scheme: root.colorScheme, bg: getComputedStyle(document.body).backgroundColor };
      });
    await page.emulateMedia({ colorScheme: "dark" });
    await open(page, f.boardId);
    const dark = await look();
    expect(dark.scheme).toBe("dark");
    await page.emulateMedia({ colorScheme: "light" });
    // The client hears the system change as an event: wait for it.
    await expect.poll(async () => (await look()).scheme).toBe("light");
    const light = await look();
    expect(light.bg).not.toBe(dark.bg);
  });

  test("the theme button cycles System, Light and Dark, and the choice survives a reload", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const scheme = () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
    const button = page.locator("#theme-toggle");
    await page.emulateMedia({ colorScheme: "dark" });
    await open(page, f.boardId);
    await expect(button).toHaveAttribute("aria-label", "Theme: System. Switch to Light");
    expect(await scheme()).toBe("dark");

    await button.click();
    await expect(button).toHaveAttribute("data-theme", "light");
    expect(await scheme()).toBe("light");
    // A saved choice wins over the system, from the first paint after a reload.
    await page.reload();
    await expect(button).toHaveAttribute("data-theme", "light");
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");

    await button.focus();
    await page.keyboard.press("Enter");
    await expect(button).toHaveAttribute("aria-label", "Theme: Dark. Switch to System");
    await page.emulateMedia({ colorScheme: "light" });
    expect(await scheme()).toBe("dark");

    // Back to System: the system's setting applies again, and follows it live.
    await button.click();
    await expect(button).toHaveAttribute("data-theme", "system");
    expect(await scheme()).toBe("light");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(scheme).toBe("dark");
  });

  test("the theme button stays on the title row at the far right", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    for (const size of [{ width: 1920, height: 1080 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await open(page, f.boardId);
      const button = (await page.locator("#theme-toggle").boundingBox())!;
      const title = (await page.locator("#board-title").boundingBox())!;
      const toolbar = (await page.locator("#board-toolbar").boundingBox())!;
      expect(Math.abs(button.y + button.height / 2 - (title.y + title.height / 2))).toBeLessThan(button.height / 2);
      expect(toolbar.x + toolbar.width - (button.x + button.width)).toBeLessThan(40);
    }
  });

  // Every element but the columns area (which scrolls) stays inside the
  // viewport, and the page itself never scrolls sideways.
  const overflowing = (page: Page) =>
    page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      const bad: string[] = [];
      if (document.documentElement.scrollWidth > width) bad.push(`page ${document.documentElement.scrollWidth}`);
      for (const el of document.querySelectorAll("body *")) {
        if (el.closest(".columns, .collapsed, .hidden")) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.left < -0.5 || r.right > width + 0.5) {
          bad.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${[...el.classList].join(".")} ${Math.round(r.left)}..${Math.round(r.right)}`);
        }
      }
      return bad;
    });

  for (const size of [
    { name: "HD", width: 1920, height: 1080 },
    { name: "2K", width: 2560, height: 1440 },
    { name: "phone", width: 390, height: 844 },
  ]) {
    test(`no horizontal overflow at ${size.name}`, async ({ page, request }) => {
      const long = "A rather long name that someone typed without thinking about how wide it gets";
      const f = await setup(request, [
        { title: long, column: "backlog", tagged: true },
        { title: "Archived one", column: "todo", tagged: true },
      ]);
      await request.patch(`/api/boards/${f.boardId}`, { data: { name: long } });
      await request.patch(`/api/tags/${f.tagId}`, { data: { name: "an-unusually-long-tag-name-without-spaces" } });
      await request.patch(`/api/cards/${f.cards["Archived one"]}`, { data: { archived: true } });
      await page.setViewportSize({ width: size.width, height: size.height });
      await open(page, f.boardId);
      expect(await overflowing(page)).toEqual([]);

      await page.click("#sidebar-toggle");
      await expect(page.locator("#sidebar")).not.toHaveClass(/collapsed/);
      await settled(page); // the sidebar's width transition
      expect(await overflowing(page)).toEqual([]);
      // On a phone the sidebar covers the toggle: a tap outside closes it.
      if (size.name === "phone") await page.mouse.click(size.width - 10, size.height - 10);
      else await page.click("#sidebar-toggle");
      await expect(page.locator("#sidebar")).toHaveClass(/collapsed/);

      await card(page, "backlog", long).click();
      await expect(drawerEl(page)).toBeVisible();
      await settled(page); // the drawer's slide-in
      expect(await overflowing(page)).toEqual([]);
      await page.click("#drawer-close");

      await page.click("#archive-toggle");
      await expect(page.locator(".archive-row")).toHaveCount(1);
      expect(await overflowing(page)).toEqual([]);
    });
  }

  test("on a phone the sidebar slides over the board and closes on a tap outside, Esc or a board choice", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const other = await (await request.post("/api/boards", { data: { name: `other ${Date.now()}` } })).json();
    const sidebar = page.locator("#sidebar");
    const savedOpen = () => page.evaluate(() => localStorage.getItem("evelane.sidebarOpen"));
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, f.boardId);
    const boardLeft = async () => (await page.locator("#board").boundingBox())!.x;
    const before = await boardLeft();
    // Collapsed, its controls are out of the tab order.
    await expect(page.locator("#new-board-name")).toBeHidden();
    await page.click("#sidebar-toggle");
    await expect(sidebar).not.toHaveClass(/collapsed/);
    expect(await boardLeft()).toBe(before); // over the board, not beside it
    expect(await savedOpen()).toBe("1");

    // A tap on a card outside the sidebar only closes the sidebar.
    const box = (await card(page, "todo", "A").boundingBox())!;
    await page.mouse.click(box.x + box.width - 10, box.y + 10);
    await expect(sidebar).toHaveClass(/collapsed/);
    await expect(drawerEl(page)).toBeHidden();
    expect(await savedOpen()).toBe("1"); // the overlay's own close is not saved
    await card(page, "todo", "A").click(); // the next tap acts normally
    await expect(drawerEl(page)).toBeVisible();
    await page.click("#drawer-close");

    await page.click("#sidebar-toggle");
    await expect(sidebar).not.toHaveClass(/collapsed/);
    await page.keyboard.press("Escape");
    await expect(sidebar).toHaveClass(/collapsed/);

    await page.click("#sidebar-toggle");
    await page.locator(".board-name", { hasText: other.name }).click();
    await expect(sidebar).toHaveClass(/collapsed/);
    await expect(page.locator("#board-title")).toHaveText(other.name);
  });

  test("on a wide screen the sidebar sits beside the board and stays open", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId, { sidebarOpen: true });
    const sidebar = await page.locator("#sidebar").boundingBox();
    const board = await page.locator("#board").boundingBox();
    expect(board!.x).toBeGreaterThanOrEqual(sidebar!.x + sidebar!.width - 1);
    await page.mouse.click(board!.x + board!.width - 20, board!.y + board!.height - 20);
    await expect(page.locator("#sidebar")).not.toHaveClass(/collapsed/);
  });
});

test.describe("design tokens", () => {
  const rootSize = (page: Page) =>
    page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));

  test("the root size is 16px at HD, scales up to 2K, and stays readable on a phone", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await open(page, f.boardId);
    expect(await rootSize(page)).toBeCloseTo(16, 1);
    await page.setViewportSize({ width: 2560, height: 1440 });
    expect(await rootSize(page)).toBeCloseTo(21.33, 1);
    await page.setViewportSize({ width: 2560, height: 1080 }); // wide but short: follows the smaller side
    expect(await rootSize(page)).toBeCloseTo(16, 1);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await rootSize(page)).toBeCloseTo(16, 1);
    // Sizes follow the root: a card's padding is in rem.
    await page.setViewportSize({ width: 2560, height: 1440 });
    const pad = await card(page, "todo", "A").evaluate((e) => parseFloat(getComputedStyle(e).paddingTop));
    expect(pad).toBeCloseTo(12 * (21.333 / 16), 0);
  });

  test("reduced motion turns animations off", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const duration = () =>
      page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--duration").trim());
    await open(page, f.boardId);
    expect(await duration()).toBe("150ms");
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await duration()).toBe("0ms");
  });
});
