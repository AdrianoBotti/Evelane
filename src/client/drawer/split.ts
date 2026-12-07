import { api } from "../api";
import { loadBoard } from "../board";
import { $, esc } from "../dom";
import { state } from "../state";
import type { Card } from "../types";

export function openSplit(card: Card) {
  state.splitCard = card;
  const tagNames = card.tag_ids
    .map((id) => state.current?.tags.find((t) => t.id === id)?.name)
    .filter((n): n is string => Boolean(n));
  $("#split-tag-name").textContent = tagNames.length > 0 ? tagNames.join(", ") : card.title;
  const sel = $<HTMLSelectElement>("#split-column");
  sel.innerHTML = (state.current?.columns ?? []).map(
    (c) =>
      `<option value="${esc(c.id)}"${c.id === card.column_id ? " selected" : ""}>${esc(c.title)}</option>`,
  ).join("");
  $<HTMLInputElement>("#split-delete").checked = false;
  $<HTMLTextAreaElement>("#split-tasks").value = "";
  $<HTMLDialogElement>("#split-modal").showModal();
  $<HTMLTextAreaElement>("#split-tasks").focus();
}

// Also runs on the window's close event (wireModal in main.ts), so it is safe twice.
export function closeSplit() {
  state.splitCard = null;
  const dialog = $<HTMLDialogElement>("#split-modal");
  if (dialog.open) dialog.close();
}

export async function confirmSplit() {
  if (!state.splitCard || !state.current) return;
  const tasks = $<HTMLTextAreaElement>("#split-tasks")
    .value.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (tasks.length === 0) return;
  await api(`/api/cards/${state.splitCard.id}/split`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tasks,
      column_id: $<HTMLSelectElement>("#split-column").value,
      delete_epic: $<HTMLInputElement>("#split-delete").checked,
    }),
  });
  await loadBoard(state.current.board.id); // closes the drawer if the epic was deleted
  closeSplit();
}
