import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { setup, open, card, box } from "./helpers";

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
    await post("By person", { "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" });
    await post("For person", { "X-Evelane-On-Behalf": "user" });
    await request.patch("/api/settings", { data: { show_created_by: true } });
    try {
      await open(page, f.boardId);
      const select = page.locator("[data-created-by]");
      // A row of its own under the tags, its select lined up with the chips.
      const rows = await page.locator(".filter-bar").evaluate((el) => [...el.children].map((c) => c.className));
      expect(rows).toEqual(["filter-row filter-tags", "filter-row creator-filter"]);
      const chip = page.locator(".tag-strip .tag-chip").first();
      expect(Math.abs((await select.boundingBox())!.x - (await chip.boundingBox())!.x)).toBeLessThanOrEqual(1);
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
    } finally {
      await request.patch("/api/settings", { data: { show_created_by: false } });
    }
  });

  test("Created by reads every page of card search, not just the first", async ({ page, request }) => {
    const f = await setup(request, []);
    for (const title of ["A1", "A2", "A3", "A4", "A5"]) {
      await request.post(`/api/boards/${f.boardId}/cards`, { data: { title, column_id: "todo" } });
    }
    await request.post(`/api/boards/${f.boardId}/cards`, {
      data: { title: "By person", column_id: "todo" },
      headers: { "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" },
    });
    // Pages of two rows, so the UI must follow X-Evelane-Next-Offset.
    await page.route(/\/api\/boards\/\d+\/cards\?/, (route) =>
      route.continue({ url: route.request().url().replace(/limit=\d+/, "limit=2") }),
    );
    await request.put(`/api/boards/${f.boardId}/filters`, { data: { created_by: "agent" } });
    await open(page, f.boardId);
    await expect(page.locator('[data-dropzone="todo"] .card-title')).toHaveText(["A1", "A2", "A3", "A4", "A5"]);
  });

  test("on a phone Created by fits in the filter bar and filters", async ({ page, request }) => {
    const f = await setup(request, [{ title: "By agent", column: "todo", tagged: true }]);
    await request.post(`/api/boards/${f.boardId}/cards`, {
      data: { title: "By person", column_id: "todo" },
      headers: { "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" },
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await request.patch("/api/settings", { data: { show_created_by: true } });
    try {
      await open(page, f.boardId);
      const box = (await page.locator(".creator-filter").boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      // Under the tags row, each one line.
      expect(box.y).toBeGreaterThan((await page.locator(".filter-tags").boundingBox())!.y);
      await page.locator("[data-created-by]").selectOption("human");
      await expect(page.locator('[data-dropzone="todo"] .card-title')).toHaveText(["By person"]);
    } finally {
      await request.patch("/api/settings", { data: { show_created_by: false } });
    }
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
