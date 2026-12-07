import { slotColor, TAG_SLOTS } from "../../palette";
import { closeColorEditor } from "../color-editor";
import { api, send } from "../api";
import { archiveWithUndo } from "../archive";
import { deleteCard, findCard, focusedBoardControl, loadBoard, renderBoard } from "../board";
import { moveCard } from "../dnd";
import { $, hide, safeColor, show } from "../dom";
import { addLogEntry, loadLog, renderLog } from "./log";
import { openSplit } from "./split";
import { createTagFromDrawer, renderCardTags, renderPalette, renderTagChips } from "./tags";
import { closePopover } from "../popover";
import { state } from "../state";
import type { Card } from "../types";

const NOTES_SAVE_DELAY = 800;

async function archiveFromDrawer() {
  if (!state.drawer || state.drawer.mode !== "edit" || !state.current) return;
  await flushDrawer();
  if (!state.drawer) return;
  const cardId = state.drawer.cardId!;
  const boardId = state.current.board.id;
  const setArchived = (archived: boolean) =>
    api(`/api/cards/${cardId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived }),
    });
  if (state.drawer.archived) {
    await setArchived(false);
    await loadBoard(boardId); // the drawer stays open on the restored card
    return;
  }
  const number = state.drawer.cardNumber!;
  dropDrawer();
  await archiveWithUndo(cardId, number, boardId);
}

// After a board reload: close the drawer if its card is gone, otherwise pick up
// changes made elsewhere (column moves, tags) without touching typed text.
export function syncDrawer() {
  if (!state.drawer || state.drawer.mode !== "edit" || !state.current) return;
  const card = findCard(state.drawer.cardId!);
  if (!card) {
    dropDrawer();
    return;
  }
  state.drawer.archived = Boolean(card.archived_at);
  state.drawer.column = card.column_id;
  if (state.pendingSaves === 0) {
    state.drawer.tagIds = [...card.tag_ids];
    // Title or notes edited elsewhere: show them, unless the field is being
    // edited here (focused, or holding text that isn't saved yet).
    syncDrawerField("#card-title", card.title, "savedTitle");
    syncDrawerField("#card-notes", card.notes, "savedNotes");
  }
  void loadLog();
  renderDrawerChrome();
  renderCardTags();
  renderTagChips();
  renderPalette(); // the board's palette may have changed
}

function syncDrawerField(sel: string, value: string, key: "savedTitle" | "savedNotes") {
  if (!state.drawer || state.drawer[key] === value) return;
  const field = $<HTMLTextAreaElement>(sel);
  if (document.activeElement === field || field.value !== state.drawer[key]) return;
  field.value = value;
  state.drawer[key] = value;
  autoGrow(field);
  refreshDrawerStatus();
}

export async function pickDrawerColumn(columnId: string) {
  if (!state.drawer) return;
  if (state.drawer.mode === "create") {
    state.drawer.column = columnId;
    closePopover({ focusAnchor: true });
    renderDrawerChrome();
    return;
  }
  if (columnId === state.drawer.column) return closePopover({ focusAnchor: true });
  await moveDrawerCard(columnId);
}

export async function moveDrawerCard(columnId: string, position?: number) {
  const card = state.drawer?.cardId ? findCard(state.drawer.cardId) : undefined;
  closePopover({ focusAnchor: true });
  if (card) await moveCard(card, columnId, position);
}

export const KEY_MOVES_MAX = 3;

export async function openDrawer(target: { card: Card } | { column: string }, opts: { focus?: boolean } = {}) {
  await flushDrawer();
  state.drawerOpener = focusedBoardControl();
  const isEdit = "card" in target;
  closeColorEditor(); // a picker left open on the drawer's last card
  state.drawer = {
    mode: isEdit ? "edit" : "create",
    cardId: isEdit ? target.card.id : null,
    cardNumber: isEdit ? target.card.number : null,
    archived: isEdit ? Boolean(target.card.archived_at) : false,
    column: isEdit ? target.card.column_id : target.column,
    tagIds: isEdit ? [...target.card.tag_ids] : [],
    newTagColor: slotColor(state.current?.board.palette, TAG_SLOTS[0]),
    savedTitle: isEdit ? target.card.title : "",
    savedNotes: isEdit ? target.card.notes : "",
    saveFailed: false,
  };
  $<HTMLTextAreaElement>("#card-title").value = state.drawer.savedTitle;
  $<HTMLTextAreaElement>("#card-notes").value = state.drawer.savedNotes;
  $<HTMLInputElement>("#new-tag-name").value = "";
  $<HTMLInputElement>("#tag-search").value = "";
  hide($("#tag-picker"));
  refreshDrawerStatus();
  renderDrawerChrome();
  renderCardTags();
  renderTagChips();
  renderPalette();
  $<HTMLTextAreaElement>("#log-text").value = "";
  state.logEvents = [];
  state.editingEntry = null;
  renderLog();
  void loadLog();
  show($("#drawer"));
  autoGrow($<HTMLTextAreaElement>("#card-title"));
  autoGrow($<HTMLTextAreaElement>("#card-notes"));
  renderBoard(); // highlight the open card
  if (!isEdit || opts.focus) $<HTMLTextAreaElement>("#card-title").focus();
}

// Parts of the drawer that depend on the mode and the card's column.
function renderDrawerChrome() {
  if (!state.drawer || !state.current) return;
  const col = state.current.columns.find((c) => c.id === state.drawer!.column);
  const colEl = $("#drawer-column");
  const isEdit = state.drawer.mode === "edit";
  const archived = isEdit && state.drawer.archived;
  colEl.textContent = col ? (archived ? `${col.title} · Archived` : col.title) : "";
  colEl.style.setProperty("--col-color", safeColor(col?.color ?? ""));
  // An archived card can't move until it is restored.
  (colEl as HTMLButtonElement).disabled = archived;
  colEl.title = archived ? "Restore the card to move it" : isEdit ? "Move to another column" : "Column for the new card";
  $("#drawer-card-id").textContent = isEdit ? `#${state.drawer.cardNumber}` : "";
  $("#drawer-create-hint").style.display = isEdit ? "none" : "";
  $("#drawer-split").style.display = isEdit && !archived ? "" : "none";
  const archiveBtn = $("#drawer-archive");
  archiveBtn.style.display = isEdit ? "" : "none";
  archiveBtn.textContent = archived ? "Restore" : "Archive";
  archiveBtn.title = archived ? "Put the card back on the board" : "Take the card off the board; it can be restored";
  $("#drawer-delete").style.display = isEdit ? "" : "none";
  $("#drawer-create").style.display = isEdit ? "none" : "";
  $("#drawer-log").style.display = isEdit ? "" : "none";
  updateCreateButton();
}

function updateCreateButton() {
  const title = $<HTMLTextAreaElement>("#card-title").value.trim();
  $<HTMLButtonElement>("#drawer-create").disabled = state.drawer?.mode !== "create" || !title;
}

// Create the card from the drawer (Enter in the title or the Create button).
function submitCreate() {
  if (state.drawer?.mode !== "create" || state.creating) return;
  const text = $<HTMLTextAreaElement>("#card-title").value.replace(/\s*\n\s*/g, " ").trim();
  if (!text) return;
  state.creating = true;
  void createFromDrawer(text).finally(() => (state.creating = false));
}

// The status always describes the card's content as shown, so an empty or
// missing status never has to be interpreted.
function refreshDrawerStatus() {
  if (!state.drawer) return;
  const el = $("#drawer-status");
  let text: string;
  if (state.drawer.mode === "create") text = "Not created";
  else if (state.pendingSaves > 0) text = "Saving…";
  else if (state.drawer.saveFailed) text = "Save failed";
  else if (drawerDirty()) text = "Unsaved changes";
  else text = "Saved ✓";
  el.textContent = text;
  el.classList.toggle("error", state.drawer.saveFailed && state.pendingSaves === 0);
}

function drawerDirty(): boolean {
  if (!state.drawer || state.drawer.mode !== "edit") return false;
  const title = $<HTMLTextAreaElement>("#card-title").value.replace(/\s*\n\s*/g, " ").trim();
  const notes = $<HTMLTextAreaElement>("#card-notes").value;
  return (title !== "" && title !== state.drawer.savedTitle) || notes !== state.drawer.savedNotes;
}

export function autoGrow(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight + 2}px`;
}

// Saves a partial card update. The drawer's fields are never overwritten from
// the server afterwards, so typing during a save is safe.
export async function saveCard(patch: { title?: string; notes?: string; tag_ids?: number[] }) {
  if (!state.drawer || state.drawer.mode !== "edit" || !state.current) return;
  const cardId = state.drawer.cardId!;
  const boardId = state.current.board.id;
  state.pendingSaves++;
  refreshDrawerStatus();
  try {
    await api(`/api/cards/${cardId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (state.drawer?.cardId === cardId) {
      if (patch.title !== undefined) state.drawer.savedTitle = patch.title;
      if (patch.notes !== undefined) state.drawer.savedNotes = patch.notes;
      state.drawer.saveFailed = false;
    }
  } catch {
    if (state.drawer?.cardId === cardId) state.drawer.saveFailed = true;
  }
  state.pendingSaves--;
  if (state.drawer?.cardId === cardId) refreshDrawerStatus();
  if (state.current?.board.id === boardId) await loadBoard(boardId);
}

async function saveTitle() {
  if (!state.drawer || state.drawer.mode !== "edit") return;
  const input = $<HTMLTextAreaElement>("#card-title");
  const title = input.value.replace(/\s*\n\s*/g, " ").trim();
  if (!title) {
    input.value = state.drawer.savedTitle; // a card always has a title
    autoGrow(input);
    return;
  }
  if (title !== state.drawer.savedTitle) await saveCard({ title });
}

async function saveNotes() {
  if (state.notesTimer) {
    clearTimeout(state.notesTimer);
    state.notesTimer = null;
  }
  if (!state.drawer || state.drawer.mode !== "edit") return;
  const notes = $<HTMLTextAreaElement>("#card-notes").value;
  if (notes !== state.drawer.savedNotes) await saveCard({ notes });
}

// Save whatever is still unsaved (before switching card, closing, or leaving).
export async function flushDrawer() {
  if (!state.drawer || state.drawer.mode !== "edit") return;
  await saveTitle();
  await saveNotes();
}

async function createFromDrawer(title: string) {
  if (!state.drawer || !state.current) return;
  const opened = state.drawer;
  const card = await api<Card>(`/api/boards/${state.current.board.id}/cards`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title,
      notes: $<HTMLTextAreaElement>("#card-notes").value,
      column_id: opened.column,
      tag_ids: opened.tagIds,
    }),
  });
  if (state.drawer !== opened) return;
  state.drawer.mode = "edit";
  state.drawer.cardId = card.id;
  state.drawer.cardNumber = card.number;
  state.drawer.archived = false;
  state.drawer.column = card.column_id;
  state.drawer.savedTitle = card.title;
  state.drawer.savedNotes = card.notes;
  refreshDrawerStatus();
  renderDrawerChrome();
  await loadBoard(state.current.board.id);
}

export async function closeDrawer(opts: { refocus?: boolean } = {}) {
  if (!state.drawer) return;
  if (state.popover?.kind === "move") closePopover({ cancel: true });
  await flushDrawer();
  state.drawer = null;
  const hadFocus = $("#drawer").contains(document.activeElement);
  hide($("#drawer"));
  if (opts.refocus && hadFocus && state.drawerOpener) document.querySelector<HTMLElement>(state.drawerOpener)?.focus();
  // Only the open card's highlight changes. No full redraw: it would drop
  // inline editing started by the same click (renaming the board).
  for (const el of document.querySelectorAll(".card.open, .archive-row.open")) el.classList.remove("open");
}

// Close without saving: the card is gone (deleted, split, or another board).
export function dropDrawer() {
  if (state.popover?.kind === "move") closePopover({ cancel: true });
  if (state.notesTimer) clearTimeout(state.notesTimer);
  state.notesTimer = null;
  state.drawer = null;
  hide($("#drawer"));
}

async function deleteFromDrawer() {
  if (!state.drawer || state.drawer.mode !== "edit" || !state.current) return;
  const card = findCard(state.drawer.cardId!);
  if (!card) return;
  await deleteCard(card);
}

// ---------- Wire-up ----------

export function wireDrawer() {
  const title = $<HTMLTextAreaElement>("#card-title");
  const notes = $<HTMLTextAreaElement>("#card-notes");
  title.addEventListener("input", () => {
    autoGrow(title);
    refreshDrawerStatus();
    updateCreateButton();
  });
  title.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault(); // titles are one line
    if (state.drawer?.mode === "create") {
      submitCreate();
    } else {
      title.blur();
    }
  });
  // In create mode only Enter creates the card; leaving the field doesn't.
  title.addEventListener("blur", () => {
    if (state.drawer?.mode === "edit") void saveTitle();
  });
  notes.addEventListener("input", () => {
    autoGrow(notes);
    refreshDrawerStatus();
    if (state.notesTimer) clearTimeout(state.notesTimer);
    state.notesTimer = setTimeout(() => void saveNotes(), NOTES_SAVE_DELAY);
  });
  notes.addEventListener("blur", () => void saveNotes());

  $("#drawer-close").addEventListener("click", () => void closeDrawer());
  $("#drawer-create").addEventListener("click", () => submitCreate());
  $("#drawer-delete").addEventListener("click", () => void deleteFromDrawer());
  $("#drawer-archive").addEventListener("click", () => void archiveFromDrawer());
  $("#drawer-split").addEventListener("click", async () => {
    if (!state.drawer || state.drawer.mode !== "edit" || !state.current) return;
    await flushDrawer();
    const card = state.current?.cards.find((c) => c.id === state.drawer?.cardId);
    if (card) openSplit(card);
  });
  $("#tag-toggle").addEventListener("click", () => {
    const picker = $("#tag-picker");
    if (picker.classList.toggle("hidden")) return;
    $<HTMLInputElement>("#tag-search").focus();
  });
  $("#new-tag-create").addEventListener("click", () => void createTagFromDrawer());
  // Esc in the tag picker closes the picker only, not the drawer.
  $("#tag-picker").addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    hide($("#tag-picker"));
    $("#tag-toggle").focus();
  });
  // Enter in the search toggles the tag when only one matches.
  $<HTMLInputElement>("#tag-search").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    const chips = $("#tag-chips").querySelectorAll<HTMLButtonElement>("button");
    if (chips.length === 1) chips[0].click();
  });
  const logText = $<HTMLTextAreaElement>("#log-text");
  logText.addEventListener("input", () => autoGrow(logText));
  logText.addEventListener("keydown", (e) => {
    // Enter adds the entry; Shift+Enter starts a new line.
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    void addLogEntry();
  });
  $("#log-add").addEventListener("click", () => void addLogEntry());
  $<HTMLInputElement>("#log-details").addEventListener("change", (e) => {
    state.logDetails = (e.target as HTMLInputElement).checked;
    renderLog();
  });
  $<HTMLInputElement>("#new-tag-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") void createTagFromDrawer();
  });

  // Leaving the page with unsaved text: send it with a request that outlives it.
  window.addEventListener("pagehide", () => {
    if (!state.drawer || state.drawer.mode !== "edit") return;
    const patch: { title?: string; notes?: string } = {};
    const t = title.value.replace(/\s*\n\s*/g, " ").trim();
    if (t && t !== state.drawer.savedTitle) patch.title = t;
    if (notes.value !== state.drawer.savedNotes) patch.notes = notes.value;
    if (Object.keys(patch).length === 0) return;
    void send(`/api/cards/${state.drawer.cardId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
      keepalive: true,
    });
  });
}
