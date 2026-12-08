import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { box, card, cardOrder, columnTitles, drag, open, patchesDuring, settled, setup } from "./helpers";

// Column widths (#96), cards in a grid in a wide column (#97) and minified
// cards (#99).

const SIZES = [
  { name: "HD", viewport: { width: 1920, height: 1080 } },
  { name: "2K", viewport: { width: 2560, height: 1440 } },
];

// Measured in the page, so a redraw between finding and measuring can't fail it.
const colPx = (page: Page, col: string) => page.locator(`[data-col="${col}"]`).evaluate((el) => el.getBoundingClientRect().width);
const tracks = (page: Page, col: string) =>
  page.locator(`[data-dropzone="${col}"]`).evaluate((z) => getComputedStyle(z).gridTemplateColumns.split(" ").length);

for (const size of SIZES) {
  test.describe(`column widths at ${size.name}`, () => {
    test.use({ viewport: size.viewport });

    // Widths of all four columns, measured in one step in the page.
    const widths = (page: Page) =>
      page.evaluate(() => [...document.querySelectorAll(".column[data-col]")].map((c) => c.getBoundingClientRect().width));
    const weights = async (request: APIRequestContext, boardId: number) =>
      (await (await request.get(`/api/boards/${boardId}?cards=0`)).json()).columns.map((c: { width: number }) => c.width);
    // Drags the divider on `col`'s right edge by dx, checking it stays under the pointer.
    async function dragDivider(page: Page, col: string, dx: number) {
      const h = await page.evaluate((col) => {
        const r = document.querySelector(`[data-col-resize="${col}"]`)!.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + 50 };
      }, col);
      const edge = () => page.evaluate((col) => document.querySelector(`[data-col="${col}"]`)!.getBoundingClientRect().right, col);
      const start = await edge();
      await page.mouse.move(h.x, h.y);
      await page.mouse.down();
      await page.mouse.move(h.x + dx, h.y, { steps: 15 });
      const end = await edge();
      await page.mouse.up();
      return end - start; // how far the column's edge moved with the pointer
    }

    test("all column widths are evened out at once from the board's toolbar, in one undoable change", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await request.patch(`/api/boards/${f.boardId}/columns`, { data: { widths: { backlog: 0.6, todo: 1.8, doing: 1.3 } } });
      await open(page, f.boardId);
      const even = page.locator("#board-toolbar").getByRole("button", { name: "Even widths" });
      await expect(even).toBeVisible();
      await expect(even).toHaveAttribute("title", /equally wide/);
      expect(await patchesDuring(page, () => even.click())).toBe(1);
      await expect.poll(async () => (await weights(request, f.boardId)).join(",")).toBe("1,1,1,1");
      const [b, t, d, n] = await widths(page);
      for (const w of [t, d, n]) expect(Math.abs(w - b)).toBeLessThan(2);
      await expect(even).toBeHidden(); // nothing left to even out
      await page.locator("#board-content").click({ position: { x: 5, y: 5 } });
      await page.keyboard.press("Control+z");
      await expect.poll(async () => (await weights(request, f.boardId)).join(",")).toBe("0.6,1.8,1.3,1");
      await expect(even).toBeVisible();
      // Top right, just left of the theme button.
      const [eb, tb] = [await box(even), await box(page.locator("#theme-toggle"))];
      expect(Math.abs(eb.y - tb.y)).toBeLessThan(2);
      expect(tb.x - (eb.x + eb.width)).toBeLessThan(8);
      // Not in a column's popover, and not on the archive or history views.
      await page.locator('[data-col-color="doing"]').click();
      await expect(page.locator("#popover").getByRole("button", { name: /widths/i })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.locator("#history-toggle").click();
      await expect(even).toBeHidden();
    });

    test("a divider moves width between its two columns only, and is kept after a reload", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await open(page, f.boardId);
      await expect(page.locator("[data-col-resize]")).toHaveCount(3); // none after the last column
      await expect(page.locator('[data-col-resize="done"]')).toHaveCount(0);
      const [b0, t0, d0, n0] = await widths(page);
      // Right: To Do grows, In Progress shrinks by as much, the others stay.
      const moved = await dragDivider(page, "todo", 120);
      expect(Math.abs(moved - 120)).toBeLessThan(8); // the edge followed the pointer
      await expect.poll(async () => (await weights(request, f.boardId)).join(",")).not.toBe("1,1,1,1");
      const [b1, t1, d1, n1] = await widths(page);
      expect(Math.abs(b1 - b0)).toBeLessThan(2);
      expect(Math.abs(n1 - n0)).toBeLessThan(2);
      expect(Math.abs(t1 - t0 - 120)).toBeLessThan(8);
      expect(Math.abs(d0 - d1 - 120)).toBeLessThan(8);
      const w = await weights(request, f.boardId);
      expect(w[0]).toBe(1);
      expect(w[3]).toBe(1);
      expect(w[1] + w[2]).toBeCloseTo(2, 1);
      // One change, named after both columns.
      const history = await (await request.get(`/api/boards/${f.boardId}/changesets`)).json();
      expect(history.changesets[0].summary).toBe('Resized columns "To Do" and "In Progress"');
      await page.reload();
      await expect.poll(async () => (await widths(page))[1]).toBeCloseTo(t1, -1);
      // The last divider, dragged left: In Progress shrinks, Done grows, the first two stay.
      const [b2, t2] = await widths(page);
      await dragDivider(page, "doing", -60);
      await expect.poll(async () => (await weights(request, f.boardId))[3]).toBeGreaterThan(1);
      const [b3, t3, , n3] = await widths(page);
      expect(Math.abs(b3 - b2)).toBeLessThan(2);
      expect(Math.abs(t3 - t2)).toBeLessThan(2);
      expect(Math.abs(n3 - n0 - 60)).toBeLessThan(8);
    });

    test("double-click on a divider evens out its two columns, leaving the others", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await request.patch(`/api/boards/${f.boardId}/columns`, { data: { widths: { backlog: 2, todo: 1.5, doing: 0.5 } } });
      await open(page, f.boardId);
      const [b0, , , n0] = await widths(page);
      const before = await weights(request, f.boardId);
      const patches = await patchesDuring(page, async () => {
        await page.locator('[data-col-resize="todo"]').dblclick();
        await expect.poll(() => weights(request, f.boardId)).not.toEqual(before);
      });
      expect(patches).toBe(1);
      const [b, t, d, n] = await widths(page);
      expect(Math.abs(t - d)).toBeLessThan(2);
      expect(Math.abs(b - b0)).toBeLessThan(2);
      expect(Math.abs(n - n0)).toBeLessThan(2);
    });

    test("a reset next to a column held at the minimum moves nothing else, and needs no second go", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      // Weights from before (or from an agent) that don't match the screen:
      // Backlog's is so small that flex holds it at the minimum width.
      await request.patch(`/api/boards/${f.boardId}/columns`, { data: { widths: { backlog: 0.05, todo: 0.3, doing: 3, done: 1 } } });
      await open(page, f.boardId);
      const [b0, , , n0] = await widths(page);
      await page.locator('[data-col-resize="todo"]').dblclick();
      await expect.poll(async () => { const [, t, d] = await widths(page); return Math.abs(t - d) < 2; }).toBe(true);
      await page.waitForLoadState("networkidle");
      const [b1, , , n1] = await widths(page);
      expect(Math.abs(b1 - b0)).toBeLessThan(2);
      expect(Math.abs(n1 - n0)).toBeLessThan(2);
      // Already even: a second double-click changes nothing and saves nothing.
      const patches = await patchesDuring(page, () => page.locator('[data-col-resize="todo"]').dblclick());
      expect(patches).toBe(0);
      // The neighbouring divider resets just as cleanly.
      const [, t2] = await widths(page);
      await page.locator('[data-col-resize="doing"]').dblclick();
      await expect.poll(async () => { const [, , d, n] = await widths(page); return Math.abs(d - n) < 2; }).toBe(true);
      const [b3, t3] = await widths(page);
      expect(Math.abs(b3 - b0)).toBeLessThan(2);
      expect(Math.abs(t3 - t2)).toBeLessThan(2);
    });

    test("a divider moves smoothly through its whole range, pushing through, without jumps", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await open(page, f.boardId);
      const [b0, t0, d0, n0] = await widths(page);
      const min = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".column")!).minWidth));
      const edge = () => page.evaluate(() => document.querySelector('[data-col="todo"]')!.getBoundingClientRect().right);
      const e0 = await edge();
      const h = await page.evaluate(() => {
        const r = document.querySelector('[data-col-resize="todo"]')!.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + 50 };
      });
      await page.mouse.move(h.x, h.y);
      await page.mouse.down();
      // From well past one end to well past the other, 10px at a time: past
      // To Do's minimum it pushes Backlog, past In Progress's it pushes Done.
      const lo = -(t0 - min) - (b0 - min);
      const hi = d0 - min + (n0 - min);
      const total = b0 + t0 + d0 + n0;
      let last: number | null = null;
      for (let dx = lo - 60; dx <= hi + 60; dx += 10) {
        await page.mouse.move(h.x + dx, h.y);
        const ws = await widths(page);
        const moved = (await edge()) - e0;
        expect(Math.abs(moved - Math.min(Math.max(dx, lo), hi))).toBeLessThan(2); // follows the pointer
        for (const w of ws) expect(w).toBeGreaterThan(min - 1);
        expect(Math.abs(ws.reduce((x, y) => x + y, 0) - total)).toBeLessThan(3);
        if (last !== null) expect(moved - last).toBeLessThanOrEqual(12);
        last = moved;
      }
      await page.mouse.up();
    });

    test("with the sidebar open: the first column widest, the others at the minimum, then every divider works", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await open(page, f.boardId, { sidebarOpen: true });
      await settled(page);
      const min = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".column")!).minWidth));
      const saved = async (fn: () => Promise<unknown>) => {
        const before = await weights(request, f.boardId);
        await fn();
        await expect.poll(() => weights(request, f.boardId)).not.toEqual(before);
        await page.waitForLoadState("networkidle");
      };
      // One drag pushes every column to its right down to the minimum.
      await saved(() => dragDivider(page, "backlog", 2000));
      const [b0, t0, d0, n0] = await widths(page);
      for (const w of [t0, d0, n0]) expect(Math.abs(w - min)).toBeLessThan(2);
      // The rightmost divider, between two columns at the minimum, takes from the first.
      await saved(() => dragDivider(page, "doing", -100));
      const [b1, t1, d1, n1] = await widths(page);
      expect(Math.abs(n1 - n0 - 100)).toBeLessThan(4);
      expect(Math.abs(b0 - b1 - 100)).toBeLessThan(4);
      expect(Math.abs(t1 - t0)).toBeLessThan(2);
      expect(Math.abs(d1 - d0)).toBeLessThan(2);
      // The leftmost resets: just its two columns.
      await saved(() => page.locator('[data-col-resize="backlog"]').dblclick());
      const [b2, t2, d2, n2] = await widths(page);
      expect(Math.abs(b2 - t2)).toBeLessThan(2);
      expect(Math.abs(d2 - d1)).toBeLessThan(2);
      expect(Math.abs(n2 - n1)).toBeLessThan(2);
      // And moves again.
      await saved(() => dragDivider(page, "backlog", -80));
      const [b3, t3, d3, n3] = await widths(page);
      expect(Math.abs(t3 - t2 - 80)).toBeLessThan(4);
      expect(Math.abs(b2 - b3 - 80)).toBeLessThan(4);
      expect(Math.abs(d3 - d2)).toBeLessThan(2);
      expect(Math.abs(n3 - n2)).toBeLessThan(2);
    });

    test("opening the sidebar keeps the columns' proportions; one that would be too narrow holds the minimum", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await request.patch(`/api/boards/${f.boardId}/columns`, { data: { widths: { backlog: 3, todo: 1.5, doing: 1, done: 1 } } });
      await open(page, f.boardId);
      const ratio = async () => { const [b, t] = await widths(page); return b / t; };
      expect(await ratio()).toBeCloseTo(2, 1);
      await page.locator("#sidebar-toggle").click();
      await settled(page);
      expect(await ratio()).toBeCloseTo(2, 1);
      await page.setViewportSize({ width: 1000, height: 800 });
      const min = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".column")!).minWidth));
      const [, , d, n] = await widths(page);
      expect(Math.abs(d - min)).toBeLessThan(1); // too narrow for its share: the minimum, and the row scrolls
      expect(Math.abs(n - min)).toBeLessThan(1);
    });

    test("a divider pushes through to the end of the row, then stops; the other side never changes", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await open(page, f.boardId);
      const [b0, t0, d0, n0] = await widths(page);
      await dragDivider(page, "todo", 2000);
      await expect.poll(async () => (await weights(request, f.boardId))[1]).toBeGreaterThan(1);
      const [b1, t1, d1, n1] = await widths(page);
      const min = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".column")!).minWidth));
      expect(Math.abs(d1 - min)).toBeLessThan(2);
      expect(Math.abs(n1 - min)).toBeLessThan(2);
      expect(Math.abs(b1 - b0)).toBeLessThan(2);
      expect(Math.abs(t1 - (t0 + d0 + n0 - 2 * min))).toBeLessThan(3);
    });

    test("a divider moves with the keyboard, saved once per gesture, and Home evens it out", async ({ page, request }) => {
      const f = await setup(request, [{ title: "A", column: "todo" }]);
      await open(page, f.boardId);
      const handle = page.locator('[data-col-resize="todo"]');
      const [, t0, d0] = await widths(page);
      await handle.focus();
      const patches = await patchesDuring(page, async () => {
        for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
        await expect.poll(async () => (await weights(request, f.boardId))[1]).toBeGreaterThan(1);
      });
      expect(patches).toBe(1);
      const [, t1, d1] = await widths(page);
      expect(t1).toBeGreaterThan(t0 + 20);
      expect(Math.abs(t1 - t0 - (d0 - d1))).toBeLessThan(4); // what one gained, the other lost
      await expect(handle).toBeFocused(); // kept after the redraw
      await page.keyboard.press("Home");
      await expect.poll(() => weights(request, f.boardId)).toEqual([1, 1, 1, 1]);
    });

    test("dragging a column by its header still works next to the dividers", async ({ page, request }) => {
      const f = await setup(request, []);
      await open(page, f.boardId);
      const from = await box(page.locator('[data-col-drag="done"]'));
      const to = await box(page.locator('[data-col-drag="backlog"]'));
      await drag(page, { x: from.x + 20, y: from.y + from.height / 2 }, { x: to.x + 10, y: to.y + to.height / 2 });
      await expect
        .poll(async () => (await (await request.get(`/api/boards/${f.boardId}?cards=0`)).json()).columns[0].id)
        .toBe("done");
    });

    test("a wide column lays its cards out in a grid; a narrow one keeps a list", async ({ page, request }) => {
      const f = await setup(request, ["A", "B", "C", "D"].map((t) => ({ title: t, column: "todo" })));
      await request.patch(`/api/boards/${f.boardId}/columns/todo`, { data: { width: 8 } });
      await open(page, f.boardId);
      expect(await tracks(page, "todo")).toBeGreaterThan(1);
      expect(await tracks(page, "backlog")).toBe(1);
      const a = await box(card(page, "todo", "A"));
      const b = await box(card(page, "todo", "B"));
      expect(Math.abs(a.y - b.y)).toBeLessThan(2); // side by side, row by row
      expect(b.x).toBeGreaterThan(a.x);
    });

    test("in a grid, a card is dragged to another place in the reading order", async ({ page, request }) => {
      const f = await setup(request, ["A", "B", "C", "D"].map((t) => ({ title: t, column: "todo" })));
      await request.patch(`/api/boards/${f.boardId}/columns/todo`, { data: { width: 8 } });
      await open(page, f.boardId);
      expect(await tracks(page, "todo")).toBeGreaterThan(1);
      const d = await box(card(page, "todo", "D"));
      const a = await box(card(page, "todo", "A"));
      await drag(page, { x: d.x + d.width / 2, y: d.y + d.height / 2 }, { x: a.x + a.width / 4, y: a.y + a.height / 2 });
      await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("DABC");
    });

    test("in a grid, a card dragged down a row goes to the cell below in one move, and back up the same way", async ({ page, request }) => {
      const titles = Array.from({ length: 14 }, (_, i) => `C${i}`);
      const f = await setup(request, titles.map((t) => ({ title: t, column: "todo" })));
      await request.patch(`/api/cards/${f.cards.C2}`, { data: { notes: "line\n".repeat(4) } }); // rows of uneven height
      await request.patch(`/api/boards/${f.boardId}/columns/todo`, { data: { width: 8 } });
      await open(page, f.boardId);
      const n = await tracks(page, "todo");
      expect(n).toBeGreaterThan(2);
      const order = () => page.$$eval('[data-dropzone="todo"] .card .card-title', (els) => els.map((e) => e.textContent));
      await page.$eval('[data-dropzone="todo"]', (z) => {
        (window as unknown as { moves: number }).moves = 0;
        new MutationObserver((m) => ((window as unknown as { moves: number }).moves += m.filter((r) => r.addedNodes.length).length)).observe(z, { childList: true });
      });
      const moves = () => page.evaluate(() => (window as unknown as { moves: number }).moves);
      const from = await box(card(page, "todo", "C1"));
      const below = await box(card(page, "todo", `C${n + 1}`));
      const x = from.x + from.width / 2;
      await page.mouse.move(x, from.y + 10);
      await page.mouse.down();
      await page.mouse.move(x, below.y + 10, { steps: 40 }); // straight down, slowly
      await page.waitForTimeout(300);
      expect((await order()).indexOf("C1")).toBe(n + 1);
      expect(await moves()).toBe(1);
      await page.mouse.move(x, from.y + 10, { steps: 40 }); // and back up
      await page.waitForTimeout(300);
      expect((await order()).indexOf("C1")).toBe(1);
      expect(await moves()).toBe(2);
      await page.mouse.move(x, below.y + 10, { steps: 40 });
      await page.mouse.up();
      const saved = async () =>
        ((await (await request.get(`/api/boards/${f.boardId}`)).json()).cards as { column_id: string; title: string }[])
          .filter((c) => c.column_id === "todo")
          .map((c) => c.title);
      await expect.poll(async () => (await saved()).indexOf("C1")).toBe(n + 1);
    });

    test("in a grid, the cards of a row share the height of the tallest", async ({ page, request }) => {
      const f = await setup(request, ["A", "B", "C", "D"].map((t) => ({ title: t, column: "todo" })));
      await request.patch(`/api/cards/${f.cards.A}`, { data: { notes: "line\n".repeat(6) } });
      await request.patch(`/api/boards/${f.boardId}/columns/todo`, { data: { width: 8 } });
      await open(page, f.boardId);
      const a = await box(card(page, "todo", "A"));
      const b = await box(card(page, "todo", "B"));
      expect(Math.abs(a.y - b.y)).toBeLessThan(2);
      expect(Math.abs(a.height - b.height)).toBeLessThan(2);
    });

    test("in a grid, a card dropped where its placeholder stands lands there, at once", async ({ page, request }) => {
      const f = await setup(request, ["A", "B", "C", "D"].map((t) => ({ title: t, column: "todo" })));
      await request.patch(`/api/boards/${f.boardId}/columns/todo`, { data: { width: 8 } });
      await open(page, f.boardId);
      const d = await box(card(page, "todo", "D"));
      const a = await box(card(page, "todo", "A"));
      // Ends in the middle of A's place, where the placeholder (D itself) then is.
      await drag(page, { x: d.x + d.width / 2, y: d.y + 10 }, { x: a.x + a.width / 2, y: a.y + a.height / 2 });
      await expect(page.locator(".drag-image, .card.ghost")).toHaveCount(0); // no snap-back
      await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("DABC");
      await expect(page.locator('[data-dropzone="todo"] .card .card-title')).toHaveText(["D", "A", "B", "C"]);
    });

    test("in a grid, Alt+arrows move a card along its row and a row at a time", async ({ page, request }) => {
      const titles = ["A", "B", "C", "D", "E", "F", "G"];
      const f = await setup(request, titles.map((t) => ({ title: t, column: "todo" })));
      await request.patch(`/api/boards/${f.boardId}/columns/todo`, { data: { width: 8 } });
      await open(page, f.boardId);
      const n = await tracks(page, "todo");
      expect(n).toBeGreaterThan(1);
      await card(page, "todo", "A").focus();
      await page.keyboard.press("Alt+ArrowRight"); // along the row, not to the next column
      await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("BACDEFG");
      await expect(card(page, "todo", "A")).toBeFocused();
      await page.keyboard.press("Alt+ArrowDown"); // a whole row down
      const order = ["B", "C", "D", "E", "F", "G"];
      order.splice(Math.min(1 + n, order.length), 0, "A");
      await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe(order.join(""));
      await expect(card(page, "todo", "A")).toBeFocused();
      await page.keyboard.press("Alt+ArrowUp");
      await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("BACDEFG");
    });
  });
}

test.describe("minified cards", () => {
  test.use({ viewport: { width: 1920, height: 1080 } });

  async function display(request: APIRequestContext, id: number): Promise<string> {
    return (await (await request.get(`/api/cards/${id}`)).json()).display;
  }

  test("a column is minified from its header, and one of its cards shown in full again", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "done", tagged: true },
      { title: "B", column: "done" },
    ]);
    await request.patch(`/api/cards/${f.cards.A}`, { data: { notes: "Some notes" } });
    await open(page, f.boardId);
    const a = card(page, "done", "A");
    await expect(a.locator(".card-notes")).toHaveText("Some notes");
    const minify = page.locator('[data-col-minify="done"]');
    // Shown with the column's archive button, as that one is.
    await expect(page.locator('[data-col-minify="todo"]')).toHaveCount(0);
    await minify.click();
    await expect(a).toHaveClass(/minified/);
    await expect(a.locator(".card-notes")).toHaveCount(0);
    await expect(a.locator(".card-id")).toHaveCount(0);
    await expect(a.locator(".card-dot")).toHaveCount(1);
    await expect(a.locator(".card-dots")).toHaveAttribute("aria-label", "Tags: x");
    await expect(page.locator('[data-col-minify="done"]')).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('[data-col-minify="done"]')).toHaveCSS("opacity", "1"); // the state stays visible

    await a.hover();
    await a.locator("[data-minify]").click();
    await expect(a).not.toHaveClass(/minified/);
    await expect(a.locator(".card-notes")).toHaveText("Some notes");
    await expect(card(page, "done", "B")).toHaveClass(/minified/);
    await expect.poll(() => display(request, f.cards.A)).toBe("full");

    await page.reload();
    await expect(card(page, "done", "A")).not.toHaveClass(/minified/);
    await expect(card(page, "done", "B")).toHaveClass(/minified/);

    // Back to full: B follows the column again, A had nothing to override.
    await page.locator('[data-col-minify="done"]').click();
    await expect(card(page, "done", "B")).not.toHaveClass(/minified/);
    await expect(page.locator('[data-col-minify="done"]')).toHaveAttribute("aria-pressed", "false");
  });

  test("a single card is minified with M, and follows its new column again after a move", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    const a = card(page, "todo", "A");
    await a.focus();
    await page.keyboard.press("m");
    await expect(a).toHaveClass(/minified/);
    await expect(a).toBeFocused();
    await expect.poll(() => display(request, f.cards.A)).toBe("minified");
    // A view setting: no Undo toast, no entry in the card's log.
    const log = await (await request.get(`/api/cards/${f.cards.A}/events?all=1`)).json();
    expect(log.map((e: { kind: string }) => e.kind)).toEqual(["created"]);
    await page.keyboard.press("Alt+ArrowRight");
    await expect(card(page, "doing", "A")).not.toHaveClass(/minified/);
    await expect.poll(() => display(request, f.cards.A)).toBe("auto");
    await expect(card(page, "doing", "A")).toBeFocused();
    await page.keyboard.press("M");
    await expect(card(page, "doing", "A")).toHaveClass(/minified/);
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("columns ignore their widths and show no resize handle; cards stay a list and can be minified", async ({ page, request }) => {
    const f = await setup(request, ["A", "B", "C"].map((t) => ({ title: t, column: "todo" })));
    await request.patch(`/api/boards/${f.boardId}/columns/todo`, { data: { width: 8 } });
    await open(page, f.boardId);
    await expect(page.locator('[data-col-resize="todo"]')).toBeHidden();
    expect(Math.abs((await colPx(page, "todo")) - (await colPx(page, "backlog")))).toBeLessThan(2);
    expect(await tracks(page, "todo")).toBe(1);
    const minify = page.locator('[data-col-minify="todo"]');
    await expect(minify).toHaveCSS("opacity", "1"); // touch: always shown
    await minify.click();
    await expect(card(page, "todo", "A")).toHaveClass(/minified/);
    // Widths don't count here, so there is nothing to even out.
    await expect(page.locator("#board-toolbar").getByRole("button", { name: "Even widths" })).toBeHidden();
  });
});

test.describe("dragging cards", () => {
  test.use({ viewport: { width: 1920, height: 1080 } });

  test("Escape cancels a drag: the card goes back, nothing is saved, the drawer stays closed", async ({ page, request }) => {
    const f = await setup(request, ["A", "B", "C"].map((t) => ({ title: t, column: "todo" })));
    await open(page, f.boardId);
    const a = await box(card(page, "todo", "A"));
    const c = await box(card(page, "todo", "C"));
    const patches = await patchesDuring(page, async () => {
      await page.mouse.move(a.x + a.width / 2, a.y + 10);
      await page.mouse.down();
      await page.mouse.move(c.x + c.width / 2, c.y + c.height - 5, { steps: 20 });
      await expect(page.locator('[data-dropzone="todo"] .card .card-title')).toHaveText(["B", "C", "A"]); // the preview
      await expect(page.locator(".drag-image")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await page.mouse.up();
    });
    expect(patches).toBe(0);
    await expect(page.locator('[data-dropzone="todo"] .card .card-title')).toHaveText(["A", "B", "C"]);
    await expect(page.locator(".drag-image, .card.ghost")).toHaveCount(0);
    await expect(page.locator("#drawer")).toBeHidden();
  });

  test("a quick sweep moves nothing on its way; a pause shows the place; the drop lands where let go", async ({ page, request }) => {
    const f = await setup(request, ["A", "B", "C", "D", "E"].map((t) => ({ title: t, column: "todo" })));
    await open(page, f.boardId);
    const titles = page.locator('[data-dropzone="todo"] .card .card-title');
    // Count the placeholder's moves: each one re-inserts the card in the column.
    await page.$eval('[data-dropzone="todo"]', (z) => {
      (window as unknown as { moves: number }).moves = 0;
      new MutationObserver((m) => ((window as unknown as { moves: number }).moves += m.filter((r) => r.addedNodes.length).length)).observe(z, { childList: true });
    });
    const a = await box(card(page, "todo", "A"));
    const d = await box(card(page, "todo", "D"));
    await page.mouse.move(a.x + a.width / 2, a.y + 10);
    await page.mouse.down();
    // Held 10px below its top, as A was: the dragged card covers D, not E.
    await page.mouse.move(d.x + d.width / 2, d.y + 10, { steps: 6 }); // past B and C, quickly
    await expect(titles).toHaveText(["B", "C", "D", "A", "E"]); // after the pause, A's place shows
    expect(await page.evaluate(() => (window as unknown as { moves: number }).moves)).toBe(1); // not through B and C
    const e = await box(card(page, "todo", "E"));
    await page.mouse.move(e.x + e.width / 2, e.y + 10, { steps: 2 });
    await page.mouse.up(); // at once, before the pause: still lands where let go
    await expect(titles).toHaveText(["B", "C", "D", "E", "A"]);
    await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("BCDEA");
  });

  test("a card makes way once the dragged card covers 30% of it, either way", async ({ page, request }) => {
    const f = await setup(request, ["A", "B", "C"].map((t) => ({ title: t, column: "todo" })));
    await open(page, f.boardId);
    const titles = page.locator('[data-dropzone="todo"] .card .card-title');
    const a = await box(card(page, "todo", "A"));
    const b = await box(card(page, "todo", "B"));
    const gap = b.y - (a.y + a.height);
    const x = a.x + a.width / 2;
    // Held near its top: the pointer stays over A's own place all along.
    await page.mouse.move(x, a.y + 10);
    await page.mouse.down();
    await page.mouse.move(x, a.y + 10 + gap + b.height * 0.15, { steps: 8 }); // covers 15% of B
    await page.waitForTimeout(300); // past the pause that shows a place
    await expect(titles).toHaveText(["A", "B", "C"]);
    await page.mouse.move(x, a.y + 10 + gap + b.height * 0.35, { steps: 4 }); // 35%
    await expect(titles).toHaveText(["B", "A", "C"]);
    // Turning back: A already covers more than 30% of B, now above it,
    // so a short move up puts it back.
    await page.mouse.move(x, a.y + 10 + gap + b.height * 0.35 - 10, { steps: 4 });
    await expect(titles).toHaveText(["A", "B", "C"]);
    await page.mouse.up();
    await expect(titles).toHaveText(["A", "B", "C"]);
  });

  test("a column makes way once the dragged column covers 30% of it", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    const header = await box(page.locator('[data-col-drag="backlog"]'));
    const backlog = await box(page.locator('.column[data-col="backlog"]'));
    const todo = await box(page.locator('.column[data-col="todo"]'));
    const gap = todo.x - (backlog.x + backlog.width);
    const y = header.y + header.height / 2;
    await page.mouse.move(header.x + 30, y);
    await page.mouse.down();
    await page.mouse.move(header.x + 30 + gap + todo.width * 0.35, y, { steps: 20 }); // covers 35% of To Do
    const order = () => page.$$eval(".columns > .column", (els) => els.map((el) => (el as HTMLElement).dataset.col).join(","));
    await expect.poll(order).toBe("todo,backlog,doing,done");
    await page.mouse.up();
    await expect.poll(async () => (await (await request.get(`/api/boards/${f.boardId}?cards=0`)).json()).columns.map((c: { id: string }) => c.id).join(",")).toBe("todo,backlog,doing,done");
  });

  test("drags one after another, without waiting, all land as shown", async ({ page, request }) => {
    const f = await setup(request, ["A", "B", "C", "D"].map((t) => ({ title: t, column: "todo" })));
    await open(page, f.boardId);
    for (let i = 0; i < 4; i++) {
      // Found and measured in one step in the page: the reload after the last
      // drop may replace the column between two steps.
      const [from, to] = await page.evaluate(() => {
        const z = document.querySelector('[data-dropzone="todo"]')!;
        return [z.firstElementChild!, z.lastElementChild!].map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
      });
      await page.mouse.move(from.x + from.width / 2, from.y + 10);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width / 2, to.y + to.height - 5, { steps: 10 });
      await page.mouse.up();
    }
    await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("ABCD"); // each went to the end in turn
    await expect(page.locator('[data-dropzone="todo"] .card .card-title')).toHaveText(["A", "B", "C", "D"]);
  });

  test("a click on a card still opens it, and a drag doesn't", async ({ page, request }) => {
    const f = await setup(request, ["A", "B"].map((t) => ({ title: t, column: "todo" })));
    await open(page, f.boardId);
    const a = await box(card(page, "todo", "A"));
    const b = await box(card(page, "todo", "B"));
    await drag(page, { x: a.x + a.width / 2, y: a.y + 10 }, { x: b.x + b.width / 2, y: b.y + b.height - 5 });
    await expect.poll(() => cardOrder(request, f.boardId, "todo")).toBe("BA");
    await expect(page.locator("#drawer")).toBeHidden();
    await card(page, "todo", "A").click();
    await expect(page.locator("#drawer")).toBeVisible();
  });
});

test.describe("narrow column header", () => {
  test("a narrow column folds its controls into ⋯, and its title wraps between words", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "doing" }]);
    await request.patch(`/api/boards/${f.boardId}/columns/doing`, { data: { title: "In Progress Somewhere" } });
    // In Progress as narrow as it gets; To Do wide.
    await request.patch(`/api/boards/${f.boardId}/columns`, { data: { widths: { backlog: 1, todo: 3, doing: 0.1, done: 1 } } });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await open(page, f.boardId);
    const header = page.locator('[data-col="doing"] .column-header');
    await header.hover();
    for (const sel of ["[data-col-left]", "[data-col-right]", "[data-col-minify]", "[data-col-archive]", "[data-col-delete]"]) {
      await expect(header.locator(sel)).toBeHidden();
    }
    const more = header.locator('[data-col-more="doing"]');
    await expect(more).toBeVisible();
    // Words stay whole: the title is no narrower than its longest word.
    const title = header.locator(".column-title");
    const word = await title.evaluate((el) => {
      const probe = document.createElement("span");
      probe.textContent = "Somewhere";
      el.appendChild(probe);
      const w = probe.getBoundingClientRect().width;
      probe.remove();
      return w;
    });
    expect((await box(title)).width).toBeGreaterThanOrEqual(word - 1);
    // A wide column keeps its controls and has no ⋯.
    const todo = page.locator('[data-col="todo"] .column-header');
    await todo.hover();
    await expect(todo.locator("[data-col-delete]")).toBeVisible();
    await expect(todo.locator("[data-col-more]")).toBeHidden();

    // ⋯ opens the same actions as a menu.
    await header.hover();
    await more.click();
    const menu = page.locator("#popover .popover-menu");
    await expect(menu.getByRole("button")).toHaveText(["‹ Move left", "Move right ›", "Minify cards", "Archive all cards", "Delete column"]);
    await menu.getByRole("button", { name: "Move right ›" }).click();
    await expect.poll(() => columnTitles(request, f.boardId)).toEqual(["Backlog", "To Do", "Done", "In Progress Somewhere"]);
    // Still open, now without the move it can't make.
    await expect(menu.getByRole("button", { name: "Move right ›" })).toHaveCount(0);
    await menu.getByRole("button", { name: "Minify cards" }).click();
    await expect(card(page, "doing", "A")).toHaveClass(/minified/);
    await page.keyboard.press("Escape");
    await expect(page.locator("#popover")).toBeHidden();
  });
});
