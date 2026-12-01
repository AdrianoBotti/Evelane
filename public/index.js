// src/client/index.ts
var COLUMNS = [
  { id: "backlog", title: "Backlog" },
  { id: "todo", title: "To Do" },
  { id: "doing", title: "In Progress" },
  { id: "done", title: "Done" }
];
var TAG_PALETTE = [
  "#5b8def",
  "#5cc48a",
  "#e0a75c",
  "#b07ce0",
  "#e07cc8",
  "#e05c5c",
  "#4fc3c0",
  "#c0a35c"
];
var boards = [];
var current = null;
var currentFilter = null;
var draggingId = null;
var modalState = null;
var splitCard = null;
async function api(url, init) {
  const r = await fetch(url, init);
  if (!r.ok)
    throw new Error(await r.text());
  return r.json();
}
function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
var $ = (sel) => {
  const e = document.querySelector(sel);
  if (!e)
    throw new Error(`Missing element: ${sel}`);
  return e;
};
function show(el) {
  el.classList.remove("hidden");
}
function hide(el) {
  el.classList.add("hidden");
}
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
      currentFilter = null;
      await loadBoard(b.id);
    });
    const del = document.createElement("button");
    del.className = "board-delete";
    del.textContent = "×";
    del.title = "Delete board";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete board "${b.name}" and all its cards?`))
        return;
      await api(`/api/boards/${b.id}`, { method: "DELETE" });
      await refreshBoards();
      if (current?.board.id === b.id)
        current = null;
      currentFilter = null;
      renderSidebar();
      renderBoard();
    });
    li.append(name, del);
    list.appendChild(li);
  }
}
function renderBoard() {
  const main = $("#board-content");
  if (!current) {
    main.innerHTML = `<div class="empty">Select a board or create one.</div>`;
    return;
  }
  const { board, cards, tags } = current;
  const visible = currentFilter === null ? cards : cards.filter((c) => c.tag_id === currentFilter);
  main.innerHTML = `
    <div class="board-header">
      <h2>${esc(board.name)}</h2>
    </div>
    <div class="tag-strip">
      <button class="tag-chip ${currentFilter === null ? "active" : ""}" data-filter="all">
        All <span class="tag-count">${cards.length}</span>
      </button>
      ${tags.map(tagChip).join("")}
    </div>
    <div class="columns">
      ${COLUMNS.map((col) => renderColumn(col, visible)).join("")}
    </div>
  `;
  for (const b of document.querySelectorAll("[data-filter]")) {
    b.addEventListener("click", () => {
      const raw = b.dataset.filter;
      currentFilter = raw === "all" ? null : Number(raw);
      renderBoard();
    });
  }
  for (const col of COLUMNS) {
    const zone = document.querySelector(`[data-dropzone="${col.id}"]`);
    zone.addEventListener("dragover", (e) => e.preventDefault());
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      if (draggingId === null)
        return;
      const card = cards.find((c) => c.id === draggingId);
      draggingId = null;
      if (!card || card.column_id === col.id)
        return;
      moveCard(card, col.id);
    });
    const addBtn = document.querySelector(`[data-add="${col.id}"]`);
    addBtn.addEventListener("click", () => openModal({ column: col.id }));
  }
  for (const card of visible) {
    const elCard = document.querySelector(`[data-card="${card.id}"]`);
    elCard.addEventListener("dragstart", (e) => {
      draggingId = card.id;
      e.dataTransfer.effectAllowed = "move";
      elCard.classList.add("dragging");
    });
    elCard.addEventListener("dragend", () => {
      draggingId = null;
      elCard.classList.remove("dragging");
    });
    elCard.addEventListener("click", () => openModal({ card }));
  }
}
function tagChip(tag) {
  const active = currentFilter === tag.id ? " active" : "";
  return `<button class="tag-chip${active}" data-filter="${tag.id}" style="--chip-color:${tag.color}">
    <span class="dot"></span>${esc(tag.name)} <span class="tag-count">${tag.count}</span>
  </button>`;
}
function renderColumn(col, cards) {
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
function renderCard(card) {
  const tag = current?.tags.find((t) => t.id === card.tag_id);
  const chip = tag ? `<span class="card-tag" style="--chip-color:${tag.color}">${esc(tag.name)}</span>` : "";
  const notes = card.notes ? `<p class="card-notes">${esc(card.notes)}</p>` : "";
  return `
    <div class="card" draggable="true" data-card="${card.id}">
      <div class="card-title">${esc(card.title)}</div>
      ${chip}
      ${notes}
    </div>
  `;
}
async function refreshBoards() {
  boards = await api("/api/boards");
}
async function loadBoard(id) {
  current = await api(`/api/boards/${id}`);
  renderSidebar();
  renderBoard();
}
async function moveCard(card, columnId) {
  await api(`/api/cards/${card.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ column_id: columnId })
  });
  await loadBoard(card.board_id);
}
function openModal(state) {
  const isEdit = "card" in state;
  modalState = {
    mode: isEdit ? "edit" : "create",
    cardId: isEdit ? state.card.id : null,
    column: isEdit ? null : state.column,
    tagId: isEdit ? state.card.tag_id : null,
    newTagColor: TAG_PALETTE[0]
  };
  $("#modal-heading").textContent = isEdit ? "Edit card" : "New card";
  $("#card-title").value = isEdit ? state.card.title : "";
  $("#card-notes").value = isEdit ? state.card.notes : "";
  $("#modal-delete").style.display = isEdit ? "" : "none";
  $("#modal-split").style.display = isEdit ? "" : "none";
  $("#new-tag-name").value = "";
  hide($("#new-tag"));
  renderTagChips();
  show($("#modal"));
  $("#card-title").focus();
}
function renderTagChips() {
  if (!modalState || !current)
    return;
  const box = $("#tag-chips");
  box.innerHTML = "";
  for (const tag of current.tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "tag-chip" + (modalState.tagId === tag.id ? " active" : "");
    chip.style.setProperty("--chip-color", tag.color);
    chip.innerHTML = `<span class="dot"></span>${esc(tag.name)}`;
    chip.title = "Click again to untag";
    chip.addEventListener("click", () => {
      modalState.tagId = modalState.tagId === tag.id ? null : tag.id;
      renderTagChips();
    });
    box.appendChild(chip);
  }
}
function renderPalette() {
  if (!modalState)
    return;
  const box = $("#color-palette");
  box.innerHTML = "";
  for (const color of TAG_PALETTE) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "swatch" + (modalState.newTagColor === color ? " selected" : "");
    sw.style.background = color;
    sw.addEventListener("click", () => {
      modalState.newTagColor = color;
      renderPalette();
    });
    box.appendChild(sw);
  }
}
async function createTagFromModal() {
  if (!modalState || !current)
    return;
  const name = $("#new-tag-name").value.trim();
  if (!name)
    return;
  const r = await fetch(`/api/boards/${current.board.id}/tags`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, color: modalState.newTagColor })
  });
  if (r.status === 409) {
    alert(`Tag "${name}" already exists on this board.`);
    return;
  }
  if (!r.ok)
    throw new Error(await r.text());
  const tag = await r.json();
  modalState.tagId = tag.id;
  await loadBoard(current.board.id);
  renderTagChips();
  $("#new-tag-name").value = "";
  hide($("#new-tag"));
}
function closeModal() {
  modalState = null;
  hide($("#modal"));
}
async function saveModal() {
  if (!modalState || !current)
    return;
  const title = $("#card-title").value.trim();
  if (!title)
    return;
  const notes = $("#card-notes").value;
  if (modalState.mode === "edit") {
    await api(`/api/cards/${modalState.cardId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, notes, tag_id: modalState.tagId })
    });
  } else {
    await api(`/api/boards/${current.board.id}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title,
        notes,
        column_id: modalState.column,
        tag_id: modalState.tagId
      })
    });
  }
  await loadBoard(current.board.id);
  closeModal();
}
async function deleteFromModal() {
  if (!modalState || modalState.mode !== "edit" || !current)
    return;
  if (!confirm("Delete this card?"))
    return;
  await api(`/api/cards/${modalState.cardId}`, { method: "DELETE" });
  await loadBoard(current.board.id);
  closeModal();
}
function openSplit(card) {
  splitCard = card;
  const tag = current?.tags.find((t) => t.id === card.tag_id);
  $("#split-tag-name").textContent = tag?.name ?? card.title;
  const sel = $("#split-column");
  sel.innerHTML = COLUMNS.map((c) => `<option value="${c.id}"${c.id === card.column_id ? " selected" : ""}>${esc(c.title)}</option>`).join("");
  $("#split-delete").checked = true;
  $("#split-tasks").value = "";
  show($("#split-modal"));
  $("#split-tasks").focus();
}
function closeSplit() {
  splitCard = null;
  hide($("#split-modal"));
}
async function confirmSplit() {
  if (!splitCard || !current)
    return;
  const tasks = $("#split-tasks").value.split(`
`).map((s) => s.trim()).filter(Boolean);
  if (tasks.length === 0)
    return;
  await api(`/api/cards/${splitCard.id}/split`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tasks,
      column_id: $("#split-column").value,
      delete_epic: $("#split-delete").checked
    })
  });
  await loadBoard(current.board.id);
  closeSplit();
  closeModal();
}
function wire() {
  $("#sidebar-toggle").addEventListener("click", () => {
    $("#sidebar").classList.toggle("collapsed");
  });
  const form = $("#new-board-form");
  $("#new-board-toggle").addEventListener("click", () => {
    form.classList.toggle("hidden");
    if (!form.classList.contains("hidden")) {
      $("#new-board-name").focus();
    }
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("#new-board-name");
    const name = input.value.trim();
    if (!name)
      return;
    const board = await api("/api/boards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name })
    });
    input.value = "";
    form.classList.add("hidden");
    await refreshBoards();
    renderSidebar();
    await loadBoard(board.id);
  });
  $("#modal-save").addEventListener("click", () => void saveModal());
  $("#modal-cancel").addEventListener("click", closeModal);
  $("#modal-delete").addEventListener("click", () => void deleteFromModal());
  $("#modal-split").addEventListener("click", () => {
    const state = modalState;
    if (!state || state.mode !== "edit" || !current)
      return;
    const card = current.cards.find((c) => c.id === state.cardId);
    if (card)
      openSplit(card);
  });
  $("#tag-toggle").addEventListener("click", () => {
    const box = $("#new-tag");
    box.classList.toggle("hidden");
    if (!box.classList.contains("hidden")) {
      renderPalette();
      $("#new-tag-name").focus();
    }
  });
  $("#new-tag-create").addEventListener("click", () => void createTagFromModal());
  $("#split-cancel").addEventListener("click", closeSplit);
  $("#split-confirm").addEventListener("click", () => void confirmSplit());
  $("#modal").addEventListener("click", (e) => {
    if (e.target === $("#modal"))
      closeModal();
  });
  $("#split-modal").addEventListener("click", (e) => {
    if (e.target === $("#split-modal"))
      closeSplit();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape")
      return;
    if (splitCard)
      closeSplit();
    else if (modalState)
      closeModal();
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
init();
