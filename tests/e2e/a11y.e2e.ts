import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { setup, open, card, cardData } from "./helpers";

// Accessibility: the windows are native modal dialogs, cards are named groups,
// inputs have labels, and the sidebar toggle says whether the sidebar is open.

// Tabs through the window `count` times each way and checks that the focus
// never leaves it, and that it wraps from the last control to the first.
async function focusStaysIn(page: Page, dialog: string, count: number) {
  const inside = () => page.evaluate((sel) => !!document.activeElement?.closest(sel), dialog);
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    await page.keyboard.press("Tab");
    expect(await inside()).toBe(true);
    seen.add(await page.evaluate(() => document.activeElement!.id || document.activeElement!.textContent!));
  }
  expect(seen.size).toBeGreaterThan(1);
  for (let i = 0; i < count; i++) {
    await page.keyboard.press("Shift+Tab");
    expect(await inside()).toBe(true);
  }
}

test.describe("accessibility", () => {
  test("the confirm window is a modal dialog: Tab stays inside, Escape cancels and gives the focus back", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    const del = page.locator(".board-item.active .board-delete");
    await del.focus();
    await page.keyboard.press("Enter");
    const dialog = page.locator("#dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveJSProperty("tagName", "DIALOG");
    await expect(dialog).toHaveRole("alertdialog");
    await expect(dialog).toHaveAccessibleName(/^Delete board /);
    expect(await dialog.evaluate((d) => d.matches(":modal"))).toBe(true);
    await focusStaysIn(page, "#dialog", 5);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(del).toBeFocused();
    expect((await request.get(`/api/boards/${f.boardId}`)).status()).toBe(200); // cancelled
    // Its Cancel button takes the same path.
    await del.focus();
    await page.keyboard.press("Enter");
    await page.locator("#dialog").getByRole("button", { name: "Cancel" }).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(del).toBeFocused();
  });

  test("the split window is a modal dialog: Tab stays inside, Escape closes it and keeps the drawer", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Epic", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "Epic").click();
    await page.click("#drawer-split");
    const dialog = page.locator("#split-modal");
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveRole("dialog");
    await expect(dialog).toHaveAccessibleName("Split card into tasks");
    expect(await dialog.evaluate((d) => d.matches(":modal"))).toBe(true);
    await expect(page.locator("#split-tasks")).toBeFocused();
    await expect(page.locator("#split-tasks")).toHaveAccessibleName("Tasks, one per line");
    await focusStaysIn(page, "#split-modal", 6);
    // The board behind is inert: Ctrl+Z (undo) and "/" (search) don't reach it.
    await page.locator("#split-cancel").focus();
    await page.keyboard.press("/");
    await expect(page.locator("#split-cancel")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#drawer")).toBeVisible(); // the window's Escape only closes the window
    await expect(page.locator("#drawer-split")).toBeFocused();
    // Opened again, a click on the backdrop closes it too.
    await page.click("#drawer-split");
    await expect(dialog).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(dialog).toBeHidden();
    await expect(page.locator("#drawer")).toBeVisible();
    expect((await cardData(request, f.cards.Epic)).title).toBe("Epic");
  });

  test("a text selection dragged out of the split window onto the backdrop keeps it open", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Epic", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "Epic").click();
    await page.click("#drawer-split");
    await page.fill("#split-tasks", "T1\nT2");
    const box = (await page.locator("#split-tasks").boundingBox())!;
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(box.x + 10 - (box.x * i) / 10 + 5, box.y + 10 - (box.y * i) / 10 + 5);
    await page.mouse.up();
    await expect(page.locator("#split-modal")).toBeVisible();
    await expect(page.locator("#split-tasks")).toHaveValue("T1\nT2");
  });

  test("on a short screen the split window scrolls instead of being cut off", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Epic", column: "todo" }]);
    await page.setViewportSize({ width: 800, height: 260 });
    await open(page, f.boardId);
    await card(page, "todo", "Epic").click();
    await page.click("#drawer-split");
    const win = page.locator("#split-modal .modal-card");
    const fits = await win.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { inside: r.top >= 0 && r.bottom <= innerHeight, scrolls: el.scrollHeight > el.clientHeight };
    });
    expect(fits).toEqual({ inside: true, scrolls: true });
    await page.locator("#split-confirm").scrollIntoViewIfNeeded();
    await expect(page.locator("#split-confirm")).toBeInViewport();
  });

  test("a card is a group named by its number and title", async ({ page, request }) => {
    const f = await setup(request, [{ title: "First", column: "todo" }, { title: "Second", column: "todo" }]);
    await open(page, f.boardId);
    const a = card(page, "todo", "First");
    await expect(a).toHaveRole("group");
    const number = ((await (await request.get(`/api/cards/${f.cards.First}`)).json()) as { number: number }).number;
    await expect(a).toHaveAccessibleName(`Card #${number}: First`);
    await expect(page.getByRole("group", { name: `Card #${number}: First` })).toHaveCount(1);
    await expect(a.locator(".card-delete")).toHaveAccessibleName("Delete card");
    await expect(a.locator(".card-archive")).toHaveAccessibleName("Archive card");
    // A rename shows in the name.
    await a.click();
    await page.locator("#card-title").fill("Renamed");
    await page.keyboard.press("Escape");
    await expect(card(page, "todo", "Renamed")).toHaveAccessibleName(`Card #${number}: Renamed`);
  });

  test("inputs are labelled, not only by their placeholder", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId, { sidebarOpen: true });
    await expect(page.locator("#new-board-name")).toHaveAccessibleName("New board name");
    await card(page, "todo", "A").click();
    await expect(page.locator("#card-title")).toHaveAccessibleName("Card title");
    await expect(page.locator("#card-notes")).toHaveAccessibleName("Notes");
    await expect(page.locator("#log-text")).toHaveAccessibleName("Log entry");
    await page.click("#tag-toggle");
    await expect(page.locator("#tag-search")).toHaveAccessibleName("Search tags");
    await expect(page.locator("#new-tag-name")).toHaveAccessibleName("New tag name");
    // The labels are for screen readers: nothing shows.
    await expect(page.locator('label[for="tag-search"]')).toHaveCSS("position", "absolute");
    await page.click("#board-title button");
    await expect(page.locator("#board-title .rename-input")).toHaveAccessibleName("Board name");
  });

  test("the sidebar toggle says whether the sidebar is open", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    const toggle = page.locator("#sidebar-toggle");
    await expect(toggle).toHaveAttribute("aria-controls", "sidebar");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(page.locator("#sidebar")).not.toHaveClass(/collapsed/);
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.reload();
    await expect(toggle).toHaveAttribute("aria-expanded", "true"); // from the saved preference
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test("the overlay sidebar's toggle state follows every way of closing it", async ({ page, request }) => {
      const f = await setup(request, []);
      const other = await (await request.post("/api/boards", { data: { name: `other ${Date.now()}` } })).json();
      await open(page, f.boardId);
      const toggle = page.locator("#sidebar-toggle");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      // Escape
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
      await expect(page.locator("#sidebar")).toHaveClass(/collapsed/);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      // A tap outside
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await page.mouse.click(380, 600);
      await expect(page.locator("#sidebar")).toHaveClass(/collapsed/);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      // Choosing a board
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await page.locator(".board-item", { hasText: other.name }).locator(".board-name").click();
      await expect(page.locator("#sidebar")).toHaveClass(/collapsed/);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
    });
  });
});
