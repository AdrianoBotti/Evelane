import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// Each test builds its own board through the API, then opens it in the UI by
// presetting the saved-board preference.

interface Fixture {
  boardId: number;
  tagId: number;
  cards: Record<string, number>;
}

let seq = 0;

async function setup(
  request: APIRequestContext,
  cards: { title: string; column: string; tagged?: boolean }[],
): Promise<Fixture> {
  const board = await (
    await request.post("/api/boards", { data: { name: `e2e ${Date.now()}-${seq++}` } })
  ).json();
  const tag = await (await request.post(`/api/boards/${board.id}/tags`, { data: { name: "x" } })).json();
  const ids: Record<string, number> = {};
  for (const c of cards) {
    const card = await (
      await request.post(`/api/boards/${board.id}/cards`, {
        data: { title: c.title, column_id: c.column, tag_ids: c.tagged ? [tag.id] : [] },
      })
    ).json();
    ids[c.title] = card.id;
  }
  return { boardId: board.id, tagId: tag.id, cards: ids };
}

async function open(page: Page, boardId: number, opts: { sidebarOpen?: boolean } = {}) {
  await page.addInitScript(
    ([id, sidebar]) => {
      if (sessionStorage.getItem("e2e-init")) return; // only on the first load
      sessionStorage.setItem("e2e-init", "1");
      localStorage.setItem("evelane.board", String(id));
      localStorage.setItem("evelane.sidebarOpen", sidebar ? "1" : "0");
    },
    [boardId, opts.sidebarOpen ?? false] as const,
  );
  await page.goto("/");
  await expect(page.locator(".column").first()).toBeVisible();
}

async function columnTitles(request: APIRequestContext, boardId: number): Promise<string[]> {
  const d = await (await request.get(`/api/boards/${boardId}`)).json();
  return d.columns.map((c: { title: string }) => c.title);
}

async function cardOrder(request: APIRequestContext, boardId: number, column: string): Promise<string> {
  const d = await (await request.get(`/api/boards/${boardId}`)).json();
  return d.cards
    .filter((c: { column_id: string }) => c.column_id === column)
    .map((c: { title: string }) => c.title)
    .join("");
}

// A card on the board (not archived), read with one small request.
async function cardData(request: APIRequestContext, cardId: number) {
  const r = await request.get(`/api/cards/${cardId}`);
  const c = r.ok() ? await r.json() : null;
  if (!c || c.archived_at !== null) throw new Error(`card ${cardId} not on the board`);
  return c as { id: number; title: string; notes: string; column_id: string; tag_ids: number[] };
}

async function cardExists(request: APIRequestContext, cardId: number) {
  try {
    await cardData(request, cardId);
    return true;
  } catch {
    return false;
  }
}

const card = (page: Page, column: string, title: string) =>
  page.locator(`[data-dropzone="${column}"] .card`).filter({
    has: page.locator(".card-title", { hasText: new RegExp(`^${title}$`) }),
  });

// HTML5 drag with small mouse steps: the drop index logic moves the ghost one
// card at a time as the pointer crosses each card's edge band.
async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 5, from.y + 5, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 60 });
  await page.mouse.up();
}

// Waits until no CSS transition or animation runs (a sidebar or drawer sliding in).
async function settled(page: Page) {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
}

// Lets the page run what it queued with setTimeout(0), e.g. a check made
// once focus has settled.
async function flushTimers(page: Page) {
  await page.evaluate(() => new Promise((r) => setTimeout(r)));
}

async function box(locator: ReturnType<Page["locator"]>) {
  const b = await locator.boundingBox();
  if (!b) throw new Error("element not visible");
  return b;
}

/** Counts PATCH requests made while `fn` runs. */
async function patchesDuring(page: Page, fn: () => Promise<void>): Promise<number> {
  let n = 0;
  const onRequest = (r: { method(): string }) => {
    if (r.method() === "PATCH") n++;
  };
  page.on("request", onRequest);
  await fn();
  await page.waitForLoadState("networkidle");
  page.off("request", onRequest);
  return n;
}

test.describe("cards", () => {
  test("reorder inside a column is saved and survives editing another card", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "todo" },
      { title: "C", column: "todo" },
    ]);
    await open(page, f.boardId);
    const a = await box(card(page, "todo", "A"));
    const c = await box(card(page, "todo", "C"));
    await drag(page, { x: c.x + c.width / 2, y: c.y + 10 }, { x: a.x + a.width / 2, y: a.y + 3 });
    await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("CAB");

    await card(page, "todo", "B").click();
    await page.fill("#card-notes", "edited");
    await page.keyboard.press("Escape");
    await expect(page.locator("#drawer")).toBeHidden();
    await expect.poll(async () => (await cardData(request, f.cards.B)).notes).toBe("edited");
    await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("CAB");
    await expect(page.locator('[data-dropzone="todo"] .card-title')).toHaveText(["C", "A", "B"]);
  });

  test("dropping a card in place sends no request", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "todo" },
    ]);
    await open(page, f.boardId);
    const a = await box(card(page, "todo", "A"));
    const n = await patchesDuring(page, () =>
      drag(page, { x: a.x + a.width / 2, y: a.y + 10 }, { x: a.x + a.width / 2, y: a.y + a.height / 2 }),
    );
    expect(n).toBe(0);
    expect(await cardOrder(request, f.boardId, "todo")).toBe("AB");
  });

  test("moves a card to another column", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "todo" },
    ]);
    await open(page, f.boardId);
    const b = await box(card(page, "todo", "B"));
    const zone = await box(page.locator('[data-dropzone="doing"]'));
    await drag(page, { x: b.x + b.width / 2, y: b.y + 10 }, { x: zone.x + zone.width / 2, y: zone.y + 20 });
    await expect.poll(() => cardOrder(request, f.boardId, "doing")).toBe("B");
    expect(await cardOrder(request, f.boardId, "todo")).toBe("A");
  });

  test("with a tag filter, a drop is placed among all cards of the column", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo", tagged: true },
      { title: "B", column: "todo" },
      { title: "C", column: "todo", tagged: true },
    ]);
    await open(page, f.boardId);
    await page.click(`.tag-chip[data-filter="${f.tagId}"] .tag-filter`);
    await expect(card(page, "todo", "B")).toHaveCount(0);
    // A below C (the only other visible card) → after C in the full list.
    const a = await box(card(page, "todo", "A"));
    const c = await box(card(page, "todo", "C"));
    await drag(page, { x: a.x + a.width / 2, y: a.y + 10 }, { x: c.x + c.width / 2, y: c.y + c.height - 3 });
    await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("BCA");
  });

  test("with a tag filter, the only visible card dropped on its own column stays put", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "B", column: "doing" },
      { title: "E", column: "doing", tagged: true },
    ]);
    await open(page, f.boardId);
    await page.click(`.tag-chip[data-filter="${f.tagId}"] .tag-filter`);
    const e = await box(card(page, "doing", "E"));
    const n = await patchesDuring(page, () =>
      drag(page, { x: e.x + e.width / 2, y: e.y + 10 }, { x: e.x + e.width / 2, y: e.y + e.height + 60 }),
    );
    expect(n).toBe(0);
    expect(await cardOrder(request, f.boardId, "doing")).toBe("BE");
  });
});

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

test.describe("filters", () => {
  const chip = (page: Page, tagId: number) => page.locator(`.tag-chip[data-filter="${tagId}"]`);

  test("tag filters survive a reload", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo", tagged: true },
      { title: "B", column: "todo" },
    ]);
    await open(page, f.boardId);
    await chip(page, f.tagId).locator(".tag-filter").click(); // "with"
    await expect(card(page, "todo", "B")).toHaveCount(0);
    await page.reload();
    await expect(chip(page, f.tagId)).toHaveClass(/\bwith\b/);
    await expect(card(page, "todo", "B")).toHaveCount(0);
    await expect(card(page, "todo", "A")).toHaveCount(1);
  });

  test("each board keeps its own filters when switching", async ({ page, request }) => {
    const a = await setup(request, [
      { title: "A1", column: "todo", tagged: true },
      { title: "A2", column: "todo" },
    ]);
    const b = await setup(request, [{ title: "B1", column: "todo", tagged: true }]);
    const nameOf = async (id: number) => (await (await request.get(`/api/boards/${id}`)).json()).board.name;
    await open(page, a.boardId, { sidebarOpen: true });
    await chip(page, a.tagId).locator(".tag-filter").click();
    await chip(page, a.tagId).locator(".tag-filter").click(); // "without"
    await expect(card(page, "todo", "A1")).toHaveCount(0);

    await page.locator(".board-name", { hasText: await nameOf(b.boardId) }).click();
    await expect(page.locator("#board-title")).toHaveText(await nameOf(b.boardId));
    await expect(chip(page, b.tagId)).not.toHaveClass(/\b(with|without)\b/);
    await expect(card(page, "todo", "B1")).toHaveCount(1);

    await page.locator(".board-name", { hasText: await nameOf(a.boardId) }).click();
    await expect(chip(page, a.tagId)).toHaveClass(/\bwithout\b/);
    await expect(card(page, "todo", "A1")).toHaveCount(0);
    await expect(card(page, "todo", "A2")).toHaveCount(1);
  });

  test("Reset clears the saved filters", async ({ page, request }) => {
    const f = await setup(request, [{ title: "B", column: "todo" }]);
    await open(page, f.boardId);
    await chip(page, f.tagId).locator(".tag-filter").click();
    await expect(card(page, "todo", "B")).toHaveCount(0);
    await page.click(".tag-reset");
    await page.reload();
    await expect(card(page, "todo", "B")).toHaveCount(1);
  });

  test("the filter is stored on the server, not in the browser", async ({ page, browser, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo", tagged: true },
      { title: "B", column: "todo" },
    ]);
    await open(page, f.boardId);
    await chip(page, f.tagId).locator(".tag-filter").click();
    await expect
      .poll(async () => (await (await request.get(`/api/boards/${f.boardId}`)).json()).filters)
      .toEqual({ with: [f.tagId], without: [], created_by: null });
    // A fresh browser context shares no storage with the first one.
    const other = await browser.newContext();
    const page2 = await other.newPage();
    await open(page2, f.boardId);
    await expect(chip(page2, f.tagId)).toHaveClass(/\bwith\b/);
    await expect(card(page2, "todo", "B")).toHaveCount(0);
    await other.close();
  });

  test("Created by shows the cards a person or an agent created, is saved, and Reset clears it", async ({ page, browser, request }) => {
    const f = await setup(request, [{ title: "By agent", column: "todo", tagged: true }]);
    const post = (title: string, headers: Record<string, string>) =>
      request.post(`/api/boards/${f.boardId}/cards`, { data: { title, column_id: "todo" }, headers });
    await post("By person", { "X-Evelane-Client": "web" });
    await post("For person", { "X-Evelane-On-Behalf": "user" });
    await open(page, f.boardId);
    const select = page.locator("[data-created-by]");
    // Right after the "Filter" label, before the first tag chip, so it doesn't move as tags come and go.
    const order = await page.locator(".tag-strip").evaluate((el) =>
      [...el.children].map((c) => (c.classList.contains("creator-filter") ? "creator" : c.classList.contains("tag-strip-label") ? "label" : "other")),
    );
    expect(order.slice(0, 2)).toEqual(["label", "creator"]);
    const chip = page.locator(".tag-strip .tag-chip").first();
    if (await chip.count()) {
      expect((await page.locator(".creator-filter").boundingBox())!.x).toBeLessThan((await chip.boundingBox())!.x);
    }
    const shown = () => page.locator('[data-dropzone="todo"] .card-title');
    await expect(select).toHaveValue("");
    await expect(shown()).toHaveText(["By agent", "By person", "For person"]);
    await select.selectOption({ label: "A person" });
    await expect(shown()).toHaveText(["By person"]);
    await select.selectOption({ label: "An agent, on its own" });
    await expect(shown()).toHaveText(["By agent"]);
    await select.selectOption({ label: "An agent, for a person" });
    await expect(shown()).toHaveText(["For person"]);
    await expect(page.locator(".creator-filter")).toHaveClass(/active/);
    await expect
      .poll(async () => (await (await request.get(`/api/boards/${f.boardId}`)).json()).filters.created_by)
      .toBe("agent-for");
    // Saved with the board, so another browser sees it too; a named value set
    // over the API shows as it is.
    await request.put(`/api/boards/${f.boardId}/filters`, { data: { created_by: "human:You" } });
    const other = await browser.newContext();
    const page2 = await other.newPage();
    await open(page2, f.boardId);
    await expect(page2.locator("[data-created-by]")).toHaveValue("human:You");
    await expect(page2.locator('[data-dropzone="todo"] .card-title')).toHaveText(["By person"]);
    await page2.click("[data-filter-reset]");
    await expect(page2.locator("[data-created-by]")).toHaveValue("");
    await expect(page2.locator('[data-dropzone="todo"] .card-title')).toHaveCount(3);
    await expect
      .poll(async () => (await (await request.get(`/api/boards/${f.boardId}`)).json()).filters.created_by)
      .toBeNull();
    await other.close();
  });

  test("on a phone Created by fits in the filter bar and filters", async ({ page, request }) => {
    const f = await setup(request, [{ title: "By agent", column: "todo", tagged: true }]);
    await request.post(`/api/boards/${f.boardId}/cards`, {
      data: { title: "By person", column_id: "todo" },
      headers: { "X-Evelane-Client": "web" },
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, f.boardId);
    const box = (await page.locator(".creator-filter").boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    // Before the tag chips here too (a tagged board).
    await expect(page.locator(".tag-strip > .creator-filter ~ .tag-chip").first()).toBeVisible();
    await page.locator("[data-created-by]").selectOption("human");
    await expect(page.locator('[data-dropzone="todo"] .card-title')).toHaveText(["By person"]);
  });

  test("a saved filter on a deleted tag is ignored", async ({ page, request }) => {
    const f = await setup(request, [{ title: "B", column: "todo" }]);
    await open(page, f.boardId);
    await chip(page, f.tagId).locator(".tag-filter").click();
    await expect(card(page, "todo", "B")).toHaveCount(0);
    await request.delete(`/api/tags/${f.tagId}`);
    await page.reload();
    await expect(card(page, "todo", "B")).toHaveCount(1);
  });
});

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

test.describe("card log", () => {
  const entries = (page: Page) => page.locator("#log-list .log-entry");

  async function events(request: APIRequestContext, cardId: number) {
    return (await (await request.get(`/api/cards/${cardId}/events?all=1`)).json()) as {
      id: number;
      kind: string;
      text: string;
      author: string | null;
      edited_at: string | null;
      edited_by: string | null;
    }[];
  }

  test("adds manual entries as You; Enter adds, Shift+Enter is a new line", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await expect(page.locator("#log-list")).toHaveText("No entries yet.");
    await page.locator("#log-text").click();
    await page.keyboard.type("line one");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("line two");
    await page.keyboard.press("Enter");
    await expect(entries(page)).toHaveCount(1);
    await expect(entries(page).locator(".log-text")).toHaveText("line one\nline two");
    await expect(entries(page).locator(".log-author")).toHaveText("You");
    await expect(page.locator("#log-text")).toHaveValue("");
    await page.fill("#log-text", "second");
    await page.click("#log-add");
    await expect(entries(page).locator(".log-text")).toHaveText(["line one\nline two", "second"]);
    const notes = (await events(request, f.cards.A)).filter((e) => e.kind === "note");
    expect(notes.map((e) => [e.text, e.author])).toEqual([
      ["line one\nline two", "You"],
      ["second", "You"],
    ]);
  });

  test("details shows automatic events, including edits made in the drawer", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "from agent" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await expect(entries(page)).toHaveCount(1);
    await expect(entries(page).locator(".log-author")).toHaveText("Agent");
    await page.fill("#card-title", "B");
    await page.locator("#card-title").blur();
    await expect.poll(async () => (await events(request, f.cards.A)).map((e) => e.kind)).toContain("title");
    await page.check("#log-details");
    await expect(entries(page).locator(".log-text")).toHaveText([
      "Created in To Do",
      "from agent",
      "Title edited",
    ]);
    await expect(page.locator('#log-list .log-entry[data-kind="title"] .log-author')).toHaveText("You");
    // Automatic events can't be deleted.
    await expect(page.locator("#log-list .log-entry.auto .log-delete")).toHaveCount(0);
    await page.uncheck("#log-details");
    await expect(entries(page)).toHaveCount(1);
  });

  test("changes an agent made on the user's instruction show as Agent, for You", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const behalf = { "X-Evelane-On-Behalf": "user" };
    await request.patch(`/api/cards/${f.cards.A}`, { data: { column_id: "done" }, headers: behalf });
    const note = await (
      await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "approved" } })
    ).json();
    await request.patch(`/api/cards/${f.cards.A}/events/${note.id}`, { data: { text: "approved!" }, headers: behalf });
    await open(page, f.boardId);
    await card(page, "done", "A").click();
    await expect(entries(page).locator(".log-author")).toHaveText("Agent");
    await expect(entries(page).locator(".log-edited")).toContainText("Edited by Agent, for You");
    await page.check("#log-details");
    await expect(page.locator('#log-list .log-entry[data-kind="moved"] .log-author')).toHaveText("Agent, for You");
    await expect(page.locator('#log-list .log-entry[data-kind="created"] .log-author')).toHaveText("Agent");
  });

  test("History's Who column fits a long agent label in at most two lines at HD, and on a phone too", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.patch(`/api/cards/${f.cards.A}`, {
      data: { column_id: "done" },
      headers: { "X-Evelane-Agent": "claude-code/claude-sonnet-5-5", "X-Evelane-On-Behalf": "user" },
    });
    await open(page, f.boardId);
    await page.click("#history-toggle");
    const who = page.locator(".changes-table .history-row").first().locator(".col-who");
    await expect(who).toHaveText("Agent claude-code/claude-sonnet-5-5, for You");
    const lines = async () =>
      who.evaluate((el) => {
        const css = getComputedStyle(el);
        const text = el.getBoundingClientRect().height - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
        return Math.round(text / parseFloat(css.lineHeight));
      });
    expect(await lines()).toBeLessThanOrEqual(2);
    const what = (await page.locator(".changes-table .history-row").first().locator(".col-what").boundingBox())!;
    expect(what.width).toBeGreaterThan(200);
    await page.setViewportSize({ width: 390, height: 844 });
    const box = (await who.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  });

  test("names the person from Settings and agents by their header, in the log and History", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    try {
      await open(page, f.boardId, { sidebarOpen: true });
      const cog = page.getByRole("button", { name: "Settings" });
      await expect(cog).toHaveAttribute("title", "Settings");
      await expect(cog).toHaveText("");
      const cogBox = (await cog.boundingBox())!;
      const logoBox = (await page.locator("#sidebar .logo").boundingBox())!;
      expect(cogBox.x).toBeGreaterThan(logoBox.x); // at the right end of the title row
      expect(Math.abs(cogBox.y + cogBox.height / 2 - (logoBox.y + logoBox.height / 2))).toBeLessThan(8);
      await cog.focus();
      await page.keyboard.press("Enter"); // reachable and operable from the keyboard
      await expect(page.locator("#popover .settings")).toBeVisible();
      await expect(page.locator("#settings-toggle")).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator("#settings-name")).toBeFocused();
      await expect(page.locator("#settings-name")).toHaveValue("You");
      await page.fill("#settings-name", "  Ada ");
      await page.keyboard.press("Enter");
      await expect(page.locator("#toast-message")).toHaveText("Settings saved");
      expect((await (await request.get("/api/settings")).json()).person_name).toBe("Ada");
      // Escape drops a draft and gives focus back to the button.
      await page.fill("#settings-name", "Bob");
      await page.keyboard.press("Escape");
      await expect(page.locator("#popover")).toBeHidden();
      await expect(page.locator("#settings-toggle")).toBeFocused();
      expect((await (await request.get("/api/settings")).json()).person_name).toBe("Ada");

      const agent = { "X-Evelane-Agent": "tool/model", "X-Evelane-Session": "s-e2e", "X-Evelane-On-Behalf": "user" };
      await request.patch(`/api/cards/${f.cards.A}`, { data: { column_id: "done" }, headers: agent });
      await card(page, "done", "A").click();
      await page.fill("#log-text", "mine");
      await page.click("#log-add");
      await expect(entries(page).locator(".log-author")).toHaveText("Ada");
      await page.check("#log-details");
      const moved = page.locator('#log-list .log-entry[data-kind="moved"] .log-author');
      await expect(moved).toHaveText("Agent tool/model, for Ada");
      await expect(moved.locator(".actor-kind")).toHaveText("Agent"); // the kind, not just a name
      await expect(moved).toHaveAttribute("title", "Session s-e2e");
      await page.keyboard.press("Escape");
      await page.click("#history-toggle");
      await expect(page.locator(".changes-table .col-who").filter({ hasText: "for Ada" })).toHaveText(["Agent tool/model, for Ada"]);
    } finally {
      await request.patch("/api/settings", { data: { person_name: "You" } });
    }
  });

  test("the backup folder is set in Settings: a refused path says why, a good one shows in History", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const { data_dir } = await (await request.get("/api/info")).json();
    const folder = `${data_dir}/backup-e2e`;
    try {
      await open(page, f.boardId, { sidebarOpen: true });
      await page.click("#settings-toggle");
      await expect(page.locator("#settings-backup")).toHaveValue("");
      await page.fill("#settings-backup", "relative/folder");
      await page.keyboard.press("Enter");
      await expect(page.locator("#settings-error")).toHaveText("backup_dir must be an absolute path");
      await expect(page.locator("#settings-backup")).toHaveValue("relative/folder"); // kept, to fix
      expect((await (await request.get("/api/settings")).json()).backup_dir).toBeNull();
      await page.fill("#settings-backup", folder);
      await page.keyboard.press("Enter");
      await expect(page.locator("#toast-message")).toHaveText("Backup folder set: the latest snapshot was copied there");
      await expect(page.locator("#settings-error")).toBeHidden();
      expect((await (await request.get("/api/settings")).json()).backup_dir).toBe(folder);
      await page.keyboard.press("Escape");
      await page.click("#history-toggle");
      await expect(page.locator(".snapshots-section .data-dir")).toHaveText(`Data folder: ${data_dir}. Daily copies in ${folder}.`);
      // Emptied, the copies stop.
      await page.click("#settings-toggle");
      await page.fill("#settings-backup", "");
      await page.keyboard.press("Enter");
      await expect(page.locator("#toast-message")).toHaveText("Backup folder turned off");
      await expect(page.locator(".snapshots-section .data-dir")).toContainText("No daily copies");
    } finally {
      await request.patch("/api/settings", { data: { backup_dir: null } });
    }
  });

  test("on a phone Settings opens over the sidebar, inside the screen; Esc closes it first", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await open(page, f.boardId);
      await page.click("#sidebar-toggle");
      await page.click("#settings-toggle");
      const pop = page.locator("#popover");
      await expect(pop).toBeVisible();
      const box = (await pop.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.y).toBeGreaterThanOrEqual(0);
      // A tap inside the popover keeps the sidebar open.
      await page.locator("#settings-name").click();
      await expect(page.locator("#sidebar")).not.toHaveClass(/collapsed/);
      await page.fill("#settings-name", "Ada");
      await page.locator(".settings-title").click(); // still inside: nothing saved yet
      await page.keyboard.press("Escape");
      await expect(pop).toBeHidden();
      await expect(page.locator("#sidebar")).not.toHaveClass(/collapsed/);
      expect((await (await request.get("/api/settings")).json()).person_name).toBe("You");
      await page.keyboard.press("Escape");
      await expect(page.locator("#sidebar")).toHaveClass(/collapsed/);
    } finally {
      await request.patch("/api/settings", { data: { person_name: "You" } });
    }
  });

  test("deletes a manual entry", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "gone soon" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await entries(page).locator(".log-delete").click();
    await expect(page.locator("#dialog")).toBeHidden(); // no confirm: the toast has Undo
    await expect(page.locator("#log-list")).toHaveText("No entries yet.");
    expect((await events(request, f.cards.A)).filter((e) => e.kind === "note")).toEqual([]);
    await expect(page.locator("#toast-message")).toHaveText("Log entry deleted");
    await page.click("#toast-undo");
    await expect(entries(page).locator(".log-text")).toHaveText("gone soon");
  });

  test("edits a manual entry: Enter saves and marks it edited, Escape cancels", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "draft" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await expect(entries(page).locator(".log-edited")).toHaveCount(0);

    // Escape cancels the edit and leaves the drawer open.
    await entries(page).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("discarded");
    await page.keyboard.press("Escape");
    await expect(page.locator("#drawer")).toBeVisible();
    await expect(entries(page).locator(".log-text")).toHaveText("draft");

    await entries(page).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("final");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("text");
    await page.keyboard.press("Enter");
    await expect(entries(page).locator(".log-text")).toHaveText("final\ntext");
    // The entry keeps its author (Agent) and shows who edited it (You) and when.
    await expect(entries(page).locator(".log-author")).toHaveText("Agent");
    await expect(entries(page).locator(".log-edited")).toHaveText(/^Edited by You · .+/);
    const [note] = (await events(request, f.cards.A)).filter((e) => e.kind === "note");
    expect(note.text).toBe("final\ntext");
    expect(note.edited_by).toBe("You");
    await expect(entries(page).locator(".log-edited time")).toHaveAttribute("datetime", note.edited_at!);

    // The Save button works too; automatic events have no edit button.
    await entries(page).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("again");
    await page.click(".log-edit-save");
    await expect(entries(page).locator(".log-text")).toHaveText("again");
    await page.check("#log-details");
    await expect(page.locator("#log-list .log-entry.auto .log-edit")).toHaveCount(0);
  });

  test("adding an entry while another is being edited keeps the draft", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "first" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await entries(page).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("half-typed");
    await page.fill("#log-text", "second");
    await page.click("#log-add");
    await expect(entries(page)).toHaveCount(2);
    await expect(entries(page).nth(1).locator(".log-text")).toHaveText("second");
    await expect(page.locator(".log-edit-text")).toHaveValue("half-typed");
  });

  test("switching the editor to another entry doesn't carry the draft over", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "entry A" } });
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "entry B" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await entries(page).nth(0).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("half-typed A");
    await entries(page).nth(1).locator(".log-edit").click();
    await expect(page.locator(".log-edit-text")).toHaveCount(1);
    await expect(entries(page).nth(1).locator(".log-edit-text")).toHaveValue("entry B");
    await expect(entries(page).nth(0).locator(".log-text")).toHaveText("entry A");
  });

  test("a failed delete is reported and the log shows the current state", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const note = await (
      await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "gone" } })
    ).json();
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    // Deleted elsewhere just before this delete reaches the server.
    await page.route(`**/api/cards/${f.cards.A}/events/${note.id}`, async (route) => {
      if (route.request().method() === "DELETE") await request.delete(`/api/cards/${f.cards.A}/events/${note.id}`);
      await route.continue();
    });
    await entries(page).locator(".log-delete").click();
    await expect(page.locator("#toast-message")).toContainText("Could not delete the entry");
    await expect(page.locator("#log-list")).toHaveText("No entries yet.");
  });

  test("the log is hidden for a new card and follows the open card", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "todo" },
    ]);
    await request.post(`/api/cards/${f.cards.B}/events`, { data: { text: "on B" } });
    await open(page, f.boardId);
    await page.click('[data-add="todo"]');
    await expect(page.locator("#drawer-log")).toBeHidden();
    await card(page, "todo", "A").click();
    await expect(page.locator("#drawer-log")).toBeVisible();
    await expect(entries(page)).toHaveCount(0);
    await card(page, "todo", "B").click();
    await expect(entries(page).locator(".log-text")).toHaveText(["on B"]);
  });
});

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

test.describe("live refresh", () => {
  // `request` doesn't send the web UI's header, so these are an agent's changes.
  test("cards an agent creates, moves and archives show up without a reload", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }, { title: "B", column: "todo" }]);
    await open(page, f.boardId);
    await request.post(`/api/boards/${f.boardId}/cards`, { data: { title: "New", column_id: "backlog" } });
    await expect(card(page, "backlog", "New")).toBeVisible();
    await request.patch(`/api/cards/${f.cards.A}`, { data: { column_id: "doing" } });
    await expect(card(page, "doing", "A")).toBeVisible();
    await expect(card(page, "todo", "A")).toHaveCount(0);
    await request.patch(`/api/cards/${f.cards.B}`, { data: { archived: true } });
    await expect(card(page, "todo", "B")).toHaveCount(0);
    await expect(page.locator("#archive-toggle")).toHaveText("Archive (1)");
  });

  test("boards renamed, added or deleted elsewhere update the sidebar and the title", async ({ page, request }) => {
    await setup(request, [{ title: "A", column: "todo" }]);
    const b = await setup(request, [{ title: "B", column: "todo" }]);
    await open(page, b.boardId, { sidebarOpen: true });
    await request.patch(`/api/boards/${b.boardId}`, { data: { name: "Renamed elsewhere" } });
    await expect(page.locator("#board-title")).toHaveText("Renamed elsewhere");
    await expect(page.locator(".board-name", { hasText: "Renamed elsewhere" })).toBeVisible();
    await request.post("/api/boards", { data: { name: "Added elsewhere" } });
    await expect(page.locator(".board-name", { hasText: "Added elsewhere" })).toBeVisible();
    await request.delete(`/api/boards/${b.boardId}`);
    await expect(page.locator(".board-name", { hasText: "Renamed elsewhere" })).toHaveCount(0);
    await expect(page.locator("#board-title")).not.toHaveText("Renamed elsewhere");
    await expect(page.locator(".column").first()).toBeVisible();
  });

  test("the open drawer picks up notes and log entries, but keeps unsaved typing", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }, { title: "B", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await expect(page.locator("#drawer")).toBeVisible();
    await request.patch(`/api/cards/${f.cards.A}`, { data: { notes: "from the agent", title: "A2" } });
    await expect(page.locator("#card-notes")).toHaveValue("from the agent");
    await expect(page.locator("#card-title")).toHaveValue("A2");
    await expect(page.locator("#drawer-status")).toHaveText("Saved ✓");
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "agent note" } });
    await expect(page.locator("#log-list .log-entry .log-text")).toHaveText(["agent note"]);

    // Typing in the notes: a change elsewhere doesn't overwrite it.
    await page.locator("#card-notes").fill("mine");
    await request.patch(`/api/cards/${f.cards.A}`, { data: { title: "A3", notes: "theirs" } });
    await expect(page.locator("#card-title")).toHaveValue("A3");
    await expect(page.locator("#card-notes")).toHaveValue("mine");
  });

  test("with no board left, a board created elsewhere opens", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    for (const b of await (await request.get("/api/boards")).json()) {
      await request.delete(`/api/boards/${b.id}`);
    }
    await expect(page.locator(".empty")).toHaveText("Select a board or create one.");
    const board = await (await request.post("/api/boards", { data: { name: "Made elsewhere" } })).json();
    await expect(page.locator("#board-title")).toHaveText("Made elsewhere");
    await expect(page.locator(".column").first()).toBeVisible();
    await request.delete(`/api/boards/${board.id}`);
  });

  test("a refresh during a board switch doesn't cancel the switch", async ({ page, request }) => {
    const a = await setup(request, [{ title: "A", column: "todo" }]);
    const b = await setup(request, [{ title: "B", column: "todo" }]);
    await open(page, a.boardId, { sidebarOpen: true });
    // Board B loads slowly, so a change event arrives while the switch is in flight.
    await page.route(`**/api/boards/${b.boardId}`, async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    });
    const nameB = (await (await request.get(`/api/boards/${b.boardId}`)).json()).board.name;
    await page.locator(".board-name", { hasText: nameB }).click();
    await request.post(`/api/boards/${b.boardId}/tags`, { data: { name: "elsewhere" } });
    await expect(page.locator("#board-title")).toHaveText(nameB);
    await expect(card(page, "todo", "B")).toBeVisible();
  });

  test("a change elsewhere waits while the user renames the board", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    // Count the change feed's events, to know the change has reached the page.
    await page.addInitScript(() => {
      const w = window as unknown as { __changes: number; EventSource: typeof EventSource };
      w.__changes = 0;
      const Native = w.EventSource;
      w.EventSource = class extends Native {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init);
          this.addEventListener("change", () => w.__changes++);
        }
      };
    });
    await open(page, f.boardId);
    await page.click("#board-title");
    const input = page.locator("#board-title input");
    await expect(input).toBeFocused();
    const seen = await page.evaluate(() => (window as unknown as { __changes: number }).__changes);
    await request.post(`/api/boards/${f.boardId}/cards`, { data: { title: "New", column_id: "todo" } });
    await page.waitForFunction((n) => (window as unknown as { __changes: number }).__changes > n, seen);
    // The refresh it triggers is due after the client's debounce (150 ms) and
    // retries while the rename is open: give it two retries' time to show
    // through if it wrongly didn't wait.
    await page.waitForTimeout(750);
    await expect(input).toBeFocused();
    await expect(card(page, "todo", "New")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(card(page, "todo", "New")).toBeVisible();
  });
});

test.describe("failed actions and sidebar version", () => {
  test("a refused request nobody caught shows the server's reason and redraws the board", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Keep me", column: "todo" }]);
    await open(page, f.boardId);
    await page.route(`**/api/cards/${f.cards["Keep me"]}`, (route) =>
      route.request().method() === "DELETE"
        ? route.fulfill({ status: 409, contentType: "text/plain", body: "Card is locked by another change" })
        : route.continue(),
    );
    await page.locator(".card", { hasText: "Keep me" }).hover();
    await page.locator(".card [data-delete]").click();
    await expect(page.locator("#toast-message")).toHaveText("Card is locked by another change");
    await expect(page.locator(".card .card-title")).toHaveText(["Keep me"]);
  });

  test("a refused drag move puts the card back and shows the reason", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "todo" },
    ]);
    await open(page, f.boardId);
    await page.route(`**/api/cards/${f.cards.A}`, (route) =>
      route.request().method() === "PATCH"
        ? route.fulfill({ status: 409, contentType: "text/plain", body: "Move refused by the server" })
        : route.continue(),
    );
    const a = await box(card(page, "todo", "A"));
    const b = await box(card(page, "todo", "B"));
    await drag(page, { x: a.x + a.width / 2, y: a.y + 10 }, { x: b.x + b.width / 2, y: b.y + b.height - 3 });
    await expect(page.locator("#toast-message")).toContainText("Move refused by the server");
    await expect(page.locator(".card .card-title")).toHaveText(["A", "B"]);
  });

  test("a refused split keeps the modal open with the typed tasks and shows the reason", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Epic", column: "todo" }]);
    await open(page, f.boardId);
    await page.route("**/api/cards/*/split", (route) =>
      route.fulfill({ status: 400, contentType: "text/plain", body: "Split refused by the server" }),
    );
    await card(page, "todo", "Epic").click();
    await page.click("#drawer-split");
    await page.fill("#split-tasks", "T1\nT2");
    await page.click("#split-confirm");
    await expect(page.locator("#toast-message")).toHaveText("Split refused by the server");
    await expect(page.locator("#split-modal")).toBeVisible();
    await expect(page.locator("#split-tasks")).toHaveValue("T1\nT2");
  });

  test("a refused delete from the drawer keeps the drawer and its text", async ({ page, request }) => {
    const f = await setup(request, [{ title: "Epic", column: "todo" }]);
    await open(page, f.boardId);
    await page.route(`**/api/cards/${f.cards.Epic}`, (route) =>
      route.request().method() === "DELETE"
        ? route.fulfill({ status: 409, contentType: "text/plain", body: "Delete refused by the server" })
        : route.continue(),
    );
    await card(page, "todo", "Epic").click();
    await page.locator("#card-notes").fill("unsaved words");
    await page.click("#drawer-delete");
    await expect(page.locator("#toast-message")).toHaveText("Delete refused by the server");
    await expect(page.locator("#drawer")).toBeVisible();
    await expect(page.locator("#card-notes")).toHaveValue("unsaved words");
  });

  test("the sidebar shows the running version, quietly", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId, { sidebarOpen: true });
    await expect(page.locator("#sidebar-version")).toHaveText("Evelane dev");
  });
});

test.describe("search", () => {
  const search = (page: Page) => page.locator("#board-search");
  const titles = (page: Page) => page.locator(".card .card-title");
  const chips = (page: Page) => page.locator(".tag-strip .tag-chip .tag-name");

  async function searchBoard(request: APIRequestContext) {
    const f = await setup(request, [
      { title: "Login page", column: "todo" }, // #1
      { title: "Fix crash", column: "done", tagged: true }, // #2
      { title: "Other", column: "backlog", tagged: true }, // #3
      { title: "Logout", column: "todo" }, // #4
    ]);
    await request.patch(`/api/cards/${f.cards["Fix crash"]}`, { data: { notes: "after LOGIN, see #4" } });
    const front = await (await request.post(`/api/boards/${f.boardId}/tags`, { data: { name: "frontend" } })).json();
    await request.patch(`/api/cards/${f.cards.Logout}`, { data: { tag_ids: [front.id] } });
    return f;
  }

  test("typing quickly settles on the final filter", async ({ page, request }) => {
    const f = await searchBoard(request);
    await open(page, f.boardId);
    await search(page).pressSequentially("logout", { delay: 20 });
    await expect(titles(page)).toHaveText(["Logout"]);
    await search(page).press("Escape");
    await expect(search(page)).toHaveValue("");
    await expect(titles(page)).toHaveCount(4);
  });

  test("search ignores case and accents", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "Élan perché", column: "todo" },
      { title: "Other", column: "todo" },
    ]);
    await open(page, f.boardId);
    await search(page).fill("elan PERCHE");
    await expect(titles(page)).toHaveText(["Élan perché"]);
    await search(page).fill("ÉLAN");
    await expect(titles(page)).toHaveText(["Élan perché"]);
  });

  test("narrows cards by title, notes, tag name and number, and the tag chips by name", async ({ page, request }) => {
    const f = await searchBoard(request);
    await open(page, f.boardId);
    await expect(titles(page)).toHaveCount(4);

    await search(page).fill("login");
    await expect(titles(page)).toHaveText(["Login page", "Fix crash"]); // notes match, case ignored
    await expect(page.locator('[data-col="todo"] h3 .count')).toHaveText("1");
    await expect(chips(page)).toHaveCount(0);

    await search(page).fill("front");
    await expect(titles(page)).toHaveText(["Logout"]); // through its tag
    await expect(chips(page)).toHaveText(["frontend"]);

    await search(page).fill("log page"); // every term must match
    await expect(titles(page)).toHaveText(["Login page"]);

    await search(page).fill("#4"); // the number only, not "#4" in notes
    await expect(titles(page)).toHaveText(["Logout"]);
    await search(page).fill("4"); // the number or the text
    await expect(titles(page)).toHaveText(["Logout", "Fix crash"]);

    await search(page).fill("");
    await expect(titles(page)).toHaveCount(4);
    await expect(chips(page)).toHaveText(["frontend", "x"]);
  });

  test("combines with the tag filter; a filtered tag stays visible; Reset clears both", async ({ page, request }) => {
    const f = await searchBoard(request);
    await open(page, f.boardId);
    await page.locator(`[data-filter="${f.tagId}"] .tag-filter`).click(); // with x
    await expect(titles(page)).toHaveText(["Other", "Fix crash"]);
    await search(page).fill("crash");
    await expect(titles(page)).toHaveText(["Fix crash"]);
    await search(page).fill("login");
    await expect(titles(page)).toHaveText(["Fix crash"]);
    await expect(chips(page)).toHaveText(["x"]); // filtered on, though it doesn't match
    // The search is not saved with the board's filter.
    expect((await (await request.get(`/api/boards/${f.boardId}`)).json()).filters).toEqual({
      with: [f.tagId],
      without: [],
      created_by: null,
    });

    await page.click("[data-filter-reset]");
    await expect(search(page)).toHaveValue("");
    await expect(titles(page)).toHaveCount(4);
  });

  test("/ focuses the box; Escape clears it, then leaves it, without closing the drawer", async ({ page, request }) => {
    const f = await searchBoard(request);
    await open(page, f.boardId);
    const key = page.locator(".search-key");
    await expect(key).toBeVisible(); // the shortcut, shown while the box is idle
    await page.keyboard.press("/");
    await expect(search(page)).toBeFocused();
    await expect(key).toBeHidden();
    await page.keyboard.type("crash");
    await expect(titles(page)).toHaveText(["Fix crash"]);

    await card(page, "done", "Fix crash").click();
    await expect(page.locator("#drawer")).toBeVisible();
    await page.locator("#card-notes").focus();
    await page.keyboard.type("/"); // typing a slash in a field stays there
    await expect(page.locator("#card-notes")).toHaveValue("after LOGIN, see #4/");

    await search(page).focus();
    await page.keyboard.press("Escape");
    await expect(search(page)).toHaveValue("");
    await expect(titles(page)).toHaveCount(4);
    await expect(search(page)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(search(page)).not.toBeFocused();
    await expect(key).toBeVisible();
    await expect(page.locator("#drawer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#drawer")).toBeHidden();
  });

  test("filters the archive list and is cleared when another board opens", async ({ page, request }) => {
    const f = await searchBoard(request);
    const other = await setup(request, [{ title: "Elsewhere", column: "todo" }]);
    for (const t of ["Login page", "Other"]) await request.patch(`/api/cards/${f.cards[t]}`, { data: { archived: true } });
    await open(page, f.boardId, { sidebarOpen: true });
    await search(page).fill("login");
    await expect(titles(page)).toHaveText(["Fix crash"]);

    await page.click("#archive-toggle");
    await expect(page.locator(".archive-row .col-title")).toHaveText(["Login page"]);
    await expect(page.locator(".archive-header .count")).toHaveText("1 of 2");
    await search(page).fill("nothing like this");
    await expect(page.locator(".archive-view .empty")).toHaveText("No archived cards match the search.");
    await search(page).fill("");
    await expect(page.locator(".archive-row")).toHaveCount(2);
    await expect(page.locator(".archive-header .count")).toHaveText("2");

    await search(page).fill("login");
    await page.click("#archive-toggle");
    await expect(titles(page)).toHaveText(["Fix crash"]); // kept between board and archive
    await page.locator(".board-name", { hasText: (await (await request.get(`/api/boards/${other.boardId}`)).json()).board.name }).click();
    await expect(search(page)).toHaveValue("");
    await expect(titles(page)).toHaveText(["Elsewhere"]);
  });
});

test.describe("card size", () => {
  test("long notes are cut at four lines on the board and shown whole in the drawer", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "Long", column: "todo" },
      { title: "Short", column: "todo" },
    ]);
    const long = Array.from({ length: 30 }, (_, i) => `line ${i + 1} of the notes`).join("\n");
    await request.patch(`/api/cards/${f.cards.Long}`, { data: { notes: long } });
    await request.patch(`/api/cards/${f.cards.Short}`, { data: { notes: "one\ntwo" } });
    await open(page, f.boardId);

    const notes = (title: string) => card(page, "todo", title).locator(".card-notes");
    const box = async (title: string) => {
      const el = notes(title);
      return el.evaluate((n) => ({
        lines: Math.round(n.clientHeight / parseFloat(getComputedStyle(n).lineHeight)),
        cut: n.scrollHeight > n.clientHeight + 1,
      }));
    };
    expect(await box("Long")).toEqual({ lines: 4, cut: true });
    expect(await box("Short")).toEqual({ lines: 2, cut: false });
    await expect(card(page, "todo", "Long").locator(".card-id")).toBeVisible(); // the number stays below

    await card(page, "todo", "Long").click();
    await expect(page.locator("#card-notes")).toHaveValue(long);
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

test.describe("filter bar and add column", () => {
  const chip = (page: Page, tagId: number) => page.locator(`.tag-chip[data-filter="${tagId}"]`);

  test("Reset shows only while a filter or a search is on", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await open(page, f.boardId);
    await expect(page.locator(".tag-strip-label")).toHaveText("Filter");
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
    test(`a board without tags shows the filter bar with Created by only (${size.name})`, async ({ page, request }) => {
      const f = await setup(request, [{ title: "By agent", column: "todo" }]);
      await request.delete(`/api/tags/${f.tagId}`);
      await request.post(`/api/boards/${f.boardId}/cards`, {
        data: { title: "By person", column_id: "todo" },
        headers: { "X-Evelane-Client": "web" },
      });
      await page.setViewportSize({ width: size.width, height: size.height });
      await open(page, f.boardId);
      await expect(page.locator(".tag-strip")).toHaveCount(1);
      await expect(page.locator(".tag-strip .tag-chip")).toHaveCount(0);
      const box = (await page.locator(".creator-filter").boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(size.width);
      await page.locator("[data-created-by]").selectOption({ label: "A person" });
      await expect(page.locator('[data-dropzone="todo"] .card-title')).toHaveText(["By person"]);
      await page.click("[data-filter-reset]");
      await expect(page.locator('[data-dropzone="todo"] .card-title')).toHaveCount(2);
    });
  }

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
    await popover(page).locator('.swatch[title="pink"]').click();
    await expect.poll(async () => (await boardData(request, f.boardId)).columns.find((c) => c.id === "todo")!.color).toBe("#d347b2");
    await expect(popover(page).locator('.swatch[title="pink"]')).toHaveAttribute("aria-pressed", "true");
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
    await popover(page).locator('.swatch[title="teal"]').click();
    await expect.poll(async () => (await boardData(request, f.boardId)).tags[0].color).toBe("#308d8a");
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
    await page.keyboard.press("Tab"); // past the column's archive and delete
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    const a = card(page, "todo", "A");
    await expect(a).toBeFocused();
    await expect(a.locator(".card-archive")).toHaveCSS("opacity", "1");
    await expect(a.locator(".card-delete")).toHaveCSS("opacity", "1");
    await expect(card(page, "todo", "B").locator(".card-archive")).toHaveCSS("opacity", "0");
    await page.keyboard.press("Tab"); // into the card: its own actions stay shown
    await expect(a.locator(".card-archive")).toBeFocused();
    await expect(a.locator(".card-delete")).toHaveCSS("opacity", "1");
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
    await page.locator('[data-add="todo"]').focus();
    await page.keyboard.press("Tab");
    const button = await ring(page.locator('[data-col-archive="todo"]'));
    expect(button.startsWith("solid")).toBe(true);
    await page.locator('[data-col-delete="todo"]').focus();
    await page.keyboard.press("Tab");
    expect(await ring(card(page, "todo", "A"))).toBe(button);
    await page.keyboard.press("/");
    expect(await ring(page.locator("#board-search"))).toBe(button);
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

  test("the column popover keeps focus through its moves, landing on the other one at an edge", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.locator('[data-col-color="doing"]').click();
    const pop = page.locator("#popover");
    await pop.getByRole("button", { name: "Move right →" }).focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["Backlog", "To Do", "Done", "In Progress"]);
    // Now last: Move right is disabled, and focus moves to Move left.
    await expect(pop.getByRole("button", { name: "← Move left" })).toBeFocused();
    await expect(pop).toBeVisible();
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

    test("the column's color popover moves it, and the drawer moves a card", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "backlog" }]);
      await open(page, f.boardId);
      await page.locator('[data-col-color="backlog"]').tap();
      await expect(page.locator("#popover").getByRole("button", { name: "← Move left" })).toBeDisabled();
      const right = page.locator("#popover").getByRole("button", { name: "Move right →" });
      await right.tap();
      await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["To Do", "Backlog", "In Progress", "Done"]);
      // The popover stays open on the same button: Move right again.
      await expect(right).toBeFocused();
      await right.tap();
      await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["To Do", "In Progress", "Backlog", "Done"]);
      await page.keyboard.press("Escape");
      await card(page, "backlog", "A").tap();
      await page.locator("#drawer-column").tap();
      await page.locator("#popover").getByRole("button", { name: "Done" }).tap();
      await expect.poll(() => cardOrder(request, f.boardId, "done")).toBe("A");
      await expect(page.locator("#drawer-column")).toHaveText("Done");
    });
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

test.describe("card titles", () => {
  test("wrap without leaving a single word on the last line", async ({ page, request }) => {
    const titles = ["Close the drawer on a click outside it", "Search ignores card numbers with a #", "Keyboard shortcut to create a card"];
    const f = await setup(request, titles.map((title) => ({ title, column: "todo" })));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await open(page, f.boardId);
    for (const title of titles) {
      const el = card(page, "todo", title).locator(".card-title");
      expect(await el.evaluate((e) => getComputedStyle(e).textWrapStyle)).toBe("pretty");
      // Words on the last line: the text's rects, grouped by line.
      const lastLine = await el.evaluate((e) => {
        const text = e.firstChild as Text;
        const words: { top: number; word: string }[] = [];
        const re = /\S+/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text.data))) {
          const r = document.createRange();
          r.setStart(text, m.index);
          r.setEnd(text, m.index + m[0].length);
          words.push({ top: Math.round(r.getBoundingClientRect().top), word: m[0] });
        }
        const last = Math.max(...words.map((w) => w.top));
        return { lines: new Set(words.map((w) => w.top)).size, words: words.filter((w) => w.top === last).length };
      });
      if (lastLine.lines > 1) expect(lastLine.words, title).toBeGreaterThan(1);
    }
  });
});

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
