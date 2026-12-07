import { expect, test } from "./fixtures";
import { setup, open, cardOrder, cardData, card, drag, box, patchesDuring } from "./helpers";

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
