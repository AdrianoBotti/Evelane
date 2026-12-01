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
}
interface Column {
  id: ColumnId;
  title: string;
}
interface BoardData {
  board: Board;
  columns: Column[];
  cards: Card[];
}

const COLUMNS: Column[] = [
  { id: "backlog", title: "Backlog" },
  { id: "todo", title: "To Do" },
  { id: "doing", title: "In Progress" },
  { id: "done", title: "Done" },
];

let boards: Board[] = [];
let current: BoardData | null = null;
// Modal state: null when closed, { card } for edit, { column } for new card.
let modalState: { card: Card } | { column: ColumnId } | null = null;
let draggingId: number | null = null;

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

const $ = <T extends HTMLElement>(sel: string): T => {
  const e = document.querySelector<T>(sel);
  if (!e) throw new Error(`Missing element: ${sel}`);
  return e;
};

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
    name.addEventListener("click", () => void loadBoard(b.id));
    const del = document.createElement("button");
    del.className = "board-delete";
    del.textContent = "×";
    del.title = "Delete board";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete board "${b.name}" and all its cards?`)) return;
      await api(`/api/boards/${b.id}`, { method: "DELETE" });
      await refreshBoards();
      if (current?.board.id === b.id) current = null;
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
  const { board, cards } = current;
  main.innerHTML = `
    <div class="board-header">
      <h2>${esc(board.name)}</h2>
    </div>
    <div class="columns">
      ${COLUMNS.map((col) => renderColumn(col, cards)).join("")}
    </div>
  `;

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

  for (const card of cards) {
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
  }
}

function renderColumn(col: Column, cards: Card[]): string {
  const inColumn = cards.filter((c) => c.column_id === col.id);
  return `
    <div class="column">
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
  const notes = card.notes ? `<p class="card-notes">${esc(card.notes)}</p>` : "";
  return `
    <div class="card" draggable="true" data-card="${card.id}">
      <div class="card-title">${esc(card.title)}</div>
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

async function moveCard(card: Card, columnId: ColumnId) {
  await api(`/api/cards/${card.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ column_id: columnId }),
  });
  await loadBoard(card.board_id);
}

function openModal(state: { card: Card } | { column: ColumnId }) {
  modalState = state;
  const title = $<HTMLInputElement>("#card-title");
  const notes = $<HTMLTextAreaElement>("#card-notes");
  const heading = $("#modal-heading");
  const del = $("#modal-delete");
  if ("card" in state) {
    heading.textContent = "Edit card";
    title.value = state.card.title;
    notes.value = state.card.notes;
    del.style.display = "";
  } else {
    heading.textContent = "New card";
    title.value = "";
    notes.value = "";
    del.style.display = "none";
  }
  $("#modal").classList.remove("hidden");
  title.focus();
}

function closeModal() {
  modalState = null;
  $("#modal").classList.add("hidden");
}

async function saveModal() {
  if (!modalState || !current) return;
  const title = $<HTMLInputElement>("#card-title").value.trim();
  const notes = $<HTMLTextAreaElement>("#card-notes").value;
  if (!title) return;
  if ("card" in modalState) {
    await api(`/api/cards/${modalState.card.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, notes }),
    });
    await loadBoard(current.board.id);
  } else {
    await api(`/api/boards/${current.board.id}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, notes, column_id: modalState.column }),
    });
    await loadBoard(current.board.id);
  }
  closeModal();
}

async function deleteFromModal() {
  if (!modalState || !("card" in modalState) || !current) return;
  if (!confirm("Delete this card?")) return;
  await api(`/api/cards/${modalState.card.id}`, { method: "DELETE" });
  await loadBoard(current.board.id);
  closeModal();
}

// ---------- Wire-up ----------

function wire() {
  $("#sidebar-toggle").addEventListener("click", () => {
    $("#sidebar").classList.toggle("collapsed");
  });

  const toggle = $("#new-board-toggle");
  const form = $("#new-board-form");
  toggle.addEventListener("click", () => {
    form.classList.toggle("hidden");
    if (!form.classList.contains("hidden")) {
      $<HTMLInputElement>("#new-board-name").focus();
    }
  });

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
    form.classList.add("hidden");
    await refreshBoards();
    renderSidebar();
    await loadBoard(board.id);
  });

  $("#modal-save").addEventListener("click", () => void saveModal());
  $("#modal-cancel").addEventListener("click", closeModal);
  $("#modal-delete").addEventListener("click", () => void deleteFromModal());
  $("#modal").addEventListener("click", (e) => {
    if (e.target === $("#modal")) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modalState) closeModal();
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
