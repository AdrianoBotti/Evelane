import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { setup, open, card, settled, box } from "./helpers";

test.describe("archive", () => {
  const toolbarButton = (page: Page) => page.locator("#archive-toggle");
  const rows = (page: Page) => page.locator(".archive-row");
  const archivedTitles = async (request: APIRequestContext, boardId: number) =>
    ((await (await request.get(`/api/boards/${boardId}/archived`)).json()) as { title: string }[])
      .map((c) => c.title)
      .sort()
      .join("");

  test("archive from the drawer, then Undo", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "done" },
      { title: "B", column: "done" },
    ]);
    await open(page, f.boardId);
    await expect(toolbarButton(page)).toHaveText("Archive (0)");
    await card(page, "done", "A").click();
    await page.click("#drawer-archive");
    await expect(page.locator("#drawer")).toBeHidden();
    await expect(card(page, "done", "A")).toHaveCount(0);
    await expect(toolbarButton(page)).toHaveText("Archive (1)");
    await expect(page.locator("#toast-message")).toHaveText("Card #1 archived");
    await page.click("#toast-undo");
    await expect(card(page, "done", "A")).toBeVisible();
    await expect(page.locator("#toast")).toBeHidden();
    await expect(toolbarButton(page)).toHaveText("Archive (0)");
  });

  test("the card's archive button archives at once, with Undo", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "done" },
      { title: "B", column: "done" },
    ]);
    await open(page, f.boardId);
    const a = card(page, "done", "A");
    await a.hover();
    await a.locator(".card-archive").click();
    await expect(page.locator("#dialog")).toBeHidden(); // no confirm: the toast has Undo
    await expect(page.locator("#drawer")).toBeHidden(); // the click didn't open the card
    await expect(a).toHaveCount(0);
    await expect(card(page, "done", "B")).toBeVisible();
    await expect(page.locator("#toast-message")).toHaveText("Card #1 archived");
    expect(await archivedTitles(request, f.boardId)).toBe("A");
    await page.click("#toast-undo");
    await expect(a).toBeVisible();
  });

  test("the archive table lists archived cards, sorts by header, and restores", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "Old", column: "done", tagged: true },
      { title: "Idea", column: "backlog" },
      { title: "Live", column: "todo" },
    ]);
    for (const t of ["Old", "Idea"]) await request.patch(`/api/cards/${f.cards[t]}`, { data: { archived: true } });
    await open(page, f.boardId);
    await toolbarButton(page).click();
    await expect(toolbarButton(page)).toHaveText("← Back to board");
    await expect(page.locator(".column")).toHaveCount(0);
    const titles = rows(page).locator(".col-title");
    const sortBy = (label: string) => page.locator(".sort-header", { hasText: label }).click();
    await expect(page.locator(".archive-table th")).toHaveText(["#", "Title", "Tags", "Column", "Archived▼", ""]);
    await expect(titles).toHaveText(["Idea", "Old"]); // most recently archived first
    await expect(rows(page).filter({ hasText: "Old" }).locator(".col-column")).toHaveText("Done");
    await expect(rows(page).filter({ hasText: "Old" }).locator(".card-tag")).toHaveText("x");

    await sortBy("Title");
    await expect(titles).toHaveText(["Idea", "Old"]);
    await sortBy("Title");
    await expect(titles).toHaveText(["Old", "Idea"]);
    await expect(page.locator('th[aria-sort="descending"]')).toHaveText("Title▼");
    await sortBy("Column"); // board order: Backlog before Done
    await expect(titles).toHaveText(["Idea", "Old"]);
    await sortBy("#");
    await expect(rows(page).locator(".col-number")).toHaveText(["#1", "#2"]);
    await sortBy("Archived");
    await expect(titles).toHaveText(["Idea", "Old"]);
    await sortBy("Archived");
    await expect(titles).toHaveText(["Old", "Idea"]);

    // An archived card opens in the drawer with Restore, and no Split.
    await rows(page).filter({ hasText: "Old" }).click();
    await expect(page.locator("#drawer-column")).toHaveText("Done · Archived");
    await expect(page.locator("#drawer-archive")).toHaveText("Restore");
    await expect(page.locator("#drawer-split")).toBeHidden();
    await page.click("#drawer-archive");
    await expect(titles).toHaveText(["Idea"]);
    await expect(page.locator("#drawer-column")).toHaveText("Done");
    await expect(page.locator("#drawer-archive")).toHaveText("Archive");

    // Restore from the list.
    await rows(page).filter({ hasText: "Idea" }).locator("[data-restore]").click();
    await expect(page.locator(".archive-view .empty")).toHaveText("No archived cards.");

    await toolbarButton(page).click();
    await expect(card(page, "done", "Old")).toBeVisible();
    await expect(card(page, "backlog", "Idea")).toBeVisible();
    await expect(toolbarButton(page)).toHaveText("Archive (0)");
  });

  test("a tag only archived cards use moves to the archive and back on restore", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "Old", column: "done", tagged: true },
      { title: "Live", column: "todo" },
    ]);
    const unused = await (await request.post(`/api/boards/${f.boardId}/tags`, { data: { name: "unused" } })).json();
    await request.patch(`/api/cards/${f.cards.Old}`, { data: { archived: true } });
    await open(page, f.boardId);
    const filterChips = page.locator(".tag-strip [data-filter]");
    // Off the board's filter, but a tag with no cards at all stays.
    await expect(filterChips).toHaveCount(1);
    await expect(page.locator(`.tag-strip [data-filter="${unused.id}"]`)).toBeVisible();

    // Off the tag picker too, until the search names it.
    await card(page, "todo", "Live").click();
    await page.click("#tag-toggle");
    await expect(page.locator("#tag-chips .tag-chip")).toHaveText(["unused"]);
    await page.fill("#tag-search", "x");
    await expect(page.locator("#tag-chips .tag-chip")).toHaveText(["x"]);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(page.locator("#drawer")).toBeHidden();

    // In the archive: its name, the archived cards that have it, and its popover.
    await toolbarButton(page).click();
    const chipEl = page.locator(`.archived-tags [data-archived-tag="${f.tagId}"]`);
    await expect(page.locator(".archived-tags .tag-strip-label")).toHaveText("Archived tags");
    await expect(chipEl.locator(".tag-name")).toHaveText("x");
    await expect(chipEl.locator(".tag-count")).toHaveText("1");
    await chipEl.locator(".tag-edit").focus();
    await page.keyboard.press("Enter");
    const name = page.locator("#popover .popover-name");
    await name.fill("kept");
    await name.press("Enter");
    await expect(chipEl.locator(".tag-name")).toHaveText("kept");
    await expect(rows(page).locator(".card-tag")).toHaveText("kept");
    await page.keyboard.press("Escape");

    // Restoring its card brings it back to the board.
    await rows(page).locator("[data-restore]").click();
    await expect(page.locator(".archived-tags")).toHaveCount(0);
    await toolbarButton(page).click();
    await expect(page.locator(`.tag-strip [data-filter="${f.tagId}"] .tag-name`)).toHaveText("kept");
  });

  test("a saved filter on an archived tag stays visible on the board", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "Old", column: "done", tagged: true },
      { title: "Live", column: "todo" },
    ]);
    await request.put(`/api/boards/${f.boardId}/filters`, { data: { with: [], without: [f.tagId] } });
    await request.patch(`/api/cards/${f.cards.Old}`, { data: { archived: true } });
    await open(page, f.boardId);
    await expect(page.locator(`.tag-strip [data-filter="${f.tagId}"]`)).toHaveClass(/without/);
  });

  test.describe("with the widest time format", () => {
    // US English in a time zone where it is now 10 a.m.: the widest time
    // ("Dec 7, 2026, 10:07 AM"), which CI's browser showed cut off.
    const tenAm = (10 - new Date().getUTCHours() + 24) % 24;
    const offset = tenAm > 12 ? tenAm - 24 : tenAm;
    test.use({ locale: "en-US", timezoneId: `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}` });

    test("long tags and column names wrap in the archive table instead of being cut", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "done" }]);
      const names = ["a rather long tag name for wrapping", "AnUnbrokenTagNameThatIsLongerThanTheCell", "short", "another longish tag"];
      const tagIds: number[] = [];
      for (const name of names) {
        tagIds.push((await (await request.post(`/api/boards/${f.boardId}/tags`, { data: { name } })).json()).id);
      }
      await request.patch(`/api/boards/${f.boardId}/columns/done`, { data: { title: "A column with a long name" } });
      await request.patch(`/api/cards/${f.cards.A}`, { data: { tag_ids: tagIds, archived: true } });
      await page.setViewportSize({ width: 1000, height: 700 });
      await open(page, f.boardId);
      await toolbarButton(page).click();

      // Nothing in the cells is clipped: each fits inside its cell, wrapping onto more lines.
      const cells = [rows(page).locator("td.col-tags"), rows(page).locator("td.col-column")];
      // Polled: measured once the table's layout has settled.
      for (const cell of [...cells, rows(page).locator("td.col-date")]) {
        await expect
          .poll(() => cell.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
          .toBe(true);
      }
      const tagsCell = await box(cells[0]);
      const chips = rows(page).locator(".card-tag");
      await expect(chips).toHaveText(names);
      const tops = new Set<number>();
      for (let i = 0; i < names.length; i++) {
        const chip = await box(chips.nth(i));
        expect(chip.x).toBeGreaterThanOrEqual(tagsCell.x);
        expect(chip.x + chip.width).toBeLessThanOrEqual(tagsCell.x + tagsCell.width + 0.5);
        tops.add(Math.round(chip.y));
      }
      expect(tops.size).toBeGreaterThan(1); // the chips take more than one line
    });
  });

  test("on a phone each archived card is a stacked row that keeps its tags and date", async ({ page, request }) => {
    const titles = ["Keyboard navigation between columns and cards in the archive view", "Short"];
    const f = await setup(request, titles.map((title) => ({ title, column: "done", tagged: true })));
    for (const t of titles) await request.patch(`/api/cards/${f.cards[t]}`, { data: { archived: true } });
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, f.boardId);
    await toolbarButton(page).click();
    await expect(rows(page)).toHaveCount(2);

    const restoreOffsets: number[] = [];
    for (const row of [rows(page).nth(0), rows(page).nth(1)]) {
      const [num, title, tags, column, date, restore] = await Promise.all(
        ["td.col-number", "td.col-title", "td.col-tags", "td.col-column", "td.col-date", "[data-restore]"].map((s) =>
          box(row.locator(s)),
        ),
      );
      // Tags and the date are shown, not hidden.
      await expect(row.locator("td.col-tags .card-tag")).toHaveText(["x"]);
      await expect(row.locator("td.col-date")).not.toBeEmpty();
      for (const b of [tags, date]) expect(b.width).toBeGreaterThan(0);
      // Number, title and Restore share the first line; Restore ends it on the right.
      const rowBox = await box(row);
      expect(num.x).toBeLessThan(title.x);
      expect(title.x + title.width).toBeLessThanOrEqual(restore.x);
      expect(restore.x + restore.width).toBeGreaterThan(rowBox.x + rowBox.width - 20);
      restoreOffsets.push(Math.round(restore.y - rowBox.y));
      // No word breaks mid-way: even the long title fits in three lines.
      expect(title.height).toBeLessThan(80);
      // The meta line sits below the title, in order: column, date, tags.
      for (const b of [column, date, tags]) expect(b.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
      expect(column.x).toBeLessThan(date.x);
      expect(tags.y > date.y || tags.x > date.x).toBe(true);
    }
    // Restore sits in the same place on every row, whatever the title's length.
    expect(restoreOffsets[0]).toBe(restoreOffsets[1]);
    // The header is a "Sort by" line of sort buttons, not column labels.
    await expect(page.locator(".archive-table th:visible")).toHaveText(["#", "Title", "Column", "Archived▼"]);
    const sortBy = await page.locator(".archive-table thead tr").evaluate((el) => getComputedStyle(el, "::before").content);
    expect(sortBy).toBe('"Sort by"');
  });


  test("leaving the archive closes the drawer of an archived card", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "done" }]);
    await request.patch(`/api/cards/${f.cards.A}`, { data: { archived: true } });
    await open(page, f.boardId);
    await toolbarButton(page).click();
    await rows(page).first().click();
    await page.fill("#card-notes", "edited while archived");
    await toolbarButton(page).click();
    await expect(page.locator("#drawer")).toBeHidden();
    await expect(page.locator(".column").first()).toBeVisible();
    const list = (await (await request.get(`/api/boards/${f.boardId}/archived`)).json()) as { notes: string }[];
    expect(list[0].notes).toBe("edited while archived");
  });

  test("bulk archive by tag from its popover, and Undo restores", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo", tagged: true },
      { title: "B", column: "done", tagged: true },
      { title: "C", column: "done" },
    ]);
    await open(page, f.boardId);
    await page.locator(".tag-strip .tag-chip", { hasText: "x" }).click({ button: "right" });
    const archive = page.locator("#popover button", { hasText: "Archive 2 cards" });
    await archive.click();
    await expect(page.locator("#dialog")).toBeHidden(); // no confirm: the toast has Undo
    await expect(page.locator("#popover")).toBeHidden();
    await expect(card(page, "todo", "A")).toHaveCount(0);
    await expect(card(page, "done", "B")).toHaveCount(0);
    await expect(card(page, "done", "C")).toBeVisible();
    await expect(page.locator("#toast-message")).toHaveText("Archived 2 cards");
    expect(await archivedTitles(request, f.boardId)).toBe("AB");

    await page.click("#toast-undo");
    await expect(card(page, "todo", "A")).toBeVisible();
    await expect(card(page, "done", "B")).toBeVisible();
    expect(await archivedTitles(request, f.boardId)).toBe("");
  });

  test("bulk archive by column from its header; an empty column offers nothing", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "done" },
      { title: "B", column: "done" },
      { title: "T", column: "todo" },
    ]);
    await open(page, f.boardId);
    await expect(page.locator('[data-col-archive="backlog"]')).toHaveCount(0);
    // The color popover holds colors and the column's moves, no archive.
    await page.click('[data-col-color="done"]');
    await expect(page.locator("#popover button:not(.swatch)")).toHaveText(["← Move left", "Move right →"]);
    await page.keyboard.press("Escape");

    const archive = page.locator('[data-col-archive="done"]');
    // Neither hovered nor focused (Escape gave the focus back to the color
    // button, which shows the header's buttons): hidden.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.mouse.move(0, 0);
    await expect(archive).toHaveCSS("opacity", "0"); // shown on hover, like a card's buttons
    await page.locator('[data-col="done"]').hover();
    await expect(archive).toHaveCSS("opacity", "1");
    await archive.click();
    await expect(page.locator("#dialog")).toBeHidden(); // no confirm: the toast has Undo
    await expect(page.locator('[data-dropzone="done"] .card')).toHaveCount(0);
    await expect(card(page, "todo", "T")).toBeVisible();
    await expect(toolbarButton(page)).toHaveText("Archive (2)");
    await expect(page.locator("#toast-message")).toHaveText("Archived 2 cards");
    expect(await archivedTitles(request, f.boardId)).toBe("AB");
    await expect(archive).toHaveCount(0); // nothing left to archive
    await expect(page.locator('[data-add="done"]')).toBeFocused(); // the focus stays in the column
    await page.click("#toast-undo");
    await expect(page.locator('[data-dropzone="done"] .card')).toHaveCount(2);
  });

  test("a column's header: + after the count, archive and × on the right", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const header = page.locator('[data-col="todo"] .column-header');
    const count = await box(header.locator(".count"));
    const add = await box(header.locator("[data-add]"));
    const archive = await box(header.locator("[data-col-archive]"));
    const del = await box(header.locator("[data-col-delete]"));
    const h = await box(header);
    expect(add.x).toBeGreaterThan(count.x + count.width - 1);
    expect(add.x - (count.x + count.width)).toBeLessThan(20);
    expect(archive.x).toBeGreaterThan(add.x + 40);
    expect(del.x).toBeGreaterThan(archive.x);
    expect(h.x + h.width - (del.x + del.width)).toBeLessThan(10);
  });
});

test.describe("archive panel", () => {
  test("the panel stays centred when the drawer opens, which overlays it without covering it", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Gone", column: "todo" }]);
    await request.patch(`/api/cards/${f.cards.Gone}`, { data: { archived: true } });
    await page.emulateMedia({ reducedMotion: "reduce" }); // the drawer's slide-in: measure where it ends
    for (const size of [
      { width: 1920, height: 1080 },
      { width: 2560, height: 1440 },
    ]) {
      await page.setViewportSize(size);
      await open(page, f.boardId);
      const gutter = (await box(page.locator(".columns"))).x;
      await page.click("#archive-toggle");
      const panel = page.locator(".archive-view");
      await expect(page.locator(".archive-row")).toHaveCount(1);
      const bg = await panel.evaluate((e) => getComputedStyle(e).backgroundColor);
      expect(bg).not.toBe("rgba(0, 0, 0, 0)");
      const closed = await box(panel);
      // Centered in the board.
      expect(closed.x - gutter).toBeCloseTo(size.width - gutter - (closed.x + closed.width), 0);

      await page.locator(".archive-row").click();
      await expect(page.locator("#drawer")).toBeVisible();
      // It doesn't move, and on a reference screen the drawer covers none of it.
      expect(await box(panel)).toEqual(closed);
      const drawer = await box(page.locator("#drawer"));
      expect(closed.x + closed.width).toBeLessThanOrEqual(drawer.x);
      await page.click("#drawer-close");
      await page.click("#archive-toggle");
    }

    // A medium screen: the panel sits left of where the drawer opens, so the
    // drawer still covers none of it, and it still doesn't move.
    await page.setViewportSize({ width: 1280, height: 720 });
    await open(page, f.boardId);
    await page.click("#archive-toggle");
    const panel = page.locator(".archive-view");
    const closed = await box(panel);
    await page.locator(".archive-row").click();
    await expect(page.locator("#drawer")).toBeVisible();
    expect(await box(panel)).toEqual(closed);
    expect(closed.x + closed.width).toBeLessThanOrEqual((await box(page.locator("#drawer"))).x);
  });

});

test.describe("back to board", () => {
  const look = (page: Page) =>
    page.locator("#archive-toggle").evaluate((el) => {
      const s = getComputedStyle(el);
      return `${s.borderColor} ${s.backgroundColor} ${s.color} ${s.outlineStyle}`;
    });

  test("looks like Archive (N) once the pointer leaves it: no focus ring after a click", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.patch(`/api/cards/${f.cards.A}`, { data: { archived: true } });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, f.boardId);
    const before = await look(page);
    await page.click("#archive-toggle");
    await expect(page.locator("#archive-toggle")).toHaveText("← Back to board");
    await page.mouse.move(0, 0);
    expect(await look(page)).toBe(before);
  });

  test.describe("on a touch screen", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    test("a tap leaves no hover emphasis on it", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await request.patch(`/api/cards/${f.cards.A}`, { data: { archived: true } });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await open(page, f.boardId);
      const before = await look(page);
      await page.locator("#archive-toggle").tap();
      await expect(page.locator("#archive-toggle")).toHaveText("← Back to board");
      expect(await look(page)).toBe(before);
    });
  });
});
