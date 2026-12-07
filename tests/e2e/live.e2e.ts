import { expect, test } from "./fixtures";
import { setup, open, card, drag, box } from "./helpers";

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
    await page.clock.install();
    await open(page, f.boardId);
    await page.click("#board-title");
    const input = page.locator("#board-title input");
    await expect(input).toBeFocused();
    const seen = await page.evaluate(() => (window as unknown as { __changes: number }).__changes);
    await request.post(`/api/boards/${f.boardId}/cards`, { data: { title: "New", column_id: "todo" } });
    await page.waitForFunction((n) => (window as unknown as { __changes: number }).__changes > n, seen);
    // The refresh it triggers is due after the client's debounce (150 ms) and
    // retries while the rename is open: run the page's clock past the debounce
    // and several retries, so it would have shown through if it wrongly
    // didn't wait, without waiting in real time.
    await page.clock.runFor(2000);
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
    // The toast is inside the open window, so it is not inert: announced and visible above the backdrop.
    await expect(page.getByRole("status")).toContainText("Split refused by the server");
    const onTop = await page.locator("#toast").evaluate((t) => {
      const r = t.getBoundingClientRect();
      return t.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    });
    expect(onTop).toBe(true);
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
