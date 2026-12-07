import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { setup, open, cardOrder, cardData, cardExists, card, drag, box } from "./helpers";

test.describe("card drawer", () => {
  const drawer = (page: Page) => page.locator("#drawer");

  test("opens beside the board and switches card on click", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "backlog" },
    ]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await expect(drawer(page)).toBeVisible();
    await expect(page.locator("#card-title")).toHaveValue("A");
    await expect(page.locator("#drawer-column")).toHaveText("To Do");
    await expect(card(page, "todo", "A")).toHaveClass(/\bopen\b/);
    // The board is not covered by a backdrop: another card is still clickable.
    await card(page, "backlog", "B").click();
    await expect(page.locator("#card-title")).toHaveValue("B");
    await expect(card(page, "backlog", "B")).toHaveClass(/\bopen\b/);
    await expect(card(page, "todo", "A")).not.toHaveClass(/\bopen\b/);
    await page.click("#drawer-close");
    await expect(drawer(page)).toBeHidden();
  });

  test("save status always says whether the shown content is stored", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const status = page.locator("#drawer-status");
    await card(page, "todo", "A").click();
    await expect(status).toHaveText("Saved ✓"); // nothing changed yet
    await page.locator("#card-notes").pressSequentially("x");
    await expect(status).toHaveText("Unsaved changes");
    await expect(status).toHaveText("Saved ✓", { timeout: 3000 });
    // Typing the same text back is not a change.
    await page.locator("#card-title").fill("A");
    await expect(status).toHaveText("Saved ✓");

    // A failed save is reported and stays visible.
    await page.route("**/api/cards/*", (route) =>
      route.request().method() === "PATCH" ? route.abort() : route.continue(),
    );
    await page.locator("#card-notes").pressSequentially("y");
    await expect(status).toHaveText("Save failed", { timeout: 3000 });
    await expect(status).toHaveClass(/\berror\b/);
    await page.unroute("**/api/cards/*");
    await page.locator("#card-notes").pressSequentially("z");
    await expect(status).toHaveText("Saved ✓", { timeout: 3000 });
    await expect(status).not.toHaveClass(/\berror\b/);
  });

  test("the card's per-board number is shown on the card and in the drawer", async ({ page, request }) => {
    // Another board's cards must not affect this board's numbering.
    await setup(request, [{ title: "Other", column: "todo" }]);
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await expect(card(page, "todo", "A").locator(".card-id")).toHaveText("#1");
    await card(page, "todo", "A").click();
    await expect(page.locator("#drawer-card-id")).toHaveText("#1");

    // A new card has no number until it is created.
    await page.click('[data-add="todo"]');
    await expect(page.locator("#drawer-card-id")).toBeHidden();
    await page.fill("#card-title", "N");
    await page.locator("#card-title").press("Enter");
    await expect(page.locator("#drawer-status")).toHaveText("Saved ✓");
    await expect(page.locator("#drawer-card-id")).toHaveText("#2");
    await expect(card(page, "todo", "N").locator(".card-id")).toHaveText("#2");
  });

  test("a new card shows Not created until Enter", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.click('[data-add="todo"]');
    await expect(page.locator("#drawer-status")).toHaveText("Not created");
    await page.fill("#card-title", "N");
    await page.locator("#card-title").press("Enter");
    await expect(page.locator("#drawer-status")).toHaveText("Saved ✓");
  });

  test("title saves when leaving the field; an empty title is reverted", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.fill("#card-title", "Renamed");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await cardData(request, f.cards.A)).title).toBe("Renamed");
    await expect(page.locator("#drawer-status")).toHaveText("Saved ✓");
    await page.fill("#card-title", "   ");
    await page.click("#card-notes");
    await expect(page.locator("#card-title")).toHaveValue("Renamed");
    expect((await cardData(request, f.cards.A)).title).toBe("Renamed");
  });

  test("notes save while typing, on switching card, and on reload", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "todo" },
    ]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.locator("#card-notes").pressSequentially("typed");
    await expect.poll(async () => (await cardData(request, f.cards.A)).notes, { timeout: 3000 }).toBe("typed");

    await page.locator("#card-notes").pressSequentially(" more");
    await card(page, "todo", "B").click(); // switch before the typing delay
    await expect.poll(async () => (await cardData(request, f.cards.A)).notes).toBe("typed more");

    // The drawer shows B before typing into it (on a slow machine A's save
    // lands before the switch completes).
    await expect(page.locator("#card-title")).toHaveValue("B");
    await page.locator("#card-notes").fill("before reload");
    await page.reload();
    await expect.poll(async () => (await cardData(request, f.cards.B)).notes).toBe("before reload");
  });

  test("tags are added and removed immediately, at most 10", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const extra = [];
    for (const n of ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10"]) {
      extra.push(await (await request.post(`/api/boards/${f.boardId}/tags`, { data: { name: n } })).json());
    }
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.click("#tag-toggle");
    const exact = (name: string) => new RegExp(`^${name}(?!\\d)`); // t1, not t10
    for (const t of extra) await page.locator("#tag-chips .tag-chip", { hasText: exact(t.name) }).click();
    await expect.poll(async () => (await cardData(request, f.cards.A)).tag_ids.length).toBe(10);
    await page.locator("#tag-chips .tag-chip", { hasText: /^x$/ }).click();
    await expect(page.locator("#toast-message")).toHaveText("A card can have at most 10 tags.");
    await expect(page.locator("#dialog")).toBeHidden(); // a message, not a window
    await page.locator("#card-tags .tag-chip", { hasText: exact("t1") }).locator(".tag-remove").click();
    await expect.poll(async () => (await cardData(request, f.cards.A)).tag_ids.length).toBe(9);
    await expect(drawer(page)).toBeVisible();
  });

  test("creates a tag from the drawer and assigns it", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.click("#tag-toggle");
    await page.fill("#new-tag-name", "fresh");
    await page.keyboard.press("Enter");
    await expect(page.locator("#card-tags .tag-chip", { hasText: "fresh" })).toBeVisible();
    const d = await (await request.get(`/api/boards/${f.boardId}`)).json();
    const tag = d.tags.find((t: { name: string }) => t.name === "fresh");
    expect((await cardData(request, f.cards.A)).tag_ids).toEqual([tag.id]);
  });

  test("new card: created on Enter in the column, with tags chosen before", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.click('[data-add="doing"]');
    await expect(page.locator("#drawer-create-hint")).toBeVisible();
    await expect(page.locator("#drawer-delete")).toBeHidden();
    await page.click("#tag-toggle");
    await page.locator("#tag-chips .tag-chip", { hasText: /^x$/ }).click();
    await page.fill("#card-notes", "some notes");
    await page.fill("#card-title", "New one");
    await page.locator("#card-title").press("Enter");
    await expect(page.locator("#drawer-delete")).toBeVisible();
    await expect.poll(() => cardOrder(request, f.boardId, "doing")).toBe("New one");
    const d = await (await request.get(`/api/boards/${f.boardId}`)).json();
    expect(d.cards[0].notes).toBe("some notes");
    expect(d.cards[0].tag_ids).toEqual([f.tagId]);
    // Further edits go to the created card.
    await page.fill("#card-notes", "changed");
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await cardData(request, d.cards[0].id)).notes).toBe("changed");
  });

  test("new card: the Create button is enabled by a title and creates the card", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.click('[data-add="todo"]');
    const create = page.locator("#drawer-create");
    await expect(create).toBeVisible();
    await expect(create).toBeDisabled();
    await page.fill("#card-title", "   ");
    await expect(create).toBeDisabled();
    await page.fill("#card-title", "Via button");
    await expect(create).toBeEnabled();
    await create.click();
    await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("Via button");
    await expect(create).toBeHidden(); // the drawer is now editing the card
    await expect(page.locator("#drawer-delete")).toBeVisible();
    await expect(page.locator("#drawer-create-hint")).toBeHidden();
  });

  test("the Create button is not shown when editing", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await expect(page.locator("#drawer-create")).toBeHidden();
  });

  test("new card: closing without Enter creates nothing", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.click('[data-add="todo"]');
    await page.fill("#card-title", "Abandoned");
    await page.click("#drawer-close");
    await expect(drawer(page)).toBeHidden();
    expect((await (await request.get(`/api/boards/${f.boardId}`)).json()).cards).toEqual([]);
  });

  test("delete from the drawer closes it, without a confirm; Undo brings the card back", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "kept" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.click("#drawer-delete");
    await expect(page.locator("#dialog")).toBeHidden(); // no confirm: the toast has Undo
    await expect(drawer(page)).toBeHidden();
    await expect.poll(() => cardExists(request, f.cards.A)).toBe(false);
    await expect(page.locator("#toast-message")).toHaveText("Card #1 deleted");
    await page.click("#toast-undo");
    await expect(card(page, "todo", "A")).toBeVisible();
    const log = (await (await request.get(`/api/cards/${f.cards.A}/events`)).json()) as { text: string }[];
    expect(log.map((e) => e.text)).toEqual(["kept"]);
  });

  test("splitting with delete closes the drawer; the tasks appear", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Epic", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "Epic").click();
    await page.click("#drawer-split");
    await page.fill("#split-tasks", "T1\nT2");
    await page.check("#split-delete");
    await page.click("#split-confirm");
    await expect(drawer(page)).toBeHidden();
    await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("T1T2");
  });

  test("splitting keeps the epic unless the box is ticked", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Epic", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "Epic").click();
    await page.click("#drawer-split");
    await expect(page.locator("#split-delete")).not.toBeChecked();
    await page.fill("#split-tasks", "T1");
    await page.click("#split-confirm");
    await expect(page.locator("#split-modal")).toBeHidden();
    await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("EpicT1");
    await expect(drawer(page)).toBeVisible(); // the epic stays open
    // The box starts unticked every time, even after it was ticked once.
    await page.click("#drawer-split");
    await page.check("#split-delete");
    await page.click("#split-cancel");
    await page.click("#drawer-split");
    await expect(page.locator("#split-delete")).not.toBeChecked();
  });

  test("a card moved by drag updates the open drawer's column", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await request.patch(`/api/cards/${f.cards.A}`, { data: { column_id: "backlog" } });
    // Any reload of the board picks it up; trigger one through a tag toggle.
    await page.click("#tag-toggle");
    await page.locator("#tag-chips .tag-chip", { hasText: /^x$/ }).click();
    await expect(page.locator("#drawer-column")).toHaveText("Backlog");
  });
});

test.describe("click outside the drawer", () => {
  const drawerEl = (page: Page) => page.locator("#drawer");
  const empty = async (page: Page) => {
    const zone = await page.locator('[data-dropzone="todo"]').boundingBox();
    await page.mouse.click(zone!.x + zone!.width / 2, zone!.y + zone!.height - 10);
  };

  test("closes it and keeps the edits; a card switches it instead", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "backlog" },
    ]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.fill("#card-notes", "typed just before");
    await card(page, "backlog", "B").click();
    await expect(drawerEl(page)).toBeVisible();
    await expect(page.locator("#card-title")).toHaveValue("B");
    expect((await cardData(request, f.cards.A)).notes).toBe("typed just before");

    await page.fill("#card-notes", "B notes");
    await empty(page);
    await expect(drawerEl(page)).toBeHidden();
    expect((await cardData(request, f.cards.B)).notes).toBe("B notes");

  });

  test("clicking the board title closes it and still renames the board", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.click("#board-title");
    await expect(drawerEl(page)).toBeHidden();
    const input = page.locator("#board-title input");
    await expect(input).toBeFocused();
    await input.fill("Renamed");
    await input.press("Enter");
    await expect(page.locator("#board-title")).toHaveText("Renamed");
  });

  test("keyboard clicks on drawer controls keep it, even when they redraw the control", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "an entry" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click(); // the last press was outside the drawer
    await page.locator(".log-edit").focus();
    await page.keyboard.press("Enter"); // the edit button is replaced by the editor
    await expect(page.locator("#log-list .log-edit-text")).toBeVisible();
    await expect(drawerEl(page)).toBeVisible();
  });

  test("a board in the sidebar opens it and the drawer closes once", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const other = await setup(request, [{ title: "Elsewhere", column: "todo" }]);
    const name = (await (await request.get(`/api/boards/${other.boardId}`)).json()).board.name;
    await open(page, f.boardId, { sidebarOpen: true });
    await card(page, "todo", "A").click();
    await page.fill("#card-notes", "saved on switch");
    await page.locator(".board-name", { hasText: name }).click();
    await expect(card(page, "todo", "Elsewhere")).toBeVisible();
    await expect(drawerEl(page)).toBeHidden();
    expect((await cardData(request, f.cards.A)).notes).toBe("saved on switch");
  });

  test("the search box, a column's + and dialogs over the drawer keep it", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.click("#board-search");
    await expect(drawerEl(page)).toBeVisible();

    await page.click("#drawer-split");
    await page.click("#split-cancel");
    await expect(drawerEl(page)).toBeVisible();
    await page.click("#drawer-split");
    await page.mouse.click(5, 300); // the window's backdrop
    await expect(page.locator("#split-modal")).toBeHidden();
    await expect(drawerEl(page)).toBeVisible();

    await page.click('[data-add="backlog"]');
    await expect(drawerEl(page)).toBeVisible();
    await expect(page.locator("#drawer-create")).toBeVisible();
  });

  test("selecting text in the drawer and letting go over the board keeps it", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.patch(`/api/cards/${f.cards.A}`, { data: { notes: "some notes to select" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    const notes = await page.locator("#card-notes").boundingBox();
    const title = await page.locator("#board-title").boundingBox();
    await page.mouse.move(notes!.x + 10, notes!.y + 10);
    await page.mouse.down();
    await page.mouse.move(title!.x + 5, title!.y + 5, { steps: 5 });
    await page.mouse.up();
    await expect(drawerEl(page)).toBeVisible();
  });

  test("a new card closes when empty, and stays open once it has a title", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.click('[data-add="todo"]');
    await empty(page);
    await expect(drawerEl(page)).toBeHidden();

    await page.click('[data-add="todo"]');
    await page.fill("#card-title", "Half typed");
    await empty(page);
    await expect(drawerEl(page)).toBeVisible();
    await expect(page.locator("#card-title")).toHaveValue("Half typed");
  });

  test("a column's or a tag's popover keeps it, and the press that closes the popover only closes it", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.click('[data-col-color="todo"]');
    await expect(page.locator("#popover")).toBeVisible();
    await expect(drawerEl(page)).toBeVisible();
    await page.keyboard.press("Escape"); // closes the popover first
    await expect(page.locator("#popover")).toBeHidden();
    await expect(drawerEl(page)).toBeVisible();

    await page.locator(`[data-filter="${f.tagId}"]`).click({ button: "right" });
    await expect(page.locator("#popover")).toBeVisible();
    await expect(drawerEl(page)).toBeVisible();
    await empty(page);
    await expect(page.locator("#popover")).toBeHidden();
    await expect(drawerEl(page)).toBeVisible();
    await empty(page);
    await expect(drawerEl(page)).toBeHidden();
  });

  test("in the archive, the table keeps it and a click outside the table closes it", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "Old", column: "todo" },
      { title: "Older", column: "todo" },
    ]);
    for (const t of ["Older", "Old"]) await request.patch(`/api/cards/${f.cards[t]}`, { data: { archived: true } });
    await open(page, f.boardId);
    await page.click("#archive-toggle");
    const rowTitles = page.locator(".archive-row .col-title");
    await page.locator(".archive-row", { hasText: "Older" }).click();
    await expect(drawerEl(page)).toBeVisible();

    await page.locator(".sort-header", { hasText: "Title" }).click();
    await expect(rowTitles).toHaveText(["Old", "Older"]);
    await expect(drawerEl(page)).toBeVisible();
    await page.locator(".archive-table td.col-tags").first().click(); // a plain cell
    await expect(drawerEl(page)).toBeVisible();
    await expect(page.locator("#card-title")).toHaveValue("Old"); // the row's card opened

    await page.locator(".archive-header h3").click();
    await expect(drawerEl(page)).toBeHidden();
  });

  test("a tag chip filters and closes it", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.locator(`[data-filter="${f.tagId}"] .tag-filter`).click();
    await expect(drawerEl(page)).toBeHidden();
    await expect(page.locator(`[data-filter="${f.tagId}"]`)).toHaveClass(/with/);
  });
});

test.describe("drawer layout", () => {
  test("a long log scrolls the drawer and never shrinks the title or the notes", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A card with a long log", column: "todo" }]);
    await request.patch(`/api/cards/${f.cards["A card with a long log"]}`, { data: { notes: "Some notes" } });
    for (let i = 0; i < 30; i++) {
      await request.post(`/api/cards/${f.cards["A card with a long log"]}/events`, { data: { text: `Entry ${i}` } });
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await open(page, f.boardId);
    await card(page, "todo", "A card with a long log").click();
    await expect(page.locator("#log-list .log-entry")).toHaveCount(30);
    const body = page.locator(".drawer-body");
    expect(await body.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
    for (const sel of ["#card-title", "#card-notes"]) {
      const el = page.locator(sel);
      expect(await el.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1);
    }
    const title = await box(page.locator("#card-title"));
    expect(title.height).toBeGreaterThan(20);
  });
});
