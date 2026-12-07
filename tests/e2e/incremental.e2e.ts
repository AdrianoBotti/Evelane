import { expect, test } from "./fixtures";
import { card, open, openLive, setup } from "./helpers";

// A change made over the API (an agent, another tab) reaches the open board
// by updating the cards it touched in place; the archive shows a window of
// its rows and loads more on scroll.

const sizes = [
  { name: "desktop", viewport: { width: 1600, height: 900 } },
  { name: "phone", viewport: { width: 390, height: 800 } },
];

for (const size of sizes) {
  test.describe(`incremental updates on ${size.name}`, () => {
    test.use({ viewport: size.viewport });

    test("an API change to one card updates its element and leaves the rest of the board alone", async ({ page, request }) => {
      const f = await setup(request, [
        { title: "A", column: "todo" },
        { title: "B", column: "todo" },
        { title: "C", column: "todo" },
      ]);
      await openLive(page, f.boardId);
      // Mark what a rebuild would replace.
      await page.evaluate(() => {
        for (const el of document.querySelectorAll(".columns, .tag-strip, .card")) (el as HTMLElement & { mark?: boolean }).mark = true;
      });
      const marked = (sel: string) =>
        page.evaluate((s) => document.querySelector<HTMLElement & { mark?: boolean }>(s)?.mark === true, sel);

      await request.patch(`/api/cards/${f.cards.B}`, { data: { title: "B renamed", notes: "from an agent" } });
      await expect(card(page, "todo", "B renamed")).toBeVisible();
      await expect(card(page, "todo", "B renamed")).toContainText("from an agent");
      expect(await marked(".columns")).toBe(true);
      expect(await marked(`[data-card="${f.cards.A}"]`)).toBe(true);
      expect(await marked(`[data-card="${f.cards.C}"]`)).toBe(true);
      // The updated card is wired: it opens its drawer.
      await card(page, "todo", "B renamed").click();
      await expect(page.locator("#card-title")).toHaveValue("B renamed");
    });

    test("API moves, tags, new cards and archiving show up in place, with counts", async ({ page, request }) => {
      const f = await setup(request, [
        { title: "A", column: "todo" },
        { title: "B", column: "todo" },
        { title: "C", column: "doing" },
        { title: "D", column: "doing" },
      ]);
      await openLive(page, f.boardId);
      await page.evaluate(() => {
        for (const el of document.querySelectorAll(".columns, .card")) (el as HTMLElement & { mark?: boolean }).mark = true;
      });
      const order = (col: string) =>
        page.locator(`[data-dropzone="${col}"] .card-title`).allTextContents().then((t) => t.join(""));

      // A move to another column, between two cards.
      await request.patch(`/api/cards/${f.cards.A}`, { data: { column_id: "doing", position: 1 } });
      await expect.poll(() => order("doing")).toBe("CAD");
      expect(await order("todo")).toBe("B");
      await expect(page.locator('[data-col="todo"] .count')).toHaveText("1");
      await expect(page.locator('[data-col="doing"] .count')).toHaveText("3");
      // A new card at the end, and a tag on a card (its chip count follows).
      await request.post(`/api/boards/${f.boardId}/cards`, { data: { title: "E", column_id: "todo" } });
      await expect.poll(() => order("todo")).toBe("BE");
      await request.patch(`/api/cards/${f.cards.B}`, { data: { tag_ids: [f.tagId] } });
      await expect(card(page, "todo", "B").locator(".card-tag")).toHaveText("x");
      await expect(page.locator(`[data-filter="${f.tagId}"] .tag-count`)).toHaveText("1");
      // Archiving one: it leaves the board and the Archive count grows.
      await expect(page.locator("#archive-toggle")).toHaveText("Archive (0)");
      await request.patch(`/api/cards/${f.cards.D}`, { data: { archived: true } });
      await expect.poll(() => order("doing")).toBe("CA");
      await expect(page.locator("#archive-toggle")).toHaveText("Archive (1)");
      // The board itself was never rebuilt.
      expect(
        await page.evaluate(() => (document.querySelector(".columns") as HTMLElement & { mark?: boolean }).mark === true),
      ).toBe(true);
      expect(
        await page.evaluate(
          (id) => (document.querySelector(`[data-card="${id}"]`) as HTMLElement & { mark?: boolean }).mark === true,
          f.cards.C,
        ),
      ).toBe(true);
    });

    test("a card deleted over the API leaves the board and closes its drawer", async ({ page, request }) => {
      const f = await setup(request, [
        { title: "A", column: "todo" },
        { title: "B", column: "todo" },
      ]);
      await openLive(page, f.boardId);
      await card(page, "todo", "A").click();
      await expect(page.locator("#card-title")).toHaveValue("A");
      await request.delete(`/api/cards/${f.cards.A}`);
      await expect(card(page, "todo", "A")).toHaveCount(0);
      await expect(page.locator("#drawer")).toBeHidden();
      await expect(card(page, "todo", "B")).toBeVisible();
    });

    test("a card an API change takes out of the tag filter or the search disappears, and the count matches", async ({ page, request }) => {
      const f = await setup(request, [
        { title: "A", column: "todo", tagged: true },
        { title: "B", column: "todo", tagged: true },
        { title: "C", column: "todo" },
      ]);
      await openLive(page, f.boardId);
      await page.locator(`[data-filter="${f.tagId}"] .tag-filter`).click();
      await expect(page.locator('[data-col="todo"] .count')).toHaveText("2");
      await request.patch(`/api/cards/${f.cards.A}`, { data: { tag_ids: [] } });
      await expect(card(page, "todo", "A")).toHaveCount(0);
      await expect(page.locator('[data-col="todo"] .count')).toHaveText("1");
      await expect(card(page, "todo", "B")).toBeVisible();
      // The search: a rename that no longer matches.
      await page.locator(`[data-filter-reset]`).click();
      await page.fill("#board-search", "B");
      await expect(page.locator('[data-col="todo"] .count')).toHaveText("1");
      await request.patch(`/api/cards/${f.cards.B}`, { data: { title: "Z" } });
      await expect(card(page, "todo", "Z")).toHaveCount(0);
      await expect(page.locator('[data-col="todo"] .count')).toHaveText("0");
    });

    test("a card moved to another column over the API keeps its open drawer in sync", async ({ page, request }) => {
      const f = await setup(request, [
        { title: "A", column: "todo" },
        { title: "B", column: "todo" },
      ]);
      await openLive(page, f.boardId);
      await card(page, "todo", "A").click();
      await expect(page.locator("#card-title")).toHaveValue("A");
      await request.patch(`/api/cards/${f.cards.A}`, { data: { column_id: "doing" } });
      await expect(card(page, "doing", "A")).toBeVisible();
      await expect(card(page, "doing", "A")).toHaveClass(/open/);
      await expect(page.locator("#drawer-column")).toContainText("In Progress");
      await expect(page.locator("#card-title")).toHaveValue("A");
    });

    test("the archive shows a window of rows and loads more when its end scrolls into view", async ({ page, request }) => {
      const f = await setup(request, []);
      const ids: number[] = [];
      for (let i = 0; i < 105; i++) {
        const c = await (
          await request.post(`/api/boards/${f.boardId}/cards`, { data: { title: `Old ${i}`, column_id: "todo" } })
        ).json();
        ids.push(c.id);
      }
      for (let i = 0; i < ids.length; i += 15) {
        await Promise.all(ids.slice(i, i + 15).map((id) => request.patch(`/api/cards/${id}`, { data: { archived: true } })));
      }
      await open(page, f.boardId);
      await page.click("#archive-toggle");
      await expect(page.locator(".archive-header .count")).toHaveText("105");
      await expect(page.locator(".archive-row")).toHaveCount(100);
      const more = page.locator("[data-archive-more]");
      await expect(more).toHaveText("Show more (100 of 105)");
      // Scrolling to the end loads the rest.
      await more.scrollIntoViewIfNeeded();
      await expect(page.locator(".archive-row")).toHaveCount(105);
      await expect(more).toHaveCount(0);
      // The loaded rows work: restore one.
      await page.locator(".archive-row").last().locator("[data-restore]").click();
      await expect(page.locator(".archive-header .count")).toHaveText("104");
    });

    test("searching the archive starts again from the first window", async ({ page, request }) => {
      const f = await setup(request, []);
      const ids: number[] = [];
      for (let i = 0; i < 102; i++) {
        const c = await (
          await request.post(`/api/boards/${f.boardId}/cards`, { data: { title: `Row ${i}`, column_id: "todo" } })
        ).json();
        ids.push(c.id);
      }
      for (let i = 0; i < ids.length; i += 15) {
        await Promise.all(ids.slice(i, i + 15).map((id) => request.patch(`/api/cards/${id}`, { data: { archived: true } })));
      }
      await open(page, f.boardId);
      await page.click("#archive-toggle");
      await expect(page.locator(".archive-row")).toHaveCount(100);
      await page.fill("#board-search", "Row 77");
      // "Row 77" and card #77 ("Row 76"): no more control.
      await expect(page.locator(".archive-row")).toHaveCount(2);
      await expect(page.locator("[data-archive-more]")).toHaveCount(0);
    });
  });
}
