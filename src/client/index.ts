type ColumnId = "backlog" | "todo" | "doing" | "done";

interface Board {
  id: number;
  name: string;
}
interface Card {
  id: number;
  board_id: number;
  column_id: ColumnId;
  position: number;
  title: string;
  notes: string;
  tag_ids: number[];
}
interface Column {
  id: ColumnId;
  title: string;
}
interface Tag {
  id: number;
  name: string;
  color: string;
  count: number;
}
interface BoardData {
  board: Board;
  columns: Column[];
  cards: Card[];
  tags: Tag[];
}

const COLUMNS: Column[] = [
  { id: "backlog", title: "Backlog" },
  { id: "todo", title: "To Do" },
  { id: "doing", title: "In Progress" },
  { id: "done", title: "Done" },
];

const TAG_PALETTE = [
  "#5b8def",
  "#5cc48a",
  "#e0a75c",
  "#b07ce0",
  "#e07cc8",
  "#e05c5c",
  "#4fc3c0",
  "#c0a35c",
];

let boards: Board[] = [];
let current: BoardData | null = null;
const filterWith = new Set<number>();
const filterWithout = new Set<number>();
let draggingId: number | null = null;

interface ModalState {
  mode: "edit" | "create";
  cardId: number | null;
  column: ColumnId | null;
  tagIds: number[];
  newTagColor: string;
}
let modalState: ModalState | null = null;
let splitCard: Card | null = null;
let dialogResolve: ((v: boolean) => void) | null = null;
let editTag: Tag | null = null;
let editTagColor = "";

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(await r.text());
  return r.json() as Promise<T>;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
function safeColor(c: string): string {
  return HEX_COLOR_RE.test(c) ? c : "#5b8def";
}

const $ = <T extends HTMLElement>(sel: string): T => {
  const e = document.querySelector<T>(sel);
  if (!e) throw new Error(`Missing element: ${sel}`);
  return e;
};

function show(el: HTMLElement) {
  el.classList.remove("hidden");
}
function hide(el: HTMLElement) {
  el.classList.add("hidden");
}

function makeRenameInput(
  initial: string,
  onSave: (name: string) => void,
  onCancel: () => void,
): HTMLInputElement {
  const input = document.createElement("input");
  input.className = "rename-input";
  input.value = initial;
  let finished = false;
  const finish = (name: string | null) => {
    if (finished) return;
    finished = true;
    if (name === null) return onCancel();
    const t = name.trim();
    if (!t || t === initial) return onCancel();
    onSave(t);
  };
  input.addEventListener("blur", () => finish(input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finish(input.value);
    } else if (e.key === "Escape") {
      finish(null);
    }
  });
  return input;
}

// ---------- Rendering ----------

function renderSidebar() {
  const list = $("#board-list");
  list.innerHTML = "";
  for (const b of boards) {
    const li = document.createElement("li");
    li.className = "board-item" + (current?.board.id === b.id ? " active" : "");
    const name = document.createElement("button");
    name.className = "board-name";
    name.textContent = b.name;
    name.title = b.name;
    name.addEventListener("click", async () => {
      resetFilters();
      await loadBoard(b.id);
    });
    const rename = document.createElement("button");
    rename.className = "board-rename";
    rename.textContent = "✎";
    rename.title = "Rename board";
    rename.addEventListener("click", (e) => {
      e.stopPropagation();
      const input = makeRenameInput(
        b.name,
        (newName) => void renameBoard(b.id, newName),
        () => renderSidebar(),
      );
      li.replaceChild(input, name);
      input.focus();
      input.select();
    });
    const del = document.createElement("button");
    del.className = "board-delete";
    del.textContent = "×";
    del.title = "Delete board";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!(await confirmDialog(`Delete board "${b.name}" and all its cards?`))) return;
      await api(`/api/boards/${b.id}`, { method: "DELETE" });
      await refreshBoards();
      if (current?.board.id === b.id) current = null;
      resetFilters();
      renderSidebar();
      renderBoard();
    });
    li.append(name, rename, del);
    list.appendChild(li);
  }
}

function renderBoard() {
  const main = $("#board-content");
  if (!current) {
    $("#board-title").textContent = "";
    main.innerHTML = `<div class="empty">Select a board or create one.</div>`;
    return;
  }
  const { board, cards, tags } = current;
  $("#board-title").textContent = board.name;
  const visible = cards.filter((c) => {
    if (filterWith.size > 0 && !c.tag_ids.some((t) => filterWith.has(t))) return false;
    for (const t of filterWithout) if (c.tag_ids.includes(t)) return false;
    return true;
  });
  main.innerHTML = `
    <div class="tag-strip">
      <button class="tag-reset" data-filter-reset title="Clear all filters">Reset</button>
      ${tags.map(tagChip).join("")}
    </div>
    <div class="columns">
      ${COLUMNS.map((col) => renderColumn(col, visible)).join("")}
    </div>
  `;

  for (const b of document.querySelectorAll<HTMLElement>("[data-filter]")) {
    b.addEventListener("click", () => {
      toggleFilter(Number(b.dataset.filter!));
      renderBoard();
    });
    b.addEventListener("keydown", (e) => {
      if (e.target !== b) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleFilter(Number(b.dataset.filter!));
        renderBoard();
      }
    });
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const tag = current?.tags.find((t) => t.id === Number(b.dataset.filter!));
      if (tag) openEditTag(tag);
    });
  }

  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-tag-delete]")) {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      void deleteTag(Number(b.dataset.tagDelete!));
    });
  }

  const resetBtn = document.querySelector<HTMLButtonElement>("[data-filter-reset]");
  resetBtn?.addEventListener("click", () => {
    resetFilters();
    renderBoard();
  });

  for (const col of COLUMNS) {
    const zone = document.querySelector<HTMLElement>(`[data-dropzone="${col.id}"]`)!;
    zone.addEventListener("dragover", (e) => e.preventDefault());
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      if (draggingId === null) return;
      const card = cards.find((c) => c.id === draggingId);
      draggingId = null;
      if (!card || card.column_id === col.id) return;
      void moveCard(card, col.id);
    });
    const addBtn = document.querySelector<HTMLButtonElement>(`[data-add="${col.id}"]`)!;
    addBtn.addEventListener("click", () => openModal({ column: col.id }));
  }

  for (const card of visible) {
    const elCard = document.querySelector<HTMLElement>(`[data-card="${card.id}"]`)!;
    elCard.addEventListener("dragstart", (e) => {
      draggingId = card.id;
      e.dataTransfer!.effectAllowed = "move";
      elCard.classList.add("dragging");
    });
    elCard.addEventListener("dragend", () => {
      draggingId = null;
      elCard.classList.remove("dragging");
    });
    elCard.addEventListener("click", () => openModal({ card }));
    const del = elCard.querySelector<HTMLButtonElement>("[data-delete]")!;
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      void deleteCard(card);
    });
  }
}

function resetFilters() {
  filterWith.clear();
  filterWithout.clear();
}

function toggleFilter(id: number) {
  if (filterWith.has(id)) {
    filterWith.delete(id);
    filterWithout.add(id);
  } else if (filterWithout.has(id)) {
    filterWithout.delete(id);
  } else {
    filterWith.add(id);
  }
}

function tagChip(tag: Tag): string {
  const cls = filterWith.has(tag.id) ? " with" : filterWithout.has(tag.id) ? " without" : "";
  return `<span class="tag-chip${cls}" data-filter="${tag.id}" style="--chip-color:${safeColor(tag.color)}" tabindex="0" role="button">
    <span class="dot"></span><span class="tag-name">${esc(tag.name)}</span> <span class="tag-count">${tag.count}</span>
    <button class="tag-delete" data-tag-delete="${tag.id}" title="Delete tag">×</button>
  </span>`;
}

function renderColumn(col: Column, cards: Card[]): string {
  const inColumn = cards.filter((c) => c.column_id === col.id);
  return `
    <div class="column" data-col="${col.id}">
      <div class="column-header">
        <h3>${esc(col.title)} <span class="count">${inColumn.length}</span></h3>
        <button class="add-card" data-add="${col.id}" title="Add card">+</button>
      </div>
      <div class="dropzone" data-dropzone="${col.id}">
        ${inColumn.map(renderCard).join("")}
      </div>
    </div>
  `;
}

function renderCard(card: Card): string {
  const chips = card.tag_ids
    .map((id) => current?.tags.find((t) => t.id === id))
    .filter((t): t is Tag => Boolean(t))
    .map((tag) => `<span class="card-tag" style="--chip-color:${safeColor(tag.color)}">${esc(tag.name)}</span>`)
    .join("");
  const notes = card.notes ? `<p class="card-notes">${esc(card.notes)}</p>` : "";
  return `
    <div class="card" draggable="true" data-card="${card.id}">
      <button class="card-delete" data-delete="${card.id}" title="Delete card">×</button>
      <div class="card-title">${esc(card.title)}</div>
      ${chips}
      ${notes}
    </div>
  `;
}

// ---------- Actions ----------

async function refreshBoards() {
  boards = await api<Board[]>("/api/boards");
}

async function loadBoard(id: number) {
  current = await api<BoardData>(`/api/boards/${id}`);
  renderSidebar();
  renderBoard();
}

async function renameBoard(id: number, name: string) {
  await api(`/api/boards/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  await refreshBoards();
  if (current?.board.id === id) current.board.name = name;
  renderSidebar();
  renderBoard();
}

function editBoardTitle(board: Board) {
  const titleEl = $("#board-title");
  const input = makeRenameInput(
    board.name,
    (name) => {
      void renameBoard(board.id, name).catch(() => {
        titleEl.textContent = board.name;
      });
    },
    () => {
      titleEl.textContent = board.name;
    },
  );
  titleEl.textContent = "";
  titleEl.appendChild(input);
  input.focus();
  input.select();
}

async function moveCard(card: Card, columnId: ColumnId) {
  await api(`/api/cards/${card.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ column_id: columnId }),
  });
  await loadBoard(card.board_id);
}

async function deleteCard(card: Card) {
  if (!(await confirmDialog("Delete this card?"))) return;
  await api(`/api/cards/${card.id}`, { method: "DELETE" });
  await loadBoard(card.board_id);
}

async function deleteTag(id: number) {
  const tag = current?.tags.find((t) => t.id === id);
  if (!tag || !current) return;
  if (!(await confirmDialog(`Delete tag "${tag.name}"? It will be removed from all cards.`))) return;
  await api(`/api/tags/${id}`, { method: "DELETE" });
  filterWith.delete(id);
  filterWithout.delete(id);
  await loadBoard(current.board.id);
}

function openEditTag(tag: Tag) {
  editTag = tag;
  editTagColor = tag.color;
  $<HTMLInputElement>("#edit-tag-name").value = tag.name;
  renderEditPalette();
  show($("#tag-modal"));
  $<HTMLInputElement>("#edit-tag-name").focus();
}

function renderEditPalette() {
  const box = $("#edit-tag-palette");
  box.innerHTML = "";
  for (const color of TAG_PALETTE) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "swatch" + (editTagColor === color ? " selected" : "");
    sw.style.background = color;
    sw.addEventListener("click", () => {
      editTagColor = color;
      renderEditPalette();
    });
    box.appendChild(sw);
  }
}

function closeEditTag() {
  editTag = null;
  hide($("#tag-modal"));
}

async function saveEditTag() {
  if (!editTag || !current) return;
  const name = $<HTMLInputElement>("#edit-tag-name").value.trim();
  if (!name) return;
  const r = await fetch(`/api/tags/${editTag.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, color: editTagColor }),
  });
  if (r.status === 409) {
    await alertDialog(`Tag "${name}" already exists on this board.`);
    return;
  }
  if (!r.ok) throw new Error(await r.text());
  await loadBoard(current.board.id);
  closeEditTag();
}

function openModal(state: { card: Card } | { column: ColumnId }) {
  const isEdit = "card" in state;
  modalState = {
    mode: isEdit ? "edit" : "create",
    cardId: isEdit ? state.card.id : null,
    column: isEdit ? null : state.column,
    tagIds: isEdit ? [...state.card.tag_ids] : [],
    newTagColor: TAG_PALETTE[0],
  };
  $("#modal-heading").textContent = isEdit ? "Edit card" : "New card";
  $("#modal-save").textContent = isEdit ? "Save" : "Create";
  $<HTMLInputElement>("#card-title").value = isEdit ? state.card.title : "";
  $<HTMLTextAreaElement>("#card-notes").value = isEdit ? state.card.notes : "";
  $("#modal-delete").style.display = isEdit ? "" : "none";
  $("#modal-split").style.display = isEdit ? "" : "none";
  $<HTMLInputElement>("#new-tag-name").value = "";
  $<HTMLInputElement>("#tag-search").value = "";
  renderTagChips();
  renderPalette();
  show($("#modal"));
  $<HTMLInputElement>("#card-title").focus();
}

function renderTagChips() {
  if (!modalState || !current) return;
  const query = $<HTMLInputElement>("#tag-search").value.trim().toLowerCase();
  const box = $("#tag-chips");
  box.innerHTML = "";
  const tags = query
    ? current.tags.filter((t) => t.name.toLowerCase().includes(query))
    : current.tags;
  for (const tag of tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    const selected = modalState.tagIds.includes(tag.id);
    chip.className = "tag-chip" + (selected ? " active" : "");
    chip.style.setProperty("--chip-color", tag.color);
    chip.innerHTML = `<span class="dot"></span>${esc(tag.name)}`;
    chip.title = "Click to toggle";
    chip.addEventListener("click", () => {
      const ids = modalState!.tagIds;
      const i = ids.indexOf(tag.id);
      if (i >= 0) {
        ids.splice(i, 1);
      } else {
        if (ids.length >= 4) {
          void alertDialog("A card can have at most 4 tags.");
          return;
        }
        ids.push(tag.id);
      }
      renderTagChips();
    });
    box.appendChild(chip);
  }
}

function renderPalette() {
  if (!modalState) return;
  const box = $("#color-palette");
  box.innerHTML = "";
  for (const color of TAG_PALETTE) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "swatch" + (modalState.newTagColor === color ? " selected" : "");
    sw.style.background = color;
    sw.addEventListener("click", () => {
      modalState!.newTagColor = color;
      renderPalette();
    });
    box.appendChild(sw);
  }
}

async function createTagFromModal() {
  if (!modalState || !current) return;
  const name = $<HTMLInputElement>("#new-tag-name").value.trim();
  if (!name) return;
  const r = await fetch(`/api/boards/${current.board.id}/tags`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, color: modalState.newTagColor }),
  });
  if (r.status === 409) {
    await alertDialog(`Tag "${name}" already exists on this board.`);
    return;
  }
  if (!r.ok) throw new Error(await r.text());
  const tag = (await r.json()) as Tag;
  if (modalState.tagIds.length >= 4) {
    await alertDialog("A card can have at most 4 tags.");
  } else {
    modalState.tagIds.push(tag.id);
  }
  await loadBoard(current.board.id);
  renderTagChips();
  $<HTMLInputElement>("#new-tag-name").value = "";
}

function closeModal() {
  modalState = null;
  hide($("#modal"));
}

async function saveModal() {
  if (!modalState || !current) return;
  const title = $<HTMLInputElement>("#card-title").value.trim();
  if (!title) return;
  const notes = $<HTMLTextAreaElement>("#card-notes").value;
  if (modalState.mode === "edit") {
    await api(`/api/cards/${modalState.cardId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, notes, tag_ids: modalState.tagIds }),
    });
  } else {
    await api(`/api/boards/${current.board.id}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title,
        notes,
        column_id: modalState.column,
        tag_ids: modalState.tagIds,
      }),
    });
  }
  await loadBoard(current.board.id);
  closeModal();
}

async function deleteFromModal() {
  if (!modalState || modalState.mode !== "edit" || !current) return;
  const state = modalState;
  const card = current.cards.find((c) => c.id === state.cardId);
  if (!card) return;
  await deleteCard(card);
  closeModal();
}

function openSplit(card: Card) {
  splitCard = card;
  const tagNames = card.tag_ids
    .map((id) => current?.tags.find((t) => t.id === id)?.name)
    .filter((n): n is string => Boolean(n));
  $("#split-tag-name").textContent = tagNames.length > 0 ? tagNames.join(", ") : card.title;
  const sel = $<HTMLSelectElement>("#split-column");
  sel.innerHTML = COLUMNS.map(
    (c) =>
      `<option value="${c.id}"${c.id === card.column_id ? " selected" : ""}>${esc(c.title)}</option>`,
  ).join("");
  $<HTMLInputElement>("#split-delete").checked = true;
  $<HTMLTextAreaElement>("#split-tasks").value = "";
  show($("#split-modal"));
  $<HTMLTextAreaElement>("#split-tasks").focus();
}

function closeSplit() {
  splitCard = null;
  hide($("#split-modal"));
}

async function confirmSplit() {
  if (!splitCard || !current) return;
  const tasks = $<HTMLTextAreaElement>("#split-tasks")
    .value.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (tasks.length === 0) return;
  await api(`/api/cards/${splitCard.id}/split`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tasks,
      column_id: $<HTMLSelectElement>("#split-column").value,
      delete_epic: $<HTMLInputElement>("#split-delete").checked,
    }),
  });
  await loadBoard(current.board.id);
  closeSplit();
  closeModal();
}

// ---------- Dialogs ----------

interface DialogButton {
  label: string;
  value: boolean;
  danger?: boolean;
  primary?: boolean;
}

function openDialog(message: string, buttons: DialogButton[]): Promise<boolean> {
  return new Promise((resolve) => {
    dialogResolve = resolve;
    const msg = $("#dialog-message");
    const actions = $("#dialog-actions");
    msg.textContent = message;
    actions.innerHTML = "";
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    actions.appendChild(spacer);
    for (const b of buttons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = b.label;
      if (b.danger) btn.classList.add("danger");
      if (b.primary) btn.classList.add("primary");
      btn.addEventListener("click", () => closeDialog(b.value));
      actions.appendChild(btn);
    }
    show($("#dialog"));
  });
}

function closeDialog(value: boolean) {
  hide($("#dialog"));
  if (dialogResolve) {
    const r = dialogResolve;
    dialogResolve = null;
    r(value);
  }
}

function confirmDialog(message: string, confirmLabel = "Delete"): Promise<boolean> {
  return openDialog(message, [
    { label: "Cancel", value: false },
    { label: confirmLabel, value: true, danger: true },
  ]);
}

function alertDialog(message: string): Promise<void> {
  return openDialog(message, [{ label: "OK", value: true, primary: true }]).then(() => {});
}

// ---------- Wire-up ----------

function wire() {
  $("#sidebar-toggle").addEventListener("click", () => {
    $("#sidebar").classList.toggle("collapsed");
  });

  $("#board-title").addEventListener("click", () => {
    if (current) editBoardTitle(current.board);
  });

  const form = $("#new-board-form");

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>("#new-board-name");
    const name = input.value.trim();
    if (!name) return;
    const board = await api<Board>("/api/boards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    input.value = "";
    await refreshBoards();
    renderSidebar();
    await loadBoard(board.id);
  });

  $("#modal-save").addEventListener("click", () => void saveModal());
  $("#modal-cancel").addEventListener("click", closeModal);
  $("#modal-close").addEventListener("click", closeModal);
  $("#modal-delete").addEventListener("click", () => void deleteFromModal());
  $("#modal-split").addEventListener("click", () => {
    const state = modalState;
    if (!state || state.mode !== "edit" || !current) return;
    const card = current.cards.find((c) => c.id === state.cardId);
    if (card) openSplit(card);
  });

  $("#tag-search").addEventListener("input", () => renderTagChips());
  $("#new-tag-create").addEventListener("click", () => void createTagFromModal());

  $("#split-cancel").addEventListener("click", closeSplit);
  $("#split-confirm").addEventListener("click", () => void confirmSplit());

  $("#tag-modal-save").addEventListener("click", () => void saveEditTag());
  $("#tag-modal-cancel").addEventListener("click", closeEditTag);

  $("#split-modal").addEventListener("click", (e) => {
    if (e.target === $("#split-modal")) closeSplit();
  });
  $("#tag-modal").addEventListener("click", (e) => {
    if (e.target === $("#tag-modal")) closeEditTag();
  });
  $("#dialog").addEventListener("click", (e) => {
    if (e.target === $("#dialog")) closeDialog(false);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("#dialog").classList.contains("hidden")) closeDialog(false);
    else if (splitCard) closeSplit();
    else if (modalState) closeModal();
    else if (editTag) closeEditTag();
  });
}

async function init() {
  wire();
  await refreshBoards();
  renderSidebar();
  if (boards.length > 0) {
    await loadBoard(boards[0].id);
  } else {
    renderBoard();
  }
}

void init();
