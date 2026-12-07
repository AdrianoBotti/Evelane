// How the board is laid out: column widths (a weight per column, resized by
// the divider between two neighbouring columns, which trades width between
// those two only) and minified cards (title and tag dots only, per
// column, with a per-card override). Minifying is a view setting the server
// keeps out of undo and History, so it shows no Undo toast.
import { COLUMN_WIDTH_MAX, COLUMN_WIDTH_MIN, roundColumnWidth } from "../limits";
import { api } from "./api";
import { loadBoard } from "./board";
import { state } from "./state";
import { showToast } from "./toast";
import type { Card, Column } from "./types";

// One keyboard step: this share of the two columns' width moves across.
const KEY_STEP = 0.05;
// How long the keys must pause before a keyboard resize is saved.
const KEY_SAVE_DELAY_MS = 450;

export function clampWidth(w: number): number {
  return roundColumnWidth(Math.min(COLUMN_WIDTH_MAX, Math.max(COLUMN_WIDTH_MIN, w)));
}

// Whether the card shows minified: its own choice, else its column's.
export function isMinified(card: Card): boolean {
  if (card.display !== "auto") return card.display === "minified";
  return state.current?.columns.find((c) => c.id === card.column_id)?.minified ?? false;
}

async function patchColumn(col: Column, body: Partial<Pick<Column, "width" | "minified">>) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  try {
    await api(`/api/boards/${boardId}/columns/${encodeURIComponent(col.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    await loadBoard(boardId);
  }
}

// Saves the weights that changed, in one request (one undo, one History
// entry); sends nothing when none did.
async function saveWidths(weights: Map<string, number>) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const changed = state.current.columns
    .filter((col) => weights.has(col.id) && Math.abs(clampWidth(weights.get(col.id)!) - col.width) > 0.0005)
    .map((col) => [col.id, clampWidth(weights.get(col.id)!)] as const);
  if (changed.length === 0) return;
  try {
    await api(`/api/boards/${boardId}/columns`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ widths: Object.fromEntries(changed) }),
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    await loadBoard(boardId);
  }
}

// Whether every column of the board is as wide as the others.
export function widthsEven(): boolean {
  const widths = state.current?.columns.map((c) => Number(c.width) || 1) ?? [];
  return widths.every((w) => Math.abs(w - widths[0]) <= 0.0005);
}

// Makes every column equally wide, in one change (one undo, one History
// entry): a divider evens out only its two neighbours.
export function evenColumnWidths() {
  return saveWidths(new Map(state.current?.columns.map((c) => [c.id, 1]) ?? []));
}

export function toggleColumnMinified(col: Column) {
  return patchColumn(col, { minified: !col.minified });
}

// Flips how the card shows. When the result is what its column shows anyway,
// the card follows the column again rather than keeping an override.
export async function toggleCardMinified(card: Card) {
  const columnMinified = state.current?.columns.find((c) => c.id === card.column_id)?.minified ?? false;
  const next = !isMinified(card);
  const display = next === columnMinified ? "auto" : next ? "minified" : "full";
  try {
    await api(`/api/cards/${card.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ display }),
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    await loadBoard(card.board_id);
  }
}

// A column's share of the row: its weight over the board's total. Its width
// is exactly that share of the space the columns share (style.css, .column).
export function columnShare(col: Column): number {
  const total = state.current?.columns.reduce((sum, c) => sum + (Number(c.width) || 1), 0) || 1;
  return (Number(col.width) || 1) / total;
}

// The space the columns share, in px: the row minus its gaps and the other
// things in it (the add-column button), as the --columns-space of style.css.
function columnsSpace(row: HTMLElement): number {
  const style = getComputedStyle(row);
  const gap = parseFloat(style.columnGap) || 0;
  let space = row.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  space -= gap * (row.children.length - 1);
  for (const child of row.children) if (!child.matches(".column[data-col]")) space -= child.getBoundingClientRect().width;
  return space;
}

// How far the pointer must move before a press on a divider is a drag: a
// click (or the first click of a double-click) never resizes.
const RESIZE_THRESHOLD = 3;

// Weights with the divider after column `i` moved by `d` (in weight): the
// column on the far side of the drag direction grows; the columns on the near
// side give way nearest first, each down to `minW`, so a neighbour already at
// the minimum passes the drag on to the next column ("push-through"). It stops
// when no column on that side has room left. The total stays the same.
export function pushThrough(weights: number[], i: number, d: number, minW: number): number[] {
  const out = [...weights];
  const giving = d > 0 ? range(i + 1, out.length) : range(i, -1);
  const grower = d > 0 ? i : i + 1;
  let need = Math.abs(d);
  let taken = 0;
  for (const j of giving) {
    if (need <= 0) break;
    const take = Math.min(need, Math.max(0, out[j] - minW));
    out[j] -= take;
    need -= take;
    taken += take;
  }
  out[grower] += taken;
  return out;
}

function range(from: number, to: number): number[] {
  const step = from < to ? 1 : -1;
  const out: number[] = [];
  for (let j = from; j !== to; j += step) out.push(j);
  return out;
}

// The divider between two neighbouring columns (on the left one's right
// edge). Dragging it moves width between them; when the one it is dragged
// towards is at the minimum width, the next column along gives way, and so on
// (pushThrough). Columns on the other side never change. Double-click (or
// Home) makes its two columns equally wide; ←/→ move it from the keyboard.
export function wireColumnResize(handle: HTMLElement, left: Column, right: Column) {
  const a = handle.closest<HTMLElement>(".column")!;
  const cols = () => state.current?.columns ?? [];
  const index = () => cols().findIndex((c) => c.id === left.id);
  const stored = () => cols().map((c) => Number(c.width) || 1);
  const total = () => stored().reduce((x, y) => x + y, 0) || 1;
  // Weight per px, and the minimum width as a weight.
  const scale = () => {
    const perPx = total() / Math.max(1, columnsSpace(a.parentElement!));
    return { perPx, minW: (parseFloat(getComputedStyle(a).minWidth) || 0) * perPx };
  };
  const moved = (from: number[], dx: number): number[] => {
    const { perPx, minW } = scale();
    return pushThrough(from, index(), dx * perPx, minW).map(clampWidth);
  };
  const show = (weights: number[]) => {
    const t = weights.reduce((x, y) => x + y, 0) || 1;
    const row = a.parentElement!;
    cols().forEach((c, j) =>
      row.querySelector<HTMLElement>(`:scope > .column[data-col="${CSS.escape(c.id)}"]`)?.style.setProperty("--col-share", String(weights[j] / t)),
    );
    const i = index();
    handle.setAttribute("aria-valuenow", String(Math.round((100 * weights[i]) / (weights[i] + weights[i + 1]))));
  };
  const save = (weights: number[]) => void saveWidths(new Map(cols().map((c, j) => [c.id, weights[j]])));

  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const start = stored();
    let weights: number[] | null = null;
    const move = (ev: PointerEvent) => {
      if (!weights && Math.abs(ev.clientX - startX) < RESIZE_THRESHOLD) return;
      if (!weights) {
        state.resizingColId = left.id;
        a.classList.add("resizing");
      }
      weights = moved(start, ev.clientX - startX);
      show(weights);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      if (state.resizingColId === left.id) state.resizingColId = null;
      a.classList.remove("resizing");
      if (weights) save(weights);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });

  const even = () => {
    const weights = stored();
    const i = index();
    const half = clampWidth((weights[i] + weights[i + 1]) / 2);
    weights[i] = half;
    weights[i + 1] = half;
    show(weights);
    save(weights);
  };
  handle.addEventListener("dblclick", even);

  // Keys resize on screen at once and save once they pause (or on leaving the
  // divider): one request, so one entry in undo and History, per keyboard
  // gesture, as for a drag.
  let pending: ReturnType<typeof setTimeout> | null = null;
  let keyed: number[] | null = null;
  const flush = () => {
    if (pending) clearTimeout(pending);
    pending = null;
    if (state.resizingColId === left.id) state.resizingColId = null;
    if (keyed === null) return;
    const w = keyed;
    keyed = null;
    save(w);
  };
  handle.addEventListener("blur", flush);
  handle.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "Home") {
      e.preventDefault();
      keyed = null;
      flush();
      even();
      return;
    }
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const from = keyed ?? stored();
    const i = index();
    // A step is this share of the two columns' width, in px.
    const stepPx = ((from[i] + from[i + 1]) / total()) * columnsSpace(a.parentElement!) * KEY_STEP;
    keyed = moved(from, e.key === "ArrowRight" ? stepPx : -stepPx);
    state.resizingColId = left.id; // a live refresh waits until it is saved
    show(keyed);
    if (pending) clearTimeout(pending);
    pending = setTimeout(flush, KEY_SAVE_DELAY_MS);
  });
}
