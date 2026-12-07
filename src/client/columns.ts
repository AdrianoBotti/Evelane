import { send, undoChange, write } from "./api";
import { loadBoard, renderBoard } from "./board";
import { makeRenameInput } from "./dom";
import { state } from "./state";
import { showToast } from "./toast";
import type { Column } from "./types";

// ---------- Columns in place ----------

function patchColumn(colId: string, body: { title?: string; color?: string }): Promise<Response> {
  return send(`/api/boards/${state.current!.board.id}/columns/${encodeURIComponent(colId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Click on a column's title: it becomes an input. Enter or leaving saves,
// Escape cancels.
export function renameColumnInPlace(col: Column, titleEl: HTMLElement) {
  const header = titleEl.closest<HTMLElement>(".column-header");
  if (header) header.draggable = false; // lets the mouse select text in the input
  const restore = () => {
    if (state.current) renderBoard();
  };
  const input = makeRenameInput(
    col.title,
    (title) => void renameColumn(col, title).finally(restore),
    restore,
  );
  input.setAttribute("aria-label", "Column name");
  titleEl.replaceWith(input);
  input.focus();
  input.select();
}

async function renameColumn(col: Column, title: string) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const r = await patchColumn(col.id, { title });
  if (r.status === 409) showToast(`Column "${title}" already exists on this board.`);
  else if (!r.ok) showToast(`Could not rename the column: ${await r.text()}`);
  else await loadBoard(boardId);
}

export async function setColumnColor(colId: string, color: string) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const r = await patchColumn(colId, { color });
  if (!r.ok) showToast(`Could not change the color: ${await r.text()}`);
  await loadBoard(boardId);
}

// The + at the end of the columns row: a new column appears there with its
// name input. Enter or leaving creates it, Escape or an empty name drops it.
// Its color comes from the server's palette and can be changed afterwards.
export function startNewColumn(initial = "") {
  const container = document.querySelector<HTMLElement>(".columns");
  if (!container || !state.current) return;
  const existing = container.querySelector<HTMLInputElement>(".new-column .rename-input");
  if (existing) return existing.focus();
  const col = document.createElement("div");
  col.className = "column new-column";
  const header = document.createElement("div");
  header.className = "column-header";
  const input = makeRenameInput(
    "",
    (title) => void createColumn(title, col),
    () => col.remove(),
  );
  input.placeholder = "Column name";
  input.setAttribute("aria-label", "New column name");
  input.value = initial;
  header.appendChild(input);
  col.appendChild(header);
  container.insertBefore(col, container.querySelector(":scope > .add-column"));
  col.scrollIntoView({ inline: "nearest", block: "nearest" });
  input.focus();
  input.select();
}

async function createColumn(title: string, placeholder: HTMLElement) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const r = await send(`/api/boards/${boardId}/columns`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
  if (!r.ok) {
    showToast(r.status === 409 ? `Column "${title}" already exists on this board.` : `Could not create the column: ${await r.text()}`);
    placeholder.remove();
    if (state.current?.board.id === boardId) startNewColumn(title); // keep what was typed
    return;
  }
  await loadBoard(boardId);
}

export async function deleteColumn(col: Column) {
  if (!state.current) return;
  if (state.current.cards.some((c) => c.column_id === col.id)) {
    showToast(`Column "${col.title}" has cards: move or archive them first.`);
    return;
  }
  // No confirm: the toast offers Undo.
  const boardId = state.current.board.id;
  let changeset: number | null;
  try {
    changeset = await write(`/api/boards/${boardId}/columns/${encodeURIComponent(col.id)}`, { method: "DELETE" });
  } catch (e) {
    showToast(`Could not delete the column: ${e instanceof Error ? e.message : e}`);
    await loadBoard(boardId);
    return;
  }
  await loadBoard(boardId);
  showToast(`Column "${col.title}" deleted`, undoChange(changeset, boardId));
}
