import { expect, type APIRequestContext, type Page } from "@playwright/test";

// Each test builds its own board through the API, then opens it in the UI by
// presetting the saved-board preference.

export interface Fixture {
  boardId: number;
  tagId: number;
  cards: Record<string, number>;
}

let seq = 0;

export async function setup(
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

export async function open(page: Page, boardId: number, opts: { sidebarOpen?: boolean } = {}) {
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

// Opens the board and waits for the first live refresh, the one the change
// feed's first event triggers (it re-reads the boards): a change made over the
// API after that is applied card by card.
export async function openLive(page: Page, boardId: number, opts: { sidebarOpen?: boolean } = {}) {
  let lists = 0;
  page.on("request", (r) => {
    if (r.method() === "GET" && new URL(r.url()).pathname === "/api/boards") lists++;
  });
  await open(page, boardId, opts);
  await expect.poll(() => lists).toBeGreaterThanOrEqual(2); // at start, then the live refresh
  await page.waitForLoadState("networkidle");
}

export async function columnTitles(request: APIRequestContext, boardId: number): Promise<string[]> {
  const d = await (await request.get(`/api/boards/${boardId}`)).json();
  return d.columns.map((c: { title: string }) => c.title);
}

export async function cardOrder(request: APIRequestContext, boardId: number, column: string): Promise<string> {
  const d = await (await request.get(`/api/boards/${boardId}`)).json();
  return d.cards
    .filter((c: { column_id: string }) => c.column_id === column)
    .map((c: { title: string }) => c.title)
    .join("");
}

// A card on the board (not archived), read with one small request.
export async function cardData(request: APIRequestContext, cardId: number) {
  const r = await request.get(`/api/cards/${cardId}`);
  const c = r.ok() ? await r.json() : null;
  if (!c || c.archived_at !== null) throw new Error(`card ${cardId} not on the board`);
  return c as { id: number; title: string; notes: string; column_id: string; tag_ids: number[] };
}

export async function cardExists(request: APIRequestContext, cardId: number) {
  try {
    await cardData(request, cardId);
    return true;
  } catch {
    return false;
  }
}

export const card = (page: Page, column: string, title: string) =>
  page.locator(`[data-dropzone="${column}"] .card`).filter({
    has: page.locator(".card-title", { hasText: new RegExp(`^${title}$`) }),
  });

// HTML5 drag with small mouse steps: the drop index logic moves the ghost one
// card at a time as the pointer crosses each card's edge band.
export async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 5, from.y + 5, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 60 });
  await page.mouse.up();
}

// Waits until no CSS transition or animation runs (a sidebar or drawer sliding in).
export async function settled(page: Page) {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
}

// Lets the page run what it queued with setTimeout(0), e.g. a check made
// once focus has settled.
export async function flushTimers(page: Page) {
  await page.evaluate(() => new Promise((r) => setTimeout(r)));
}

// The element's box, once it has one: a live redraw (the change feed after a
// write) can replace the element just as it is measured, so try again.
export async function box(locator: ReturnType<Page["locator"]>) {
  for (let i = 0; i < 50; i++) {
    const b = await locator.boundingBox().catch(() => null);
    if (b) return b;
    await locator.page().waitForTimeout(50);
  }
  throw new Error("element not visible");
}

/** Counts PATCH requests made while `fn` runs. */
export async function patchesDuring(page: Page, fn: () => Promise<void>): Promise<number> {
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
