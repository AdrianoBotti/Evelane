import { api, revertChange, write } from "../api";
import { $, actorHtml, esc, sessionTitle } from "../dom";
import { autoGrow } from "./drawer";
import { state } from "../state";
import { showToast } from "../toast";
import type { CardEvent } from "../types";

// ---------- Card log ----------

export async function loadLog() {
  if (!state.drawer || state.drawer.mode !== "edit") return;
  const cardId = state.drawer.cardId!;
  const req = ++state.logRequest;
  try {
    const events = await api<CardEvent[]>(`/api/cards/${cardId}/events?all=1`);
    if (req !== state.logRequest || state.drawer?.cardId !== cardId) return; // a newer load or another card
    state.logEvents = events;
    renderLog(); // keeps an open editor's draft
  } catch {
    // the card may have just been deleted; the board reload closes the drawer
  }
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function renderLog() {
  const list = $("#log-list");
  $<HTMLInputElement>("#log-details").checked = state.logDetails;
  // Redrawing must not lose an entry being edited: keep its draft, focus and caret.
  const open = list.querySelector<HTMLTextAreaElement>(".log-edit-text");
  // Only for the entry still being edited: opening another entry's editor
  // must not carry this text over to it.
  const draft =
    open && state.editingEntry !== null && open.dataset.entryId === String(state.editingEntry)
      ? {
          value: open.value,
          focused: document.activeElement === open,
          start: open.selectionStart,
          end: open.selectionEnd,
        }
      : null;
  list.innerHTML = "";
  // The entry being edited was deleted elsewhere: drop the editor.
  if (state.editingEntry !== null && !state.logEvents.some((e) => e.id === state.editingEntry)) state.editingEntry = null;
  const shown = state.logDetails ? state.logEvents : state.logEvents.filter((e) => e.kind === "note");
  if (shown.length === 0) {
    const empty = document.createElement("p");
    empty.className = "hint log-empty";
    empty.textContent = state.logDetails ? "No activity yet." : "No entries yet.";
    list.appendChild(empty);
    return;
  }
  for (const ev of shown) {
    const item = document.createElement("div");
    const manual = ev.kind === "note";
    item.className = "log-entry" + (manual ? " note" : " auto");
    item.dataset.kind = ev.kind;
    item.innerHTML = `
      <div class="log-meta">
        <span class="log-author"${sessionTitle(ev.session)}>${actorHtml(ev.author_kind, ev.author, ev.on_behalf_of)}</span>
        <time datetime="${esc(ev.created_at)}">${esc(formatTime(ev.created_at))}</time>
      </div>
      <div class="log-text"></div>
      ${
        ev.edited_at
          ? `<div class="log-edited">Edited${ev.edited_by_kind ? ` by ${actorHtml(ev.edited_by_kind, ev.edited_by, ev.edited_on_behalf_of)}` : ""} · <time datetime="${esc(ev.edited_at)}">${esc(formatTime(ev.edited_at))}</time></div>`
          : ""
      }`;
    item.querySelector(".log-text")!.textContent = ev.text;
    if (manual && state.editingEntry === ev.id) {
      item.classList.add("editing");
      item.querySelector(".log-text")!.replaceWith(logEditor(ev));
    } else if (manual) {
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "log-edit";
      edit.title = "Edit entry";
      edit.textContent = "✎";
      edit.addEventListener("click", () => {
        state.editingEntry = ev.id;
        renderLog();
        const box = $<HTMLTextAreaElement>("#log-list .log-edit-text");
        autoGrow(box);
        box.focus();
        box.setSelectionRange(box.value.length, box.value.length);
      });
      item.querySelector(".log-meta")!.appendChild(edit);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "log-delete";
      del.title = "Delete entry";
      del.textContent = "×";
      del.addEventListener("click", () => void deleteLogEntry(ev));
      item.querySelector(".log-meta")!.appendChild(del);
    }
    list.appendChild(item);
  }
  restoreDraft(draft);
}

function restoreDraft(draft: { value: string; focused: boolean; start: number; end: number } | null) {
  const box = document.querySelector<HTMLTextAreaElement>("#log-list .log-edit-text");
  if (!draft || !box) return;
  box.value = draft.value;
  autoGrow(box);
  if (draft.focused) {
    box.focus();
    box.setSelectionRange(draft.start, draft.end);
  }
}

// Inline editor for a manual entry: Enter saves, Shift+Enter is a new line,
// Escape cancels.
function logEditor(ev: CardEvent): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "log-editor";
  const box = document.createElement("textarea");
  box.className = "log-edit-text";
  box.dataset.entryId = String(ev.id);
  box.rows = 1;
  box.value = ev.text;
  box.addEventListener("input", () => autoGrow(box));
  const actions = document.createElement("div");
  actions.className = "log-edit-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "log-edit-cancel";
  cancel.textContent = "Cancel";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "primary log-edit-save";
  save.textContent = "Save";
  const stop = () => {
    state.editingEntry = null;
    renderLog();
  };
  cancel.addEventListener("click", stop);
  save.addEventListener("click", () => void saveLogEdit(ev, box.value));
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation(); // cancel the edit, don't close the drawer
      stop();
    } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void saveLogEdit(ev, box.value);
    }
  });
  actions.append(cancel, save);
  wrap.append(box, actions);
  return wrap;
}

async function saveLogEdit(ev: CardEvent, value: string) {
  const text = value.trim();
  if (!text) return; // an entry can't be emptied; delete it instead
  let saved: CardEvent;
  try {
    saved = await api<CardEvent>(`/api/cards/${ev.card_id}/events/${ev.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (e) {
    showToast(`Could not save the entry: ${e instanceof Error ? e.message : e}`);
    return;
  }
  if (state.editingEntry === ev.id) state.editingEntry = null;
  if (state.drawer?.cardId !== ev.card_id) return;
  // Show the saved entry right away, then pick up anything else that changed.
  state.logEvents = state.logEvents.map((e) => (e.id === saved.id ? saved : e));
  renderLog();
  await loadLog();
}

export async function addLogEntry() {
  if (!state.drawer || state.drawer.mode !== "edit") return;
  const input = $<HTMLTextAreaElement>("#log-text");
  const text = input.value.trim();
  if (!text) return;
  const cardId = state.drawer.cardId!;
  try {
    await api(`/api/cards/${cardId}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (e) {
    showToast(`Could not add the entry: ${e instanceof Error ? e.message : e}`);
    return;
  }
  if (state.drawer?.cardId !== cardId) return;
  input.value = "";
  autoGrow(input);
  await loadLog();
}

// No confirm: the toast offers Undo.
async function deleteLogEntry(ev: CardEvent) {
  let changeset: number | null = null;
  try {
    changeset = await write(`/api/cards/${ev.card_id}/events/${ev.id}`, { method: "DELETE" });
  } catch (e) {
    showToast(`Could not delete the entry: ${e instanceof Error ? e.message : e}`);
  }
  await loadLog(); // show the log as it is now, either way
  if (changeset === null) return;
  const id = changeset;
  showToast("Log entry deleted", async () => {
    await revertChange(id);
    if (state.drawer?.cardId === ev.card_id) await loadLog();
  });
}
