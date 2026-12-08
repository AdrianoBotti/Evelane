import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, request, test, type Page } from "@playwright/test";
import { EDGE, EMPTY, FEATURED, MAIN, TOAST_CARD, WIDE, boardData, seed } from "./seed";

// Walks every screen and state of the UI and saves a screenshot of each, with a
// manifest describing what each one shows (for the visual reviewer). States
// that need a hover are skipped on touch screens.

test.describe.configure({ mode: "serial" });

const set = process.env.SHOTS_SET || "current";
let ids: Record<string, number> = {};
let dir = "";
const manifest: { file: string; description: string }[] = [];

test.beforeAll(async ({}, info) => {
  const api = await request.newContext({ baseURL: info.project.use.baseURL });
  ids = await seed(api);
  await api.dispose();
  dir = join("screenshots", set, info.project.name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
});

test.afterAll(() => {
  if (!dir) return; // beforeAll failed before choosing the folder
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
});

async function shot(page: Page, name: string, description: string) {
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: join(dir, `${name}.png`), animations: "disabled", caret: "hide" });
  manifest.push({ file: `${name}.png`, description });
}

async function open(page: Page, board: string, opts: { sidebarOpen?: boolean } = {}) {
  await page.addInitScript(
    ([id, sidebar]) => {
      if (sessionStorage.getItem("shots-init")) return; // only on the first load
      sessionStorage.setItem("shots-init", "1");
      localStorage.setItem("evelane.board", String(id));
      localStorage.setItem("evelane.sidebarOpen", sidebar ? "1" : "0");
    },
    [ids[board], opts.sidebarOpen ?? false] as const,
  );
  await page.goto("/");
  await expect(page.locator(".column").first()).toBeVisible();
}

const cardEl = (page: Page, title: string) =>
  page.locator(".card").filter({ has: page.locator(".card-title", { hasText: title }) });

async function openCard(page: Page, title: string) {
  await cardEl(page, title).click();
  await expect(page.locator("#drawer")).not.toHaveClass(/hidden/);
}

const touch = () => Boolean(test.info().project.use.hasTouch);

test("board", async ({ page }) => {
  await open(page, MAIN);
  await shot(page, "01-board", "Main board, sidebar closed: five columns, tagged cards, notes previews.");
});

test("board with sidebar", async ({ page }) => {
  await open(page, MAIN, { sidebarOpen: true });
  await shot(page, "02-board-sidebar", "Main board with the sidebar open: board list and new-board field.");
});

test("card hover", async ({ page }) => {
  test.skip(touch(), "no hover on touch screens");
  await open(page, MAIN);
  await cardEl(page, "Export a board as CSV").hover();
  await shot(page, "03-card-hover", "Pointer over a card: its archive and delete actions appear.");
});

test("tag filters", async ({ page, request: api }) => {
  const board = await boardData(api, ids[MAIN]!);
  const tag = (name: string) => board.tags.find((t) => t.name === name)!.id;
  await api.put(`/api/boards/${ids[MAIN]}/filters`, { data: { with: [tag("enhancement")], without: [tag("bug")] } });
  try {
    await open(page, MAIN);
    await shot(page, "04-filters", "Tag filter: cards with 'enhancement', without 'bug' (chips show both states).");
  } finally {
    await api.put(`/api/boards/${ids[MAIN]}/filters`, { data: { with: [], without: [] } });
  }
});

test("search", async ({ page }) => {
  await open(page, MAIN);
  await page.locator("#board-search").fill("onboarding");
  await shot(page, "05-search", "Search box with text: only matching cards are shown.");
});

test("empty board", async ({ page }) => {
  await open(page, EMPTY);
  await shot(page, "06-empty-board", "A board with columns and no cards or tags.");
});

test("many columns", async ({ page }) => {
  await open(page, WIDE);
  await shot(page, "07-many-columns", "Nine columns: more than fit, the column area scrolls sideways.");
});

test("edge cases", async ({ page }) => {
  await open(page, EDGE);
  await shot(page, "08-edge-cases", "Long titles, a long column name, long tag names, four tags on a card, long notes.");
});

test("drawer", async ({ page }) => {
  await open(page, MAIN);
  await openCard(page, FEATURED);
  await shot(page, "09-drawer", "Card drawer: title, notes, tags, log with entries by the user and the agent.");
  await page.locator("#log-details").check();
  await shot(page, "10-drawer-log-details", "Card drawer with 'Details': automatic events shown in the log too.");
});

test("drawer column picker", async ({ page }) => {
  await open(page, MAIN);
  await openCard(page, FEATURED);
  await page.locator("#drawer-column").click();
  await expect(page.locator("#popover")).not.toHaveClass(/hidden/);
  await shot(page, "10b-drawer-column-picker", "Column picker from the column name in the drawer header: move to a column, or to the top or bottom of this one.");
});

test("tag picker", async ({ page }) => {
  await open(page, MAIN);
  await openCard(page, FEATURED);
  await page.locator("#tag-toggle").click();
  await shot(page, "11-drawer-tag-picker", "Tag picker open in the drawer: search, tag chips, new tag with colors.");
});

test("create card", async ({ page, request: api }) => {
  const board = await boardData(api, ids[MAIN]!);
  const column = board.columns.find((c) => c.title === "To Do")!.id;
  await open(page, MAIN);
  await page.locator(`[data-add="${column}"]`).click();
  await expect(page.locator("#drawer")).not.toHaveClass(/hidden/);
  await shot(page, "12-drawer-create", "Drawer in create mode, opened from a column's add-card button.");
});

test("split window", async ({ page }) => {
  await open(page, MAIN);
  await openCard(page, FEATURED);
  await page.locator("#drawer-split").click();
  await expect(page.locator("#split-modal")).toBeVisible();
  await page.locator("#split-tasks").fill("Checklist on the first board\nExplain columns and tags\nSample board");
  await shot(page, "13-split-window", "Split window over the drawer, with three tasks typed in.");
});

test("settings", async ({ page }) => {
  await open(page, MAIN, { sidebarOpen: true });
  await page.click("#settings-toggle");
  await expect(page.locator("#popover")).not.toHaveClass(/hidden/);
  await shot(page, "02b-settings", "Settings popover from the cog at the top right of the sidebar: the person's name used in the log and History.");
});

test("tag popover", async ({ page, request: api }) => {
  const board = await boardData(api, ids[MAIN]!);
  const tag = board.tags.find((t) => t.name === "design")!.id;
  await open(page, MAIN);
  await page.locator(`[data-tag-edit="${tag}"]`).click();
  await expect(page.locator("#popover")).not.toHaveClass(/hidden/);
  await shot(page, "14-tag-popover", "Tag popover, from the ⋯ on a filter chip (or a right click): name, color, archive its cards, delete.");
});

test("column popover", async ({ page, request: api }) => {
  const board = await boardData(api, ids[MAIN]!);
  const column = board.columns.find((c) => c.title === "In Progress")!.id;
  await open(page, MAIN);
  await page.locator(`[data-col-color="${column}"]`).click();
  await expect(page.locator("#popover")).not.toHaveClass(/hidden/);
  await shot(page, "15-column-popover", "Column color and position popover, from the column's color dot.");
});

test("rename column and new column", async ({ page, request: api }) => {
  const board = await boardData(api, ids[MAIN]!);
  const column = board.columns.find((c) => c.title === "In Progress")!.id;
  await open(page, MAIN);
  await page.locator(`[data-col-title="${column}"]`).click();
  await expect(page.locator(".column-header .rename-input")).toBeFocused();
  await shot(page, "16-rename-column", "Column title being renamed in place.");
  await page.keyboard.press("Escape");
  await page.locator("[data-add-column]").click();
  await page.locator(".new-column .rename-input").fill("Review");
  await shot(page, "16b-new-column", "New column being named in place at the end of the row.");
  await page.keyboard.press("Escape");
});

test("delete card", async ({ page }) => {
  // Deleting is immediate, with Undo in a toast (no confirm dialog); undo it for the next screen size.
  await open(page, MAIN);
  await openCard(page, FEATURED);
  await page.locator("#drawer-delete").click();
  await expect(page.locator("#toast")).not.toHaveClass(/hidden/);
  await shot(page, "17-card-deleted", "Toast after deleting a card from the drawer, with Undo.");
  await page.locator("#toast-undo").click();
  await expect(cardEl(page, FEATURED)).toBeVisible();
});

test("archive", async ({ page }) => {
  await open(page, MAIN);
  await page.locator("#archive-toggle").click();
  await expect(page.locator(".archive-table")).toBeVisible();
  await page.mouse.move(0, 0); // no hover left on the toggle
  await shot(page, "18-archive", "Archive view: table of archived cards with tags, column, date and Restore.");
  await page.locator("[data-archived-card]").first().click();
  await expect(page.locator("#drawer")).not.toHaveClass(/hidden/);
  await shot(page, "19-archive-drawer", "Archive view with an archived card open in the drawer.");
});

test("history", async ({ page, request: api }) => {
  await api.post("/api/snapshots"); // at least one row (each screen size adds one)
  await open(page, MAIN);
  await page.locator("#history-toggle").click();
  await expect(page.locator(".snapshots-table")).toBeVisible();
  await page.mouse.move(0, 0); // no hover left on the toggle
  await shot(page, "19a-history", "History view: snapshots holding this board (time, why, cards on the board) with Restore, and Take snapshot.");
});

test("themes", async ({ page, request: api }) => {
  // One theme on the main board, made once (each screen size runs this).
  const board = (await (await api.get(`/api/boards/${ids[MAIN]}?cards=0`)).json()) as { themes: { id: number; name: string }[] };
  let night = board.themes.find((t) => t.name === "Night");
  if (!night) {
    night = await (
      await api.post(`/api/boards/${ids[MAIN]}/themes`, {
        data: { name: "Night", colors: { "bg-app": "#0f1720", "bg-column": "#16212c", "bg-card": "#1e2b38", accent: "#3fb6a8" }, palette: { blue: "#5fa8f5" } },
      })
    ).json();
    await api.post(`/api/boards/${ids[MAIN]}/themes`, { data: { name: "Paper", from: "light", colors: { "fg-muted": "#9a9a9a" } } });
  }
  await api.patch(`/api/boards/${ids[MAIN]}`, { data: { theme_id: night!.id } });
  // A tag with a color of its own, for Additional board colors (taken away at the end).
  const legacy = (await (await api.post(`/api/boards/${ids[MAIN]}/tags`, { data: { name: "legacy", color: "#2aa198" } })).json()) as { id: number };
  await open(page, MAIN, { sidebarOpen: true });
  await page.click("#settings-toggle");
  await page.click("#settings-themes");
  await expect(page.locator(".themes-view")).toBeVisible();
  await page.mouse.move(0, 0);
  await shot(page, "19c-themes", "Themes view, from Settings: the board's themes (Default, two of its own with Night active, New theme), Night's colors, palette and additional board colors, the interactive preview, and the contrast check.");
  await page.locator(".theme-preview .pv-link").click();
  await expect(page.locator(".color-editor")).toBeVisible();
  await page.mouse.move(0, 0);
  await shot(page, "19d-themes-color", "Themes view: the preview's accent text picked; the Accent row is highlighted and the picker column is on it.");
  await page.keyboard.press("Escape");
  await page.locator("[data-theme-open]").filter({ hasText: "Paper" }).click();
  await page.mouse.move(0, 0);
  await shot(page, "19e-themes-warnings", "Themes view: a light theme whose muted text is too faint: the contrast table with the problem, its fix and a suggested color to apply.");
  await page.locator("[data-theme-new-open]").click();
  await page.mouse.move(0, 0);
  await shot(page, "19e2-themes-new", "Themes view: New theme, starting from any saved theme: built in, this board's, and other boards'.");
  await page.locator("#themes-back").click();
  await page.locator("#theme-toggle").click(); // System → Light
  await page.locator("#theme-toggle").click(); // → Dark
  await page.locator("#theme-toggle").click(); // → Custom: Night
  await expect(page.locator("html")).toHaveAttribute("data-custom-theme", "");
  await page.mouse.move(0, 0);
  await shot(page, "19f-custom-theme", "The board under its Custom theme Night: its colors, and the palette's blue recoloring the columns and tags painted blue.");
  await api.patch(`/api/boards/${ids[MAIN]}`, { data: { theme_id: null } });
  await api.delete(`/api/tags/${legacy.id}`);
});

test("history with agent entries", async ({ page, request: api }) => {
  const board = await api.post("/api/boards", { data: { name: "Agent history" } });
  const id = (await board.json()).id as number;
  const agent = { "X-Evelane-Agent": "claude-code/claude-sonnet-5-5", "X-Evelane-On-Behalf": "user" };
  const columns = (await (await api.get(`/api/boards/${id}`)).json()).columns as { id: string }[];
  const card = await api.post(`/api/boards/${id}/cards`, { data: { title: "Cog button", column_id: columns[0].id }, headers: agent });
  const cardId = (await card.json()).id as number;
  await api.patch(`/api/cards/${cardId}`, { data: { column_id: columns[1].id }, headers: agent });
  ids["Agent history"] = id;
  await open(page, "Agent history");
  await page.locator("#history-toggle").click();
  await expect(page.locator(".changes-table td.col-who").first()).toBeVisible();
  await page.mouse.move(0, 0);
  await shot(page, "19b-history-agents", "History with agent entries: the Who column holds the Agent badge, tool/model and the person it acted for.");
  await api.delete(`/api/boards/${id}`);
});

test("toast", async ({ page, request: api }) => {
  await open(page, MAIN);
  await openCard(page, TOAST_CARD);
  try {
    await page.locator("#drawer-archive").click();
    await expect(page.locator("#toast")).not.toHaveClass(/hidden/);
    await shot(page, "20-toast", "Toast after archiving a card from the drawer, with Undo.");
  } finally {
    // Restore it for the next screen size.
    const archived = await (await api.get(`/api/boards/${ids[MAIN]}/archived`)).json();
    const card = archived.find((c: { title: string }) => c.title === TOAST_CARD);
    if (card) await api.patch(`/api/cards/${card.id}`, { data: { archived: false } });
  }
});

test("rename board", async ({ page }) => {
  await open(page, MAIN);
  await page.locator("#board-title").click();
  await expect(page.locator("#board-title .rename-input")).toBeVisible();
  await shot(page, "21-rename-board", "Board title being renamed in place.");
});
