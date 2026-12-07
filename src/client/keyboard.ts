import { send } from "./api";
import { loadBoard } from "./board";
import { moveCard, moveColumn } from "./dnd";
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
// At an edge the key does nothing.
export function keyMoveCard(cardId: number, key: string) {
  queueKeyMove(() => {
    const card = state.current?.cards.find((c) => c.id === cardId);
    if (!state.current || !card) return;
    const others = (columnId: string) => state.current!.cards.filter((c) => c.column_id === columnId && c.id !== card.id);
    const shown = [...document.querySelectorAll<HTMLElement>(`[data-dropzone="${CSS.escape(card.column_id)}"] [data-card]`)]
      .map((el) => Number(el.dataset.card));
    const k = shown.indexOf(card.id);
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const ci = state.current.columns.findIndex((c) => c.id === card.column_id);
      const target = state.current.columns[ci + (key === "ArrowLeft" ? -1 : 1)];
      if (!target) return;
      return moveCard(card, target.id, Math.min(Math.max(k, 0), others(target.id).length));
    }
    const pastId = shown[k + (key === "ArrowUp" ? -1 : 1)];
    if (k < 0 || pastId === undefined) return;
    const pastIndex = others(card.column_id).findIndex((c) => c.id === pastId);
    return moveCard(card, card.column_id, key === "ArrowUp" ? pastIndex : pastIndex + 1);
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
