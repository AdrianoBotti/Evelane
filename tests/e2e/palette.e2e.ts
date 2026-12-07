import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { card, open, setup } from "./helpers";

// A board's own palette (#95): a swatch is changed with the built-in color
// picker (right-click, long press, Shift+Enter), the last swatch picks any
// color for one item, and Reset palette puts the defaults back.

const popover = (page: Page) => page.locator("#popover");
const board = async (request: APIRequestContext, id: number) =>
  (await (await request.get(`/api/boards/${id}?cards=0`)).json()) as {
    board: { palette: Record<string, string> };
    tags: { id: number; color: string }[];
    columns: { id: string; color: string }[];
  };
// What the person settles on in the color picker: typed as hex, then Apply.
const editor = (page: Page) => page.locator(".color-editor");
const choose = async (page: Page, color: string) => {
  await editor(page).getByLabel("Hex").fill(color);
  await editor(page).getByRole("button", { name: "Apply" }).click();
};

test.describe("board palette", () => {
  test("right-click changes a slot for the board; items keep their color; Reset palette puts the defaults back", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await request.patch(`/api/tags/${f.tagId}`, { data: { color: "#d347b2" } }); // pink
    await open(page, f.boardId);
    await page.locator(`.tag-strip [data-filter="${f.tagId}"] .tag-edit`).click();
    const pink = popover(page).locator('.swatch[data-swatch="pink"]');
    await expect(pink).toHaveAttribute("aria-pressed", "true");
    await expect(popover(page).getByRole("button", { name: "Reset palette" })).toHaveCount(0);
    await pink.click({ button: "right" });
    await choose(page, "#ff00aa");
    await expect.poll(async () => (await board(request, f.boardId)).board.palette).toEqual({ pink: "#ff00aa" });
    expect((await board(request, f.boardId)).tags[0].color).toBe("#d347b2"); // future picks only
    // The swatch offers the board's color now; the tag's own color shows in the last one.
    await expect(pink).toHaveCSS("background-color", "rgb(255, 0, 170)");
    await expect(pink).toHaveAttribute("aria-pressed", "false");
    await expect(popover(page).locator('.swatch[data-swatch="other"]')).toHaveAttribute("aria-pressed", "true");
    // Columns offer the same palette.
    await page.keyboard.press("Escape");
    await page.locator('[data-col-color="todo"]').click();
    await expect(popover(page).locator('.swatch[data-swatch="pink"]')).toHaveCSS("background-color", "rgb(255, 0, 170)");
    await popover(page).getByRole("button", { name: "Reset palette" }).click();
    await expect.poll(async () => (await board(request, f.boardId)).board.palette).toEqual({});
    await expect(popover(page).locator('.swatch[data-swatch="pink"]')).toHaveCSS("background-color", "rgb(211, 71, 178)");
    await expect(popover(page).getByRole("button", { name: "Reset palette" })).toHaveCount(0);
  });

  test("Shift+Enter on a swatch changes the slot from the keyboard", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.locator('[data-col-color="todo"]').click();
    const teal = popover(page).locator('.swatch[data-swatch="teal"]');
    await teal.focus();
    await page.keyboard.press("Shift+Enter");
    await choose(page, "#00ccdd");
    await expect.poll(async () => (await board(request, f.boardId)).board.palette).toEqual({ teal: "#00ccdd" });
    await expect(popover(page)).toBeVisible();
    await expect(popover(page).locator('.swatch[data-swatch="teal"]')).toBeFocused(); // kept across the redraw
    expect((await board(request, f.boardId)).columns.find((c) => c.id === "todo")!.color).not.toBe("#00ccdd");
  });

  test("the last swatch gives one item a color of its own, outside the palette", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.locator('[data-col-color="doing"]').click();
    const other = popover(page).locator('.swatch[data-swatch="other"]');
    await expect(other).toHaveText("+");
    await other.click();
    await choose(page, "#123abc");
    await expect.poll(async () => (await board(request, f.boardId)).columns.find((c) => c.id === "doing")!.color).toBe("#123abc");
    expect((await board(request, f.boardId)).board.palette).toEqual({});
    await expect(other).toHaveAttribute("aria-pressed", "true");
    await expect(other).toHaveCSS("background-color", "rgb(18, 58, 188)");
    await expect(other).toHaveText("");
  });

  test("the drawer's new tag offers the board's palette", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.patch(`/api/boards/${f.boardId}`, { data: { palette: { blue: "#0a0b0c" } } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.click("#tag-toggle");
    const first = page.locator('#color-palette .swatch[data-swatch="blue"]');
    await expect(first).toHaveCSS("background-color", "rgb(10, 11, 12)");
    await expect(first).toHaveAttribute("aria-pressed", "true"); // the first tag color is the default pick
    await page.fill("#new-tag-name", "fresh");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await board(request, f.boardId)).tags.map((t) => t.color)).toContain("#0a0b0c");
  });

  test("a tag count stays readable on a very light color in the dark theme", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo", tagged: true }]);
    await request.patch(`/api/tags/${f.tagId}`, { data: { color: "#f4f4a0" } });
    await page.emulateMedia({ colorScheme: "dark" });
    await open(page, f.boardId);
    const count = page.locator(`.tag-strip [data-filter="${f.tagId}"] .tag-count`);
    const fg = await page.evaluate(() => getComputedStyle(document.body).color);
    await expect(count).toHaveCSS("color", fg);
  });
});

test.describe("the color picker", () => {
  test("hex and RGB follow each other and the wheel; Escape and Cancel close only the picker", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.locator('[data-col-color="todo"]').click();
    await popover(page).locator('.swatch[data-swatch="blue"]').click({ button: "right" });
    await expect(editor(page)).toBeVisible();
    await expect(editor(page).getByRole("slider", { name: "Hue and saturation" })).toBeFocused();
    const hex = editor(page).getByLabel("Hex");
    const [r, g, b] = ["Red", "Green", "Blue"].map((c) => editor(page).getByLabel(c, { exact: true }));
    await expect(hex).toHaveValue("427ced"); // the slot's color to start from
    await hex.fill("#ff8000");
    await expect(r).toHaveValue("255");
    await expect(g).toHaveValue("128");
    await expect(b).toHaveValue("0");
    await b.fill("255");
    await expect(hex).toHaveValue("ff80ff");
    // The middle of the wheel has no saturation: a grey at the brightness set.
    const wheel = await editor(page).locator(".color-wheel").boundingBox();
    await page.mouse.click(wheel!.x + wheel!.width / 2, wheel!.y + wheel!.height / 2);
    await expect(r).toHaveValue(await g.inputValue());
    await expect(g).toHaveValue(await b.inputValue());
    // Arrows turn and saturate it.
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowRight");
    await expect(hex).not.toHaveValue("ffffff");
    // The popover's own actions wait while the picker is open.
    await expect(popover(page).getByRole("button", { name: "← Move left" })).toBeHidden();
    await expect(popover(page).getByRole("button", { name: "Move right →" })).toBeHidden();
    // Escape closes the picker, not the popover; nothing is saved.
    await page.keyboard.press("Escape");
    await expect(editor(page)).toHaveCount(0);
    await expect(popover(page)).toBeVisible();
    await expect(popover(page).getByRole("button", { name: "Move right →" })).toBeVisible();
    await expect(popover(page).locator('.swatch[data-swatch="blue"]')).toBeFocused();
    // A right-click on a color while the picker is open closes it.
    await popover(page).locator('.swatch[data-swatch="green"]').click({ button: "right" });
    await expect(editor(page)).toHaveCount(1);
    await popover(page).locator('.swatch[data-swatch="teal"]').click({ button: "right" });
    await expect(editor(page)).toHaveCount(0);
    await expect(popover(page)).toBeVisible();
    await popover(page).locator('.swatch[data-swatch="blue"]').press("Shift+Enter");
    await editor(page).getByRole("button", { name: "Cancel" }).click();
    await expect(editor(page)).toHaveCount(0);
    expect((await board(request, f.boardId)).board.palette).toEqual({});
  });

  test("a picker open in the drawer stays open, as it was, when the card changes elsewhere", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await page.click("#tag-toggle");
    await page.locator('#color-palette .swatch[data-swatch="red"]').click({ button: "right" });
    await editor(page).getByLabel("Hex").fill("#00ff00");
    await editor(page).getByLabel("Green", { exact: true }).focus();
    await request.patch(`/api/cards/${f.cards.A}`, { data: { title: "A, renamed elsewhere" } });
    await expect(card(page, "todo", "A, renamed elsewhere")).toBeVisible();
    await expect(editor(page).getByLabel("Hex")).toHaveValue("00ff00");
    await expect(editor(page).getByLabel("Green", { exact: true })).toBeFocused();
    await editor(page).getByRole("button", { name: "Apply" }).click();
    await expect.poll(async () => (await board(request, f.boardId)).board.palette).toEqual({ red: "#00ff00" });
  });
});

test.describe("board palette on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a long press on a swatch changes the slot; the tap that ends it picks nothing", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.locator('[data-col-color="todo"]').click();
    const red = popover(page).locator('.swatch[data-swatch="red"]');
    const before = (await board(request, f.boardId)).columns.find((c) => c.id === "todo")!.color;
    await red.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true });
    await page.waitForTimeout(650);
    await red.dispatchEvent("pointerup", { pointerType: "touch", isPrimary: true });
    await red.dispatchEvent("click");
    await expect(editor(page)).toHaveCount(1);
    await choose(page, "#ee1111");
    await expect.poll(async () => (await board(request, f.boardId)).board.palette).toEqual({ red: "#ee1111" });
    expect((await board(request, f.boardId)).columns.find((c) => c.id === "todo")!.color).toBe(before);
  });

  test("a long press the browser ends with a context menu and a cancel still changes the slot", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId);
    await page.locator('[data-col-color="todo"]').click();
    const amber = popover(page).locator('.swatch[data-swatch="amber"]');
    await amber.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true });
    await page.waitForTimeout(550);
    await amber.dispatchEvent("contextmenu");
    await amber.dispatchEvent("pointercancel", { pointerType: "touch", isPrimary: true });
    await choose(page, "#556600");
    await expect.poll(async () => (await board(request, f.boardId)).board.palette).toEqual({ amber: "#556600" });
  });
});
