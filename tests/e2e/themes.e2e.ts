import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { open, setup } from "./helpers";

// A board's themes (#98): the Themes view opens from Settings, a board keeps
// several themes with one active, and the theme button's Custom shows it.

interface ThemeOut {
  id: number;
  name: string;
  colors: Record<string, string>;
  base: Record<string, string>;
  palette: Record<string, string>;
}
const boardOf = async (request: APIRequestContext, id: number) =>
  (await (await request.get(`/api/boards/${id}?cards=0`)).json()) as {
    board: { theme_id: number | null; palette: Record<string, string> };
    themes: ThemeOut[];
  };
const view = (page: Page) => page.locator(".themes-view");
const editor = (page: Page) => page.locator(".color-editor:not(.color-editor-inactive)");
// On wide screens (the suite's window) the picker stays open in its own column.
const picker = (page: Page) => page.locator('[data-color-host="picker"] .color-editor');
const choose = async (page: Page, color: string) => {
  await editor(page).getByLabel("Hex").fill(color);
  await editor(page).getByRole("button", { name: "Apply" }).click();
};
// The cog is in the sidebar: the tests that open Themes open the board with it.
const openThemes = async (page: Page) => {
  await page.locator("#settings-toggle").click();
  await page.locator("#settings-themes").click();
  await expect(view(page)).toBeVisible();
};
const themeButton = (page: Page) => page.locator("#theme-toggle");
// New theme, started from one of the saved themes listed: "light", "dark"
// (built in) or a theme's name.
const newFrom = async (page: Page, name: string) => {
  await page.locator("[data-theme-new-open]").click();
  const source = name === "light" || name === "dark" ? page.locator(`[data-theme-from="${name}"]`) : page.locator(".theme-source").filter({ hasText: name });
  await source.first().click();
};

test.describe("themes", () => {
  test("opens from Settings, makes a theme, changes a color, and goes back to the board", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    await expect(page.locator("#archive-toggle")).toBeHidden();
    await expect(page.locator(".themes-list .theme-item")).toHaveText(["DefaultActive", "+New theme"]);
    await expect(page.locator("[data-theme-open=default]")).toHaveAttribute("aria-pressed", "true");

    await newFrom(page, "dark");
    await expect(page.locator("#theme-name")).toHaveValue("New theme");
    await expect(page.locator("#theme-name")).toBeFocused();
    const [made] = (await boardOf(request, f.boardId)).themes;
    expect(made.colors["bg-app"]).toBe("#141417");

    // The picker opens under the color it changes.
    await page.locator('[data-theme-color="bg-card"]').click();
    await expect(picker(page)).toHaveAttribute("aria-label", "Change Card");
    await choose(page, "#203040");
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes[0].colors["bg-card"]).toBe("#203040");
    await expect(page.locator(".theme-preview")).toHaveAttribute("style", /--bg-card:#203040/);
    await expect(page.locator('[data-theme-color="bg-card"] .theme-color-hex')).toHaveText("#203040");

    // Renamed in place.
    await page.locator("#theme-name").fill("Night");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes[0].name).toBe("Night");
    await expect(page.locator("[data-theme-open]").nth(1)).toContainText("Night");

    await page.locator("#themes-back").click();
    await expect(page.locator(".column").first()).toBeVisible();
    await expect(page.locator("#archive-toggle")).toBeVisible();
    await expect(page.locator("#themes-back")).toBeHidden();
  });

  test("Set active makes it active and shows it on Custom; Custom is skipped on a board without one", async ({ page, request }) => {
    const f = await setup(request, []);
    const plain = await setup(request, []);
    await request.post(`/api/boards/${f.boardId}/themes`, { data: { name: "Ink", colors: { "bg-app": "#102030" } } });
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    await page.locator("[data-theme-open]").filter({ hasText: "Ink" }).click();
    await view(page).getByRole("button", { name: "Set active" }).click();
    await expect.poll(async () => (await boardOf(request, f.boardId)).board.theme_id).not.toBeNull();
    await expect(view(page).locator(".theme-active-note")).toHaveText("Active on this board");
    await expect(themeButton(page)).toHaveAttribute("data-theme", "custom");
    // Applied to the app right away.
    await expect(page.locator("html")).toHaveCSS("--bg-app", "#102030");
    await page.locator("#themes-back").click();
    await expect(page.locator("html")).toHaveCSS("--bg-app", "#102030");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(16, 32, 48)");

    // Kept across a reload, before the board loads (the head script).
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-custom-theme", "");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(16, 32, 48)");

    // Another board from the sidebar: the view stays on Themes; that board has none.
    await openThemes(page);
    await page.locator("#board-list").getByText(/^e2e /).last().click();
    await expect(view(page)).toBeVisible();
    await expect(page.locator("[data-theme-open]")).toHaveCount(1);
    await expect(page.locator("html")).not.toHaveAttribute("data-custom-theme", "");
    // The theme button is hidden in Themes; back on that board, it skips Custom.
    await expect(themeButton(page)).toBeHidden();
    await page.locator("#themes-back").click();
    await expect(themeButton(page)).toHaveAttribute("title", /Custom \(this board has none/);
    // System → Light → Dark → System.
    for (const next of ["system", "light", "dark", "system"]) {
      await themeButton(page).click();
      await expect(themeButton(page)).toHaveAttribute("data-theme", next);
    }
    expect(plain.boardId).toBeGreaterThan(0);
  });

  test("a theme's palette recolors columns painted with a palette color; a pick under it stores the board's color", async ({ page, request }) => {
    const f = await setup(request, []);
    await request.patch(`/api/boards/${f.boardId}/columns/todo`, { data: { color: "#427ced" } }); // standard blue
    await request.patch(`/api/boards/${f.boardId}/columns/doing`, { data: { color: "#123456" } }); // own color
    const theme = (await (
      await request.post(`/api/boards/${f.boardId}/themes`, { data: { name: "Soft", from: "light", palette: { blue: "#88aaff", green: "#33aa66" } } })
    ).json()) as ThemeOut;
    await request.patch(`/api/boards/${f.boardId}`, { data: { theme_id: theme.id } });
    await page.addInitScript(() => localStorage.setItem("evelane.theme", "custom"));
    await open(page, f.boardId);
    await expect(page.locator('.column[data-col="todo"]')).toHaveAttribute("style", /--col-color:#88aaff/);
    await expect(page.locator('.column[data-col="doing"]')).toHaveAttribute("style", /--col-color:#123456/);
    // The swatches offer the theme's colors; picking one stores the board's.
    await page.locator('[data-col-color="doing"]').click();
    const green = page.locator('#popover .swatch[data-swatch="green"]');
    await expect(green).toHaveCSS("background-color", "rgb(51, 170, 102)");
    await green.click();
    await expect
      .poll(async () => ((await (await request.get(`/api/boards/${f.boardId}?cards=0`)).json()) as { columns: { id: string; color: string }[] }).columns.find((c) => c.id === "doing")!.color)
      .toBe("#34915d");
    await expect(page.locator('.column[data-col="doing"]')).toHaveAttribute("style", /--col-color:#33aa66/);
    // Back on Light, the board's own colors.
    await page.keyboard.press("Escape");
    await themeButton(page).click(); // Custom → System
    await expect(page.locator('.column[data-col="todo"]')).toHaveAttribute("style", /--col-color:#427ced/);
  });

  test("the palette is edited from the Themes view: a theme's, or Default's (the board's)", async ({ page, request }) => {
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    await page.locator('[data-theme-slot="red"]').click();
    await choose(page, "#aa1122");
    await expect.poll(async () => (await boardOf(request, f.boardId)).board.palette).toEqual({ red: "#aa1122" });
    await expect(page.locator('[data-theme-slot="red"]')).toHaveClass(/swatch-changed/);
    // Default's standard is the built-in one: reset only.
    await expect(view(page).getByRole("button", { name: "Make it the standard" })).toHaveCount(0);

    // A new theme copies Default's palette as its own standard: nothing changed.
    await newFrom(page, "light");
    await expect(page.locator(".swatch-changed")).toHaveCount(0);
    await expect(page.locator(".theme-changed")).toHaveCount(0);
    await page.locator('[data-theme-slot="blue"]').click();
    await choose(page, "#0011aa");
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes[0].palette).toEqual({ blue: "#0011aa" });
    await expect(page.locator('[data-theme-slot="blue"]')).toHaveClass(/swatch-changed/);
    await view(page).getByRole("button", { name: "Reset to the theme's standard" }).click();
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes[0].palette).toEqual({});
    await expect(page.locator('[data-theme-slot="blue"]')).not.toHaveClass(/swatch-changed/);

    await page.locator('[data-theme-slot="green"]').click();
    await choose(page, "#00aa11");
    await view(page).getByRole("button", { name: "Make it the standard" }).click();
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes[0]).toMatchObject({ base: { green: "#00aa11" }, palette: {} });
    await expect(page.locator(".swatch-changed")).toHaveCount(0);
    expect((await boardOf(request, f.boardId)).board.palette).toEqual({ red: "#aa1122" });
  });

  test("a new theme starts from any saved theme, those of other boards marked", async ({ page, request }) => {
    const other = await setup(request, []);
    await request.post(`/api/boards/${other.boardId}/themes`, { data: { name: "Shared", colors: { accent: "#ff8800" }, palette: { red: "#330000" } } });
    const f = await setup(request, []);
    await request.post(`/api/boards/${f.boardId}/themes`, { data: { name: "Mine" } });
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    await page.locator("[data-theme-new-open]").click();
    await expect(page.locator("[data-theme-new-open]")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".theme-source").filter({ hasText: "Mine" })).toContainText("this board");
    const shared = page.locator(".theme-source").filter({ hasText: "Shared" });
    await expect(shared).toContainText(/from board “e2e /);
    await shared.click();
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes.map((t) => [t.name, t.colors.accent, t.base, t.palette])).toEqual([
      ["Mine", "#7080f2", {}, {}],
      ["Shared", "#ff8800", { red: "#330000" }, {}],
    ]);
    await expect(page.locator("#theme-name")).toHaveValue("Shared");
    // A theme of this board is copied under a new name.
    await newFrom(page, "Mine");
    await expect(page.locator("#theme-name")).toHaveValue("Mine copy");
  });

  test("editing the active theme on Custom changes only the preview until Themes closes", async ({ page, request }) => {
    const f = await setup(request, []);
    const t = (await (await request.post(`/api/boards/${f.boardId}/themes`, { data: { name: "Ink", colors: { "bg-app": "#102030" } } })).json()) as ThemeOut;
    await request.patch(`/api/boards/${f.boardId}`, { data: { theme_id: t.id } });
    await page.addInitScript(() => localStorage.setItem("evelane.theme", "custom"));
    await open(page, f.boardId, { sidebarOpen: true });
    await expect(page.locator("html")).toHaveCSS("--bg-app", "#102030");
    await openThemes(page);
    await page.locator('[data-theme-color="bg-app"]').click();
    await choose(page, "#302010");
    await expect(page.locator(".theme-preview")).toHaveAttribute("style", /--bg-app:#302010/);
    await expect(page.locator("html")).toHaveCSS("--bg-app", "#102030");
    await page.locator("#themes-back").click();
    await expect(page.locator("html")).toHaveCSS("--bg-app", "#302010");
  });

  test("the preview paints tags and columns only with the theme's palette", async ({ page, request }) => {
    const f = await setup(request, []);
    const { columns } = (await (await request.get(`/api/boards/${f.boardId}?cards=0`)).json()) as { columns: { id: string }[] };
    await request.patch(`/api/boards/${f.boardId}/columns/${columns[0]!.id}`, { data: { color: "#123456" } }); // its own color
    await request.post(`/api/boards/${f.boardId}/tags`, { data: { name: "urgent", color: "#dd4f4f" } }); // standard red
    await request.post(`/api/boards/${f.boardId}/tags`, { data: { name: "odd", color: "#abcdef" } }); // its own color
    await request.post(`/api/boards/${f.boardId}/themes`, { data: { name: "Ink", palette: { red: "#ff0000" } } });
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    await page.locator("[data-theme-open]").filter({ hasText: "Ink" }).click();
    const preview = page.locator(".theme-preview");
    // Every tag slot once, named after a board tag of that color when there is one.
    await expect(preview.locator(".card-tag")).toHaveCount(6); // the setup's own tags take some names
    await expect(preview.locator(".card-tag").last()).toHaveText("urgent");
    await expect(preview.locator(".card-tag").last()).toHaveAttribute("style", /--chip-color:#ff0000/);
    await expect(preview).not.toContainText("odd");
    await expect(preview.locator("[data-pick^='own:']")).toHaveCount(0);
    // The column with its own color is drawn with a palette color.
    await expect(preview.locator(".pv-column").first()).toHaveAttribute("style", /--col-color:#768097/);
    // Colors outside the palette are listed with what uses them.
    const additional = page.locator(".theme-additional");
    await expect(additional.locator("tbody tr").filter({ hasText: "#123456" })).toContainText(/column “.+”/);
    await expect(additional.locator("tbody tr").filter({ hasText: "#abcdef" })).toContainText("tag “odd”");
    await expect(additional).not.toContainText("urgent");
    // A color there opens the picker; applying it changes the color on the board.
    await additional.locator('[data-theme-extra="#abcdef"]').click();
    await expect(picker(page)).toHaveAttribute("aria-label", "Change #abcdef on the board");
    await choose(page, "#fedcba");
    await expect
      .poll(async () => ((await (await request.get(`/api/boards/${f.boardId}?cards=0`)).json()) as { tags: { name: string; color: string }[] }).tags.find((t) => t.name === "odd")!.color)
      .toBe("#fedcba");
    await expect(additional.locator("tbody tr").filter({ hasText: "#fedcba" })).toContainText("tag “odd”");
  });

  test("picking a part of the preview shows what paints it and opens its picker", async ({ page, request }) => {
    const f = await setup(request, []);
    const { columns } = (await (await request.get(`/api/boards/${f.boardId}?cards=0`)).json()) as { columns: { id: string }[] };
    await request.patch(`/api/boards/${f.boardId}/columns/${columns[0]!.id}`, { data: { color: "#427ced" } }); // standard blue
    await request.post(`/api/boards/${f.boardId}/themes`, { data: { name: "Ink" } });
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    // Default: its colors don't change, but the setting is shown.
    await page.locator(".theme-preview .pv-card").first().click({ position: { x: 4, y: 4 } });
    await expect(page.locator(".pv-picked")).toContainText("Painted by Card: Default's built-in colors don't change");
    await expect(page.locator('[data-pick-row="color:bg-card"]')).toHaveClass(/theme-highlight/);
    await page.locator("[data-theme-open]").filter({ hasText: "Ink" }).click();
    await page.locator(".theme-preview .pv-card-notes").first().click();
    await expect(page.locator(".pv-picked")).toHaveText("Painted by Muted text.");
    await expect(picker(page)).toHaveAttribute("aria-label", "Change Muted text");
    await expect(page.locator(".theme-preview .pv-card-notes").first()).toHaveClass(/pv-selected/);
    // The column's dot: the palette's blue.
    await page.locator(".theme-preview .pv-column").first().locator(".pv-dot").click();
    await expect(page.locator(".pv-picked")).toHaveText("Painted by Blue in the palette.");
    await expect(page.locator('[data-theme-slot="blue"]')).toHaveClass(/theme-highlight/);
    await expect(picker(page)).toHaveAttribute("aria-label", "Change Blue");
    // Working in the picker keeps the selection; a press on empty space clears it.
    await picker(page).getByLabel("Hex").click();
    await expect(page.locator('[data-theme-slot="blue"]')).toHaveClass(/theme-highlight/);
    await page.locator("#themes-heading").click();
    await expect(page.locator(".theme-highlight, .pv-selected")).toHaveCount(0);
    await expect(page.locator(".pv-picked")).toBeHidden();
    await expect(picker(page)).toHaveClass(/color-editor-inactive/);
  });

  test("warns about pairs that read poorly with a fix to apply, copies, deletes with Undo", async ({ page, request }) => {
    const f = await setup(request, []);
    await request.post(`/api/boards/${f.boardId}/themes`, { data: { name: "Dim", colors: { "fg-muted": "#33333a" } } });
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    await expect(page.locator(".theme-ok")).toBeVisible(); // Default reads well
    await page.locator("[data-theme-open]").filter({ hasText: "Dim" }).click();
    const row = page.locator(".theme-warnings tbody tr").filter({ hasText: "Muted text on" });
    await expect(row.locator(".col-problem")).toContainText("Muted text on Page background, Column and Card");
    await expect(row.locator(".col-fix")).toContainText("Make Muted text lighter");
    await row.locator("[data-theme-fix]").click();
    await expect(page.locator(".theme-ok")).toBeVisible();
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes[0].colors["fg-muted"]).not.toBe("#33333a");
    await request.patch(`/api/themes/${(await boardOf(request, f.boardId)).themes[0].id}`, { data: { colors: { "fg-muted": "#33333a" } } });

    await newFrom(page, "Dim");
    await expect(page.locator("#theme-name")).toHaveValue("Dim copy");
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes.map((t) => t.name)).toEqual(["Dim", "Dim copy"]);

    await view(page).getByRole("button", { name: "Delete theme" }).click();
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes.map((t) => t.name)).toEqual(["Dim"]);
    await expect(page.locator("[data-theme-open=default]")).toHaveAttribute("aria-pressed", "true");
    await page.locator("#toast-undo").click();
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes.map((t) => t.name)).toEqual(["Dim", "Dim copy"]);
  });

  test("on a phone, opening Themes moves the sidebar out of the way", async ({ page, request }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const f = await setup(request, []);
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    await expect(page.locator("#sidebar")).toHaveClass(/collapsed/);
    await page.locator('[data-theme-slot="red"]').click(); // reachable, not under the sidebar
    // Narrower than wide screens: the picker opens under the palette it changes.
    await expect(page.locator('[data-color-host="palette"] .color-editor')).toBeVisible();
  });

  test("the picker stays open on wide screens: white until something is selected, the preview following live", async ({ page, request }) => {
    const f = await setup(request, []);
    await request.post(`/api/boards/${f.boardId}/themes`, { data: { name: "Ink" } });
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    await page.locator("[data-theme-open]").filter({ hasText: "Ink" }).click();
    await expect(picker(page)).toHaveClass(/color-editor-inactive/);
    await expect(picker(page)).toHaveAttribute("aria-label", "Select a color to change");
    await expect(picker(page).getByLabel("Hex")).toHaveValue("ffffff");
    // Selecting a row loads it; typing shows in the preview before it is saved.
    await page.locator('[data-theme-color="accent"]').click();
    await expect(page.locator('[data-pick-row="color:accent"]')).toHaveClass(/theme-highlight/);
    await expect(picker(page)).not.toHaveClass(/color-editor-inactive/);
    await picker(page).getByLabel("Hex").fill("#ff8800");
    await expect(page.locator(".theme-preview")).toHaveAttribute("style", /--accent:#ff8800/);
    expect((await boardOf(request, f.boardId)).themes[0].colors.accent).toBe("#7080f2");
    // Cancel: back as it was, nothing selected.
    await picker(page).getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator(".theme-preview")).toHaveAttribute("style", /--accent:#7080f2/);
    await expect(picker(page)).toHaveClass(/color-editor-inactive/);
    // Apply saves, and the row stays selected with the picker on the new color.
    await page.locator('[data-theme-color="accent"]').click();
    await choose(page, "#ff8800");
    await expect.poll(async () => (await boardOf(request, f.boardId)).themes[0].colors.accent).toBe("#ff8800");
    await expect(page.locator('[data-pick-row="color:accent"]')).toHaveClass(/theme-highlight/);
    await expect(picker(page).getByLabel("Hex")).toHaveValue("ff8800");
    // Default's colors: shown, read-only.
    await page.locator("[data-theme-open=default]").click();
    await page.locator(".theme-preview .pv-card").first().click({ position: { x: 4, y: 4 } });
    await expect(picker(page)).toHaveClass(/color-editor-inactive/);
    await expect(picker(page)).toHaveAttribute("aria-label", "Card: built in, not changed here");
  });

  test("exports a theme to a file and imports it into another board (#117)", async ({ page, request }) => {
    const f = await setup(request, []);
    const other = await setup(request, []);
    await request.post(`/api/boards/${f.boardId}/themes`, {
      data: { name: "Sea", from: "light", colors: { accent: "#1188aa" }, base: { blue: "#112233" }, palette: { red: "#aa2222" } },
    });
    await open(page, f.boardId, { sidebarOpen: true });
    await openThemes(page);
    await page.locator("[data-theme-open]").filter({ hasText: "Sea" }).click();
    const downloading = page.waitForEvent("download");
    await view(page).getByRole("button", { name: "Export to file" }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe("Sea.evelane-theme.json");
    const file = await download.path();

    // Into the other board, from New theme; a second import gets a number.
    await page.locator("#board-list").getByText(/^e2e /).last().click();
    await page.locator("[data-theme-new-open]").click();
    await page.locator("#theme-import-file").setInputFiles(file);
    await expect(page.locator("#theme-name")).toHaveValue("Sea");
    const [imported] = (await boardOf(request, other.boardId)).themes;
    const [source] = (await boardOf(request, f.boardId)).themes;
    expect({ colors: imported.colors, base: imported.base, palette: imported.palette }).toEqual({
      colors: source.colors,
      base: source.base,
      palette: source.palette,
    });
    await page.locator("[data-theme-new-open]").click();
    await page.locator("#theme-import-file").setInputFiles(file);
    await expect(page.locator("#theme-name")).toHaveValue("Sea 2");

    // Anything else is refused, saying why; nothing is added.
    await page.locator("[data-theme-new-open]").click();
    await page.locator("#theme-import-file").setInputFiles({ name: "notes.json", mimeType: "application/json", buffer: Buffer.from('{"a":1}') });
    await expect(page.locator("#toast-message")).toHaveText("Could not import notes.json: It isn't an Evelane theme file");
    // The same file again is read again.
    await page.locator("#toast-message").evaluate((el) => (el.textContent = ""));
    await page.locator("#theme-import-file").setInputFiles({ name: "notes.json", mimeType: "application/json", buffer: Buffer.from('{"a":1}') });
    await expect(page.locator("#toast-message")).toHaveText("Could not import notes.json: It isn't an Evelane theme file");
    expect((await boardOf(request, other.boardId)).themes).toHaveLength(2);
  });
});
