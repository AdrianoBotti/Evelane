import { api } from "./api";
import { loadBoard } from "./board";
import { state } from "./state";
import type { Card } from "./types";

export async function moveCard(card: Card, columnId: string, position?: number) {
  try {
    await api(`/api/cards/${card.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        position === undefined ? { column_id: columnId } : { column_id: columnId, position },
      ),
    });
  } finally {
    // Reload even on failure so the board matches the server, not the drag.
    await loadBoard(card.board_id);
  }
}

// Fraction of a card's height the pointer must enter — from the top edge when
// dragging down, or the bottom edge when dragging up — before the projected
// card swaps past it. Lower = the flip triggers with less drag movement.
const FLIP_THRESHOLD = 0.3;

export function dropIndex(zone: HTMLElement, clientY: number, excludeId: number): number {
  const els = [...zone.querySelectorAll<HTMLElement>("[data-card]")].filter(
    (el) => Number(el.dataset.card) !== excludeId,
  );
  const rects = els.map((el) => el.getBoundingClientRect());
  const n = els.length;
  if (n === 0) return 0;
  let cur = ghostIndexInZone(zone);
  if (cur < 0) cur = 0;
  // Swap down past the cards below once the pointer enters their top band.
  while (cur < n && clientY > rects[cur].top + rects[cur].height * FLIP_THRESHOLD) cur++;
  // Swap up past the cards above once the pointer enters their bottom band.
  while (cur > 0) {
    const r = rects[cur - 1];
    if (clientY > r.bottom - r.height * FLIP_THRESHOLD && clientY < r.bottom) cur--;
    else break;
  }
  return cur;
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
  if (anchor) zone.insertBefore(state.draggingEl, anchor);
  else zone.appendChild(state.draggingEl);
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
