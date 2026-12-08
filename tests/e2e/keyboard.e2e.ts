import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { setup, open, columnTitles, cardOrder, cardData, card } from "./helpers";

test.describe("keyboard", () => {
  const ring = (l: ReturnType<Page["locator"]>) =>
    l.evaluate((e) => {
      const s = getComputedStyle(e);
      return [s.outlineStyle, s.outlineWidth, s.outlineColor, s.outlineOffset].join(" ");
    });

  test("a card is reached with Tab, shows its actions, opens with Enter and gets focus back on Escape", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }, { title: "B", column: "todo" }]);
    await open(page, f.boardId);
    await page.locator('[data-add="todo"]').focus();
    await page.keyboard.press("Tab"); // past the column's arrows, minify, archive and delete
    await expect(page.locator('[data-col-left="todo"]')).toBeFocused();
    for (let i = 0; i < 5; i++) await page.keyboard.press("Tab");
    const a = card(page, "todo", "A");
    await expect(a).toBeFocused();
    await expect(a.locator(".card-archive")).toHaveCSS("opacity", "1");
    await expect(a.locator(".card-delete")).toHaveCSS("opacity", "1");
    await expect(a.locator(".card-minify")).toHaveCSS("opacity", "1");
    await expect(card(page, "todo", "B").locator(".card-archive")).toHaveCSS("opacity", "0");
    await page.keyboard.press("Tab"); // into the card: its own actions stay shown
    await expect(a.locator(".card-minify")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(a.locator(".card-archive")).toBeFocused();
    await expect(a.locator(".card-delete")).toHaveCSS("opacity", "1");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(page.locator("#drawer")).toBeVisible();
    await expect(page.locator("#card-title")).toBeFocused();
    await expect(page.locator("#card-title")).toHaveValue("A");
    await page.keyboard.press("Escape");
    await expect(page.locator("#drawer")).toBeHidden();
    await expect(a).toBeFocused();
    await page.keyboard.press(" "); // Space opens it too
    await expect(page.locator("#drawer")).toBeVisible();
  });

  test("a mouse click on a card shows no ring and leaves its actions to hover", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const a = card(page, "todo", "A");
    await a.locator(".card-title").click();
    await expect(page.locator("#drawer")).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(a.locator(".card-delete")).toHaveCSS("opacity", "0");
    await expect(a).toHaveCSS("outline-style", "none");
  });

  test("an archived card's row opens with Enter and gets focus back on Escape", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.patch(`/api/cards/${f.cards.A}`, { data: { archived: true } });
    await open(page, f.boardId);
    await page.click("#archive-toggle");
    const row = page.locator(`[data-archived-card="${f.cards.A}"]`);
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#card-title")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#drawer")).toBeHidden();
    await expect(row).toBeFocused();
  });

  test("a column's actions show while its header has keyboard focus", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const archive = page.locator('[data-col-archive="todo"]');
    await expect(archive).toHaveCSS("opacity", "0");
    await page.locator('[data-col-color="todo"]').focus();
    await page.keyboard.press("Tab");
    await expect(page.locator('[data-col-title="todo"]')).toBeFocused();
    await expect(archive).toHaveCSS("opacity", "1");
    await expect(page.locator('[data-col-delete="todo"]')).toHaveCSS("opacity", "1");
  });

  test("a board in the sidebar is renamed and deleted by keyboard", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    const item = page.locator(".board-item.active");
    await expect(item.locator(".board-rename")).toHaveCSS("opacity", "0");
    await item.locator(".board-name").focus();
    await page.keyboard.press("Tab");
    await expect(item.locator(".board-rename")).toBeFocused();
    await expect(item.locator(".board-rename")).toHaveCSS("opacity", "1");
    await expect(item.locator(".board-delete")).toHaveCSS("opacity", "1");
    await page.keyboard.press("Enter");
    const input = item.locator(".rename-input");
    await expect(input).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(input).toBeHidden();
    await page.locator(".board-item.active .board-name").focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(page.locator(".board-item.active .board-delete")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#dialog")).toBeHidden();
  });

  test("the board's name is a button: Enter renames it and the focus comes back to it", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.locator("#sidebar-toggle").focus();
    await page.keyboard.press("Tab");
    const btn = page.locator("#board-title button");
    await expect(btn).toBeFocused();
    await page.keyboard.press("Enter");
    const input = page.locator("#board-title .rename-input");
    await expect(input).toBeFocused();
    await input.fill("Keyed");
    await page.keyboard.press("Enter");
    await expect(page.locator("#board-title button")).toHaveText("Keyed");
    await expect(page.locator("#board-title button")).toBeFocused();
    await expect.poll(async () => (await (await request.get(`/api/boards/${f.boardId}`)).json()).board.name).toBe("Keyed");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape"); // cancels the rename
    await expect(page.locator("#board-title button")).toHaveText("Keyed");
    await expect(page.locator("#board-title button")).toBeFocused();
  });

  test("Escape in the tag picker closes the picker only; Enter adds the one matching tag", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/boards/${f.boardId}/tags`, { data: { name: "other" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.click("#tag-toggle");
    await expect(page.locator("#tag-search")).toBeFocused();
    await page.keyboard.type("oth");
    await page.keyboard.press("Enter");
    await expect(page.locator("#card-tags")).toContainText("other");
    await expect.poll(async () => (await cardData(request, f.cards.A)).tag_ids.length).toBe(1);
    await page.keyboard.press("Escape");
    await expect(page.locator("#tag-picker")).toBeHidden();
    await expect(page.locator("#drawer")).toBeVisible();
    await expect(page.locator("#tag-toggle")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#drawer")).toBeHidden();
  });

  test("Ctrl+Enter in the task list splits", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Epic", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "Epic").click();
    await page.click("#drawer-split");
    await page.keyboard.type("one");
    await page.keyboard.press("Enter"); // a new line, not a split
    await page.keyboard.type("two");
    await expect(page.locator("#split-modal")).toBeVisible();
    await page.keyboard.press("Control+Enter");
    await expect(page.locator("#split-modal")).toBeHidden();
    await expect(card(page, "todo", "one")).toBeVisible();
    await expect(card(page, "todo", "two")).toBeVisible();
  });

  test("Escape in the new board field clears it", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    const input = page.locator("#new-board-name");
    await input.fill("half typed");
    await input.press("Escape");
    await expect(input).toHaveValue("");
    await expect(input).not.toBeFocused();
  });

  test("one focus ring on cards, buttons and fields", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await page.locator('[data-col-right="todo"]').focus();
    await page.keyboard.press("Tab");
    const button = await ring(page.locator('[data-col-minify="todo"]'));
    expect(button.startsWith("solid")).toBe(true);
    await page.locator('[data-col-delete="todo"]').focus();
    await page.keyboard.press("Tab");
    expect(await ring(card(page, "todo", "A"))).toBe(button);
    await page.keyboard.press("/");
    expect(await ring(page.locator("#board-search"))).toBe(button);
  });
});

test.describe("moving without dragging", () => {
  test("Alt+arrows move a focused card between columns and within one, keeping focus", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "todo" },
      { title: "X", column: "doing" },
      { title: "Y", column: "doing" },
    ]);
    await open(page, f.boardId);
    const url = page.url();
    await card(page, "todo", "B").focus();
    // Right: the next column, at the same height (second place).
    await page.keyboard.press("Alt+ArrowRight");
    await expect(card(page, "doing", "B")).toBeFocused();
    expect(await cardOrder(request, f.boardId, "doing")).toBe("XBY");
    await page.keyboard.press("Alt+ArrowUp");
    await expect.poll(() => cardOrder(request, f.boardId, "doing")).toBe("BXY");
    await expect(card(page, "doing", "B")).toBeFocused();
    // Quick presses all count: each move starts from where the last one left the card.
    await page.keyboard.press("Alt+ArrowDown");
    await page.keyboard.press("Alt+ArrowDown");
    await expect.poll(() => cardOrder(request, f.boardId, "doing")).toBe("XYB");
    await page.keyboard.press("Alt+ArrowLeft");
    await page.keyboard.press("Alt+ArrowLeft");
    await expect(card(page, "backlog", "B")).toBeFocused();
    // At the first column Left does nothing, and doesn't go back in history.
    await page.keyboard.press("Alt+ArrowLeft");
    await expect.poll(() => cardOrder(request, f.boardId, "backlog")).toBe("B");
    await expect(card(page, "backlog", "B")).toBeFocused();
    expect(page.url()).toBe(url);
  });

  test("a column's arrows keep focus through its moves, landing on the other one at an edge", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    // The first column has no left arrow, the last no right one.
    await expect(page.locator('[data-col-left="backlog"]')).toHaveCount(0);
    await expect(page.locator('[data-col-right="done"]')).toHaveCount(0);
    await page.locator('[data-col-right="doing"]').focus();
    await expect(page.locator('[data-col-right="doing"]')).toHaveCSS("opacity", "1"); // shown on keyboard focus
    await page.keyboard.press("Enter");
    await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["Backlog", "To Do", "Done", "In Progress"]);
    // Now last: no right arrow, and focus moves to the left one.
    await expect(page.locator('[data-col-right="doing"]')).toHaveCount(0);
    await expect(page.locator('[data-col-left="doing"]')).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["Backlog", "To Do", "In Progress", "Done"]);
    await expect(page.locator('[data-col-left="doing"]')).toBeFocused();
  });

  test("Alt+left and right on a column's header buttons move the column", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.locator('[data-col-title="todo"]').focus();
    await page.keyboard.press("Alt+ArrowRight");
    await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["Backlog", "In Progress", "To Do", "Done"]);
    await expect(page.locator('[data-col-title="todo"]')).toBeFocused();
    await page.keyboard.press("Alt+ArrowLeft");
    await page.keyboard.press("Alt+ArrowLeft");
    await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["To Do", "Backlog", "In Progress", "Done"]);
  });

  test("the drawer's column name opens a picker that moves the card", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }, { title: "B", column: "done" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    const picker = page.locator("#drawer-column");
    await expect(picker).toHaveText("To Do");
    await picker.click();
    const pop = page.locator("#popover");
    await expect(pop.locator(".popover-column.selected")).toHaveText("To Do");
    await expect(pop.locator(".popover-column.selected")).toBeFocused();
    await expect(pop.getByRole("button", { name: "Move to top" })).toBeDisabled();
    await pop.getByRole("button", { name: "Done" }).click();
    await expect(pop).toBeHidden();
    await expect(picker).toHaveText("Done");
    await expect(picker).toBeFocused();
    expect(await cardOrder(request, f.boardId, "done")).toBe("BA");
    // Top of its column, by keyboard; Escape closes the picker, then the drawer.
    await page.keyboard.press("Enter");
    await pop.getByRole("button", { name: "Move to top" }).click();
    await expect.poll(() => cardOrder(request, f.boardId, "done")).toBe("AB");
    await picker.click();
    await page.keyboard.press("Escape");
    await expect(pop).toBeHidden();
    await expect(page.locator("#drawer")).toBeVisible();
  });

  test("a new card's column can be changed before it is created", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.locator('[data-add="todo"]').click();
    await page.locator("#drawer-column").click();
    await page.locator("#popover").getByRole("button", { name: "In Progress" }).click();
    await expect(page.locator("#drawer-column")).toHaveText("In Progress");
    await page.locator("#card-title").fill("New one");
    await page.keyboard.press("Enter");
    await expect.poll(() => cardOrder(request, f.boardId, "doing")).toBe("New one");
  });

  test("an archived card's column can't be picked until it is restored", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.patch(`/api/cards/${f.cards.A}`, { data: { archived: true } });
    await open(page, f.boardId);
    await page.locator("#archive-toggle").click();
    await page.locator(`[data-archived-card="${f.cards.A}"]`).click();
    await expect(page.locator("#drawer-column")).toBeDisabled();
  });

  test.describe("on a touch screen", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    test("the column's header arrows move it, and the drawer moves a card", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "backlog" }]);
      await open(page, f.boardId);
      await expect(page.locator('[data-col-left="backlog"]')).toHaveCount(0);
      const right = page.locator('[data-col-right="backlog"]');
      await expect(right).toHaveCSS("opacity", "1"); // touch: always shown
      await right.tap();
      await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["To Do", "Backlog", "In Progress", "Done"]);
      await right.tap();
      await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["To Do", "In Progress", "Backlog", "Done"]);
      await card(page, "backlog", "A").tap();
      await page.locator("#drawer-column").tap();
      await page.locator("#popover").getByRole("button", { name: "Done" }).tap();
      await expect.poll(() => cardOrder(request, f.boardId, "done")).toBe("A");
      await expect(page.locator("#drawer-column")).toHaveText("Done");
    });
  });
});
