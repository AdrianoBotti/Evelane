import { api } from "./api";
import { loadBoard, renderBoard } from "./board";
import { state } from "./state";
import { showToast } from "./toast";
import type { Card } from "./types";

// Moves show at once: the board's data and screen change before the request,
// so a next drag or key press starts from where the card now is. The requests
// go one at a time, in order, and the board reloads from the server after the
// last one (or a failure), which corrects anything the guess got wrong.
let saving: Promise<void> = Promise.resolve();
let movesPending = 0;

export function moveCard(card: Card, columnId: string, position?: number): Promise<void> {
  showMove(card.id, columnId, position);
  movesPending++;
  const run = saving.then(async () => {
    let failed = false;
    try {
      await api(`/api/cards/${card.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(position === undefined ? { column_id: columnId } : { column_id: columnId, position }),
      });
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      movesPending--;
      // Reload even on failure so the board matches the server, not the move.
      if (failed || movesPending === 0) await loadBoard(card.board_id);
    }
  });
  saving = run.catch(() => {});
  return run;
}

// The move in the board's data, as the server will make it: `position` is the
// index among the other cards of the target column, the end when left out.
function showMove(cardId: number, columnId: string, position?: number) {
  const data = state.current;
  const from = data?.cards.findIndex((c) => c.id === cardId) ?? -1;
  if (!data || from < 0) return;
  const [old] = data.cards.splice(from, 1);
  const card: Card = { ...old, column_id: columnId, display: old.column_id === columnId ? old.display : "auto" };
  const others = data.cards.flatMap((c, i) => (c.column_id === columnId ? [i] : []));
  let at: number;
  if (position !== undefined && position < others.length) at = others[Math.max(0, position)];
  else if (others.length > 0) at = others[others.length - 1] + 1;
  else {
    // An empty column: before the first card of a later column.
    const order = new Map(data.columns.map((c, i) => [c.id, i]));
    const mine = order.get(columnId) ?? 0;
    at = data.cards.findIndex((c) => (order.get(c.column_id) ?? 0) > mine);
    if (at < 0) at = data.cards.length;
  }
  data.cards.splice(at, 0, card);
  // A load already under way read the board before this move: it must not
  // draw it back (loadBoard and refreshCards give way to a newer seq).
  state.loadSeq++;
  renderBoard();
}

// Cards are dragged with pointer events, not the browser's drag and drop: that
// one drops nothing when the card under the pointer is the one being moved
// around (the drag then ends with the card snapping back), and has no Escape
// of its own to the page. The card itself is the placeholder, moved among the
// others as the pointer goes; a copy of it follows the pointer.

// How far the pointer moves (px) before a press becomes a drag, not a click.
const DRAG_THRESHOLD = 5;
// Near an edge of the board (px), the board scrolls by up to this much a frame.
const SCROLL_EDGE = 48;
const SCROLL_STEP = 16;
// How long (ms) the pointer must stay over a new place before the placeholder
// moves there: a quick sweep across the board reshuffles nothing on its way.
// A drop always lands where the pointer is let go.
const SETTLE_MS = 150;

export function wireCardDrag(el: HTMLElement, id: number) {
  el.addEventListener("pointerdown", (e) => {
    // Touch keeps scrolling the board; the buttons on a card are clicks.
    if (e.button !== 0 || e.pointerType === "touch" || state.draggingId !== null || state.draggingColId !== null) return;
    if ((e.target as Element).closest("button, a, input, textarea, select")) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let drag: CardDrag | null = null;
    const move = (ev: PointerEvent) => {
      if (!drag) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
        // A redraw since the press (the last move's reload) replaced the
        // element: drag the one on screen now.
        const current = el.isConnected ? el : document.querySelector<HTMLElement>(`[data-card="${id}"]`);
        if (!current?.parentElement) return cancel();
        drag = new CardDrag(current, id, startX, startY);
      }
      ev.preventDefault();
      drag.move(ev.clientX, ev.clientY);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
    };
    const up = () => {
      stop();
      if (drag) {
        swallowClick();
        drag.drop();
      }
    };
    const cancel = () => {
      stop();
      drag?.cancel();
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !drag) return;
      ev.preventDefault();
      ev.stopPropagation();
      cancel();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
  });
}

// The click that ends a drag is not a click on the card (or outside the drawer).
function swallowClick() {
  const swallow = (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
  };
  window.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", swallow, { capture: true }));
}

class CardDrag {
  private readonly image: HTMLElement;
  private readonly offsetX: number;
  private readonly offsetY: number;
  private readonly home: { zone: HTMLElement; next: Element | null };
  private x: number;
  private y: number;
  // Whether the pointer is over a column, where a drop puts the card.
  private overColumn = true;
  private frame = 0;
  // The place the pointer is over, waiting SETTLE_MS before the card moves there.
  private pending: { zone: HTMLElement; idx: number } | null = null;
  private settle: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly el: HTMLElement,
    private readonly id: number,
    x: number,
    y: number,
  ) {
    const rect = el.getBoundingClientRect();
    this.offsetX = x - rect.left;
    this.offsetY = y - rect.top;
    this.x = x;
    this.y = y;
    this.home = { zone: el.parentElement!, next: el.nextElementSibling };
    const image = el.cloneNode(true) as HTMLElement;
    image.classList.add("drag-image");
    image.classList.remove("open");
    image.removeAttribute("data-card");
    image.removeAttribute("tabindex");
    image.removeAttribute("role");
    image.removeAttribute("aria-label");
    image.setAttribute("aria-hidden", "true");
    image.style.width = `${rect.width}px`;
    image.style.height = `${rect.height}px`;
    // The column's tint, which the copy outside its column would lose.
    image.style.setProperty("--col-color", getComputedStyle(el).getPropertyValue("--col-color"));
    document.body.appendChild(image);
    this.image = image;
    state.draggingId = id;
    state.draggingEl = el;
    el.classList.add("ghost");
    document.body.classList.add("dragging-card");
    this.place();
    this.frame = requestAnimationFrame(() => this.tick());
  }

  move(x: number, y: number) {
    this.x = x;
    this.y = y;
    this.place();
    this.track();
  }

  private place() {
    this.image.style.transform = `translate(${this.x - this.offsetX}px, ${this.y - this.offsetY}px)`;
  }

  // The card goes where the pointer is, among the cards of the column under
  // it, once the pointer has stayed there SETTLE_MS (`now`: at once).
  private track(now = false) {
    const under = document.elementFromPoint(this.x, this.y);
    const zone =
      under?.closest<HTMLElement>("[data-dropzone]") ??
      under?.closest<HTMLElement>(".column[data-col]")?.querySelector<HTMLElement>("[data-dropzone]") ??
      null;
    this.overColumn = zone !== null;
    if (!zone) return this.unsettle();
    const idx = dropIndex(zone, this.x, this.y, this.id);
    const there = this.el.parentElement === zone && [...zone.querySelectorAll("[data-card]")].indexOf(this.el) === idx;
    if (there) return this.unsettle();
    if (now) {
      this.unsettle();
      moveGhost(zone, idx);
      return;
    }
    if (this.pending?.zone === zone && this.pending.idx === idx) return; // already waiting for this place
    this.unsettle();
    this.pending = { zone, idx };
    this.settle = setTimeout(() => {
      this.pending = null;
      this.track(true);
    }, SETTLE_MS);
  }

  private unsettle() {
    clearTimeout(this.settle);
    this.pending = null;
  }

  // Scrolls the board while the pointer stays near one of its edges.
  private tick() {
    const columns = document.querySelector<HTMLElement>(".columns");
    const board = document.querySelector<HTMLElement>("#board-content");
    let scrolled = false;
    const edge = (el: HTMLElement | null, axis: "x" | "y") => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      const [p, lo, hi] = axis === "x" ? [this.x, r.left, r.right] : [this.y, r.top, r.bottom];
      const d = p < lo + SCROLL_EDGE ? -1 : p > hi - SCROLL_EDGE ? 1 : 0;
      if (d === 0) return;
      const before = axis === "x" ? el.scrollLeft : el.scrollTop;
      if (axis === "x") el.scrollLeft += d * SCROLL_STEP;
      else el.scrollTop += d * SCROLL_STEP;
      if ((axis === "x" ? el.scrollLeft : el.scrollTop) !== before) scrolled = true;
    };
    edge(columns, "x");
    edge(board, "y");
    if (scrolled) this.track();
    this.frame = requestAnimationFrame(() => this.tick());
  }

  private finish() {
    this.unsettle();
    cancelAnimationFrame(this.frame);
    this.image.remove();
    document.body.classList.remove("dragging-card");
    endDrag();
  }

  // The load that waited for the drag (loadBoard), unless a move reloads anyway.
  private loadWaiting() {
    const id = state.loadAfterDrag;
    state.loadAfterDrag = null;
    if (id !== null) void loadBoard(id);
  }

  // Puts the card back where the drag started.
  private goHome() {
    const { zone, next } = this.home;
    zone.insertBefore(this.el, next && next.parentElement === zone ? next : null);
  }

  cancel() {
    this.finish();
    this.goHome();
    this.loadWaiting();
  }

  drop() {
    if (this.overColumn) this.track(true); // where the pointer is let go
    const card = state.current?.cards.find((c) => c.id === this.id);
    const zone = this.el.parentElement as HTMLElement | null;
    const columnId = zone?.dataset.dropzone;
    if (!card || !zone || columnId === undefined || !this.overColumn) return this.cancel();
    const shown = [...zone.querySelectorAll<HTMLElement>("[data-card]")];
    const idx = shown.indexOf(this.el);
    const position = columnPosition(zone, idx, card.id, columnId);
    this.finish();
    // Compare with where the card was before the drag, not with the ghost,
    // which already stands at the drop place.
    const original = state.current!.cards.filter((c) => c.column_id === columnId).findIndex((c) => c.id === card.id);
    // Same column with no visible neighbors (a filter hides the rest): nothing
    // to position against, so the card stays where it was.
    if (card.column_id === columnId && (position === undefined || position === original)) {
      if (position === undefined) this.goHome();
      this.loadWaiting();
      return;
    }
    state.loadAfterDrag = null; // the move reloads the board
    moveCard(card, columnId, position).catch((err: unknown) =>
      showToast(err instanceof Error && err.message ? err.message : "Could not move the card"),
    );
  }
}

// How many cards a row of the column holds: 1 for a list, more when the
// column is wide enough to lay its cards out in a grid.
export function gridTracks(zone: HTMLElement): number {
  const tracks = getComputedStyle(zone).gridTemplateColumns;
  return !tracks || tracks === "none" ? 1 : tracks.split(" ").filter(Boolean).length;
}

export function dropIndex(zone: HTMLElement, clientX: number, clientY: number, excludeId: number): number {
  const els = [...zone.querySelectorAll<HTMLElement>("[data-card]")].filter(
    (el) => Number(el.dataset.card) !== excludeId,
  );
  const rects = els.map((el) => el.getBoundingClientRect());
  if (els.length === 0) return 0;
  // The pointer over the placeholder keeps its place: moving it reflows the
  // column, which would otherwise send it back and forth.
  const ghost = state.draggingEl && zone.contains(state.draggingEl) ? state.draggingEl.getBoundingClientRect() : null;
  if (ghost && clientX >= ghost.left && clientX <= ghost.right && clientY >= ghost.top && clientY <= ghost.bottom) {
    return Math.max(0, ghostIndexInZone(zone));
  }
  if (gridTracks(zone) > 1) return gridDropIndex(rects, clientX, clientY);
  // A list: after every card whose middle is above the pointer.
  return rects.filter((r) => r.top + r.height / 2 < clientY).length;
}

// In a grid the cards read row by row: the card goes before the first card of
// the pointer's row whose middle is right of the pointer.
function gridDropIndex(rects: DOMRect[], x: number, y: number): number {
  // The row: the last one starting above the pointer (rows share their top).
  let rowTop = rects[0].top;
  for (const r of rects) if (r.top <= y) rowTop = Math.max(rowTop, r.top);
  let idx = 0;
  for (const [i, r] of rects.entries()) {
    if (r.top < rowTop - 1) idx = i + 1;
    else if (Math.abs(r.top - rowTop) <= 1 && x > r.left + r.width / 2) idx = i + 1;
  }
  return idx;
}

// The drop index counts only the cards shown in the zone, but a tag filter can
// hide some. The server expects an index among *all* other cards of the column,
// so translate via the visible neighbor the card was dropped next to.
export function columnPosition(
  zone: HTMLElement,
  idx: number,
  draggedId: number,
  columnId: string,
): number | undefined {
  if (!state.current) return idx;
  const others = state.current.cards
    .filter((c) => c.column_id === columnId && c.id !== draggedId)
    .map((c) => c.id);
  const shown = [...zone.querySelectorAll<HTMLElement>("[data-card]")]
    .map((el) => Number(el.dataset.card))
    .filter((id) => id !== draggedId);
  const after = shown[idx];
  if (after !== undefined) return Math.max(0, others.indexOf(after));
  const before = shown[idx - 1];
  if (before !== undefined) return others.indexOf(before) + 1;
  return undefined; // no visible neighbors: append to the column
}

export function moveGhost(zone: HTMLElement, idx: number) {
  if (!state.draggingEl) return;
  const els = [...zone.querySelectorAll<HTMLElement>("[data-card]")].filter(
    (el) => Number(el.dataset.card) !== state.draggingId,
  );
  const anchor = els[idx] ?? null;
  // Only when it changes place: re-inserting the card under the pointer on
  // every dragover makes the browser lose its drop target (the drag ends
  // without a drop, the card snaps back) and reflows the column many times a
  // second.
  if (anchor ? state.draggingEl.nextElementSibling === anchor : state.draggingEl.parentElement === zone && !state.draggingEl.nextElementSibling) return;
  zone.insertBefore(state.draggingEl, anchor);
}

function ghostIndexInZone(zone: HTMLElement): number {
  if (!state.draggingEl) return -1;
  const els = [...zone.querySelectorAll<HTMLElement>("[data-card]")];
  return els.indexOf(state.draggingEl);
}

// Columns are dragged by their header. The column element itself moves in the
// DOM as a placeholder; on drop its new index is sent as the column position.
// Cards stay with their column because they reference it by id.
export function wireColumnDrag() {
  if (!state.current) return;
  const container = document.querySelector<HTMLElement>(".columns");
  if (!container) return;
  const columnEls = () => [...container.querySelectorAll<HTMLElement>(":scope > .column")];

  for (const header of container.querySelectorAll<HTMLElement>("[data-col-drag]")) {
    header.addEventListener("dragstart", (e) => {
      if (state.draggingId !== null) return; // a card drag is in progress
      state.draggingColId = header.dataset.colDrag!;
      state.draggingColEl = header.closest<HTMLElement>(".column");
      e.dataTransfer!.effectAllowed = "move";
      e.dataTransfer!.setData("text/plain", state.draggingColId);
      state.draggingColEl?.classList.add("ghost");
    });
    header.addEventListener("dragend", () => {
      const cancelled = state.draggingColId !== null;
      endColumnDrag();
      if (cancelled && state.current) void loadBoard(state.current.board.id);
    });
  }

  container.addEventListener("dragover", (e) => {
    if (state.draggingColId === null || !state.draggingColEl) return;
    e.preventDefault();
    const others = columnEls().filter((el) => el !== state.draggingColEl);
    const anchor = others.find((el) => {
      const r = el.getBoundingClientRect();
      return e.clientX < r.left + r.width / 2;
    });
    if (anchor) {
      if (state.draggingColEl.nextElementSibling !== anchor) container.insertBefore(state.draggingColEl, anchor);
    } else {
      // Last column: before the add-column button, which always ends the row.
      const end = container.querySelector(":scope > .add-column");
      if (state.draggingColEl.nextElementSibling !== end) container.insertBefore(state.draggingColEl, end);
    }
  });

  container.addEventListener("drop", (e) => {
    if (state.draggingColId === null || !state.draggingColEl || !state.current) return;
    e.preventDefault();
    const colId = state.draggingColId;
    const position = columnEls().indexOf(state.draggingColEl);
    const from = state.current.columns.findIndex((c) => c.id === colId);
    endColumnDrag();
    if (position < 0 || position === from) return;
    void moveColumn(colId, position);
  });
}

function endColumnDrag() {
  state.draggingColEl?.classList.remove("ghost");
  state.draggingColEl = null;
  state.draggingColId = null;
}

export async function moveColumn(colId: string, position: number) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  try {
    await api(`/api/boards/${boardId}/columns/${encodeURIComponent(colId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ position }),
    });
  } finally {
    await loadBoard(boardId);
  }
}

export function endDrag() {
  state.draggingEl?.classList.remove("ghost");
  state.draggingEl = null;
  state.draggingId = null;
}
