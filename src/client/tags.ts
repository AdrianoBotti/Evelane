import { send, undoChange, write } from "./api";
import { loadBoard } from "./board";
import { closePopover } from "./popover";
import { state } from "./state";
import { showToast } from "./toast";

// ---------- Tags in place ----------

function patchTag(id: number, body: { name?: string; color?: string }): Promise<Response> {
  return send(`/api/tags/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// True once the tag is renamed.
export async function renameTag(id: number, name: string): Promise<boolean> {
  if (!state.current) return false;
  const boardId = state.current.board.id;
  const r = await patchTag(id, { name });
  if (r.status === 409) showToast(`Tag "${name}" already exists on this board.`);
  else if (!r.ok) showToast(`Could not rename the tag: ${await r.text()}`);
  if (state.current?.board.id === boardId) await loadBoard(boardId);
  return r.ok;
}

export async function setTagColor(id: number, color: string) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const r = await patchTag(id, { color });
  if (!r.ok) showToast(`Could not change the color: ${await r.text()}`);
  await loadBoard(boardId);
}

// No confirm: the toast offers Undo, which puts the tag back on its cards.
export async function deleteTag(id: number) {
  const tag = state.current?.tags.find((t) => t.id === id);
  if (!tag || !state.current) return;
  const boardId = state.current.board.id;
  // A name typed for a tag about to go is dropped; focus goes back to ⋯ (or the column, once ⋯ is gone).
  closePopover({ cancel: true, focusAnchor: true });
  const changeset = await write(`/api/tags/${id}`, { method: "DELETE" });
  state.filterWith.delete(id);
  state.filterWithout.delete(id);
  await loadBoard(boardId);
  showToast(`Tag "${tag.name}" deleted`, undoChange(changeset, boardId));
}
