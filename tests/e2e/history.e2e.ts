import { expect, test } from "./fixtures";
import { setup, open, cardData, cardExists, card, box } from "./helpers";

test.describe("history", () => {
  test("lists the board's snapshots and restores the board, with Undo", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Kept", column: "todo" }]);
    await open(page, f.boardId);
    await page.click("#history-toggle");
    await expect(page.locator("#history-toggle")).toHaveText("← Back to board");
    await expect(page.locator("#board-search-box")).toBeHidden(); // nothing to search
    await expect(page.locator(".snapshots-section .empty")).toHaveText("No snapshots of this board yet.");
    const { data_dir } = await (await request.get("/api/info")).json();
    await expect(page.locator(".snapshots-section .data-dir")).toHaveText(
      `Data folder: ${data_dir}. No daily copies to another folder: set a backup folder in Settings, the cog at the top of the sidebar.`,
    );

    await page.getByRole("button", { name: "Take snapshot" }).click();
    const rows = page.locator(".snapshots-table .history-row");
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator(".col-reason")).toHaveText("Taken by hand");
    await expect(rows.first().locator(".col-cards")).toHaveText("1 card");

    // Changes made after the snapshot, here by someone else.
    await request.delete(`/api/cards/${f.cards.Kept}`);
    const later = await (await request.post(`/api/boards/${f.boardId}/cards`, { data: { title: "Later" } })).json();

    // No confirm: the toast offers Undo, and the snapshot taken first is listed.
    await rows.first().getByRole("button", { name: "Restore" }).click();
    await expect(page.locator("#toast-message")).toContainText("Board restored to");
    await expect(rows).toHaveCount(2);
    await expect(rows.first().locator(".col-reason")).toHaveText("Before a restore");
    expect(await cardExists(request, f.cards.Kept)).toBe(true);
    expect(await cardExists(request, later.id)).toBe(false);

    await page.click("#toast-undo");
    await expect.poll(() => cardExists(request, later.id)).toBe(true);
    expect(await cardExists(request, f.cards.Kept)).toBe(false);

    await page.click("#history-toggle");
    await expect(card(page, "backlog", "Later")).toBeVisible();
    await expect(page.locator(".card", { hasText: "Kept" })).toHaveCount(0);
  });

  test("lists recent changes from everyone; Revert undoes one, and refuses when it changed since", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.patch(`/api/cards/${f.cards.A}`, {
      data: { column_id: "done" },
      headers: { "X-Evelane-On-Behalf": "user" },
    });
    await open(page, f.boardId);
    await page.click("#history-toggle");
    const rows = page.locator(".changes-table .history-row");
    await expect(rows.first().locator(".col-what")).toHaveText('Moved #1 "A" to Done');
    await expect(rows.first().locator(".col-who")).toHaveText("Agent, for You");

    await rows.first().getByRole("button", { name: "Revert" }).click();
    await expect(page.locator("#toast-message")).toHaveText('Undo: Moved #1 "A" to Done');
    await expect(rows.first().locator(".col-what")).toHaveText('Undo: Moved #1 "A" to Done');
    await expect(rows.first().locator(".col-who")).toHaveText("You");
    await expect(rows.nth(1).locator(".reverted")).toHaveText("Undone");
    await expect.poll(async () => (await cardData(request, f.cards.A)).column_id).toBe("todo");

    // Changed again since: reverting the undo (a redo) says why and changes nothing.
    await request.patch(`/api/cards/${f.cards.A}`, { data: { column_id: "doing" } });
    await expect(rows.first().locator(".col-what")).toHaveText('Moved #1 "A" to In Progress'); // the list follows live
    await rows.filter({ hasText: 'Undo: Moved #1 "A" to Done' }).getByRole("button", { name: "Revert" }).click();
    await expect(page.locator("#toast-message")).toHaveText(
      `Can't redo: card #1 "A" was changed since (by Agent: Moved #1 "A" to In Progress)`,
    );
    expect((await cardData(request, f.cards.A)).column_id).toBe("doing");
  });

  test("lists every change the journal keeps for the board: the newest 100", async ({ page, request }) => {
    const f = await setup(request, [{ title: "0", column: "todo" }]);
    for (let i = 1; i <= 105; i++) await request.patch(`/api/cards/${f.cards["0"]}`, { data: { title: String(i) } });
    await open(page, f.boardId);
    await page.click("#history-toggle");
    await expect(page.locator(".changes-table .history-row")).toHaveCount(100);
    await expect(page.locator("#changes-heading .count")).toHaveText("100");
    await expect(page.locator(".changes-section .history-hint")).toContainText("the last 100");
    await expect(page.locator(".changes-table .history-row").first().locator(".col-what")).toHaveText('Renamed #1 to "105"');
  });

  test("shows the running version, and no snapshot warning while snapshots work", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post("/api/snapshots");
    await open(page, f.boardId);
    await page.click("#history-toggle");
    await expect(page.locator(".snapshots-table .history-row").first()).toBeVisible();
    await expect(page.locator(".app-version")).toHaveText("Evelane dev");
    await expect(page.locator(".snapshot-failure")).toHaveCount(0);
  });

  test("warns when the latest snapshot failed, with the reason", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    // The server can't be made to fail a snapshot from here: answer for it.
    await page.route("**/api/snapshots", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const real = await (await route.fetch()).json();
      await route.fulfill({
        json: {
          ...real,
          last_attempt: { at: new Date().toISOString(), reason: "hourly", id: null, error: "database or disk is full" },
        },
      });
    });
    await open(page, f.boardId);
    await page.click("#history-toggle");
    const warning = page.locator(".snapshots-section .snapshot-failure");
    await expect(warning).toBeVisible();
    await expect(warning).toHaveAttribute("role", "alert");
    await expect(warning).toContainText("The latest snapshot (hourly,");
    await expect(warning).toContainText("failed: database or disk is full");
  });

  test("Archive opens from History, and only snapshots holding the board are listed", async ({ page, request }) => {
    await setup(request, [{ title: "A", column: "todo" }]);
    await request.post("/api/snapshots");
    const other = await setup(request, []);
    await open(page, other.boardId);
    await page.click("#history-toggle");
    await expect(page.locator(".snapshots-section .empty")).toBeVisible(); // the snapshot predates this board
    await page.click("#archive-toggle");
    await expect(page.locator(".archive-view h3", { hasText: "Archived cards" })).toBeVisible();
    await expect(page.locator("#history-toggle")).toHaveText("History");
  });

  test.describe("on a phone", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    test("each snapshot is a stacked row: time and Restore, then why and how many cards", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await request.post("/api/snapshots");
      await open(page, f.boardId);
      await page.locator("#history-toggle").tap();
      const row = page.locator(".snapshots-table .history-row").first();
      await expect(row).toBeVisible();
      await expect(page.locator(".snapshots-table thead")).toBeHidden();
      const when = await box(row.locator(".col-when"));
      const restore = await box(row.getByRole("button", { name: "Restore" }));
      const reason = await box(row.locator(".col-reason"));
      expect(Math.abs(restore.y + restore.height / 2 - (when.y + when.height / 2))).toBeLessThan(8);
      expect(reason.y).toBeGreaterThan(when.y + when.height - 1);
      const panel = await box(page.locator(".history-view"));
      expect(restore.x + restore.width).toBeLessThanOrEqual(panel.x + panel.width);
    });

    test("each change is a stacked row: time and Revert, then who and what", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A card with a rather long title that has to wrap on a phone", column: "todo" }]);
      await open(page, f.boardId);
      await page.locator("#history-toggle").tap();
      const row = page.locator(".changes-table .history-row").first();
      await expect(row).toBeVisible();
      await expect(page.locator(".changes-table thead")).toBeHidden();
      const when = await box(row.locator(".col-when"));
      const revert = await box(row.getByRole("button", { name: "Revert" }));
      const what = await box(row.locator(".col-what"));
      expect(Math.abs(revert.y + revert.height / 2 - (when.y + when.height / 2))).toBeLessThan(8);
      expect(what.y).toBeGreaterThan(when.y + when.height - 1);
      const panel = await box(page.locator(".history-view"));
      expect(revert.x + revert.width).toBeLessThanOrEqual(panel.x + panel.width);
      expect(what.x + what.width).toBeLessThanOrEqual(panel.x + panel.width);
    });
  });
});

test.describe("undo and redo", () => {
  test("Ctrl+Z undoes the user's own changes one by one, and Ctrl+Shift+Z redoes them", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const a = card(page, "todo", "A");
    await a.focus();
    await page.keyboard.press("Alt+ArrowRight");
    await expect(card(page, "doing", "A")).toBeVisible();
    await card(page, "doing", "A").focus();
    await page.keyboard.press("Alt+ArrowRight");
    await expect(card(page, "done", "A")).toBeVisible();
    // An agent's change is not the user's to undo.
    await request.patch(`/api/cards/${f.cards.A}`, { data: { notes: "by the agent" } });

    await page.keyboard.press("Control+z");
    await expect(page.locator("#toast-message")).toHaveText('Undo: Moved #1 "A" to Done');
    await expect(card(page, "doing", "A")).toBeVisible();
    await page.keyboard.press("Control+z");
    await expect(card(page, "todo", "A")).toBeVisible();
    await page.keyboard.press("Control+z");
    await expect(page.locator("#toast-message")).toHaveText("Nothing to undo");
    expect((await cardData(request, f.cards.A)).notes).toBe("by the agent");

    await page.keyboard.press("Control+Shift+z");
    await expect(card(page, "doing", "A")).toBeVisible();
    await expect(page.locator("#toast-message")).toHaveText('Redo: Moved #1 "A" to In Progress');
    await page.keyboard.press("Control+y");
    await expect(card(page, "done", "A")).toBeVisible();
    await page.keyboard.press("Control+Shift+z");
    await expect(page.locator("#toast-message")).toHaveText("Nothing to redo");
  });

  test("in a text field Ctrl+Z is the field's own undo", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").focus();
    await page.keyboard.press("Alt+ArrowRight");
    await expect(card(page, "doing", "A")).toBeVisible();
    await page.click("#board-search");
    await page.keyboard.type("x");
    await page.keyboard.press("Control+z");
    await expect(page.locator("#board-search")).toHaveValue("");
    await expect(page.locator("#toast")).toBeHidden();
    expect((await cardData(request, f.cards.A)).column_id).toBe("doing");
  });
});
