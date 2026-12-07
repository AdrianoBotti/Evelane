import { send } from "./api";
import { loadBoard } from "./board";
import { gridTracks, moveCard, moveColumn } from "./dnd";
import { KEY_MOVES_MAX, flushDrawer } from "./drawer/drawer";
import { state } from "./state";
import { showToast } from "./toast";
import type { Changeset } from "./types";

// Ctrl+Z and Ctrl+Shift+Z (or Ctrl+Y) undo and redo the user's own changes on
// the open board, one changeset at a time, on the server (so they work across
// reloads). Inside a text field the field's own undo wins.
export async function undoRedo(action: "undo" | "redo") {
  if (!state.current || state.undoing) return;
  state.undoing = true;
  const boardId = state.current.board.id;
  try {
    await flushDrawer();
    const r = await send(`/api/boards/${boardId}/${action}`, { method: "POST" });
    if (!r.ok) {
      showToast(await r.text());
      return;
    }
    showToast(((await r.json()) as { changeset: Changeset }).changeset.summary);
  } finally {
    state.undoing = false;
    if (state.current?.board.id === boardId) await loadBoard(boardId);
  }
}

export function undoKey(e: KeyboardEvent): "undo" | "redo" | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (key === "z") return e.shiftKey ? "redo" : "undo";
  if (key === "y" && !e.shiftKey) return "redo";
  return null;
}

function queueKeyMove(move: () => Promise<void> | undefined) {
  if (state.keyMovesPending >= KEY_MOVES_MAX) return;
  state.keyMovesPending++;
  state.keyMoves = state.keyMoves
    .then(move)
    // The board reloads either way (moveCard, moveColumn): it shows the truth.
    .catch((err: unknown) => showToast(`Could not move: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => state.keyMovesPending--);
}

// Alt+arrows on a focused card: left and right move it to the neighbouring
// column, at the place it has among the cards shown (with a filter on, the
// target column's hidden cards count too); up and down past the previous or
// next card shown.
// In a column whose cards are in a grid, left and right move the card along
// its row and only change column from the row's edge; up and down move it a
// whole row (to the end when the row below is shorter).
// At an edge the key does nothing.
export function keyMoveCard(cardId: number, key: string) {
  queueKeyMove(() => {
    const card = state.current?.cards.find((c) => c.id === cardId);
    if (!state.current || !card) return;
    const others = (columnId: string) => state.current!.cards.filter((c) => c.column_id === columnId && c.id !== card.id);
    const zone = document.querySelector<HTMLElement>(`[data-dropzone="${CSS.escape(card.column_id)}"]`);
    const shown = [...(zone?.querySelectorAll<HTMLElement>("[data-card]") ?? [])].map((el) => Number(el.dataset.card));
    const k = shown.indexOf(card.id);
    const tracks = zone ? gridTracks(zone) : 1;
    const along = key === "ArrowLeft" || key === "ArrowRight";
    const atRowEdge = key === "ArrowLeft" ? k % tracks === 0 : k % tracks === tracks - 1 || k === shown.length - 1;
    let step = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
    if (tracks > 1 && !along) {
      step *= tracks;
      // A shorter last row: Down from a card above its end goes to the end.
      if (step > 0 && k + step >= shown.length && Math.floor(k / tracks) < Math.floor((shown.length - 1) / tracks)) {
        step = shown.length - 1 - k;
      }
    }
    if (along && !(tracks > 1 && k >= 0 && !atRowEdge)) {
      const ci = state.current.columns.findIndex((c) => c.id === card.column_id);
      const target = state.current.columns[ci + (key === "ArrowLeft" ? -1 : 1)];
      if (!target) return;
      return moveCard(card, target.id, Math.min(Math.max(k, 0), others(target.id).length));
    }
    const pastId = shown[k + step];
    if (k < 0 || pastId === undefined) return;
    const pastIndex = others(card.column_id).findIndex((c) => c.id === pastId);
    return moveCard(card, card.column_id, step < 0 ? pastIndex : pastIndex + 1);
  });
}

// Alt+left and right on a column's header buttons move the column.
export function keyMoveColumn(colId: string, key: "ArrowLeft" | "ArrowRight") {
  queueKeyMove(() => {
    if (!state.current) return;
    const index = state.current.columns.findIndex((c) => c.id === colId) + (key === "ArrowLeft" ? -1 : 1);
    if (index < 0 || index >= state.current.columns.length) return;
    return moveColumn(colId, index);
  });
}
