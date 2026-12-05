import { COLUMN_PALETTE, TAG_PALETTE } from "../palette";

interface Board {
  id: number;
  name: string;
}
interface Card {
  id: number;
  board_id: number;
  number: number; // per board, what people see as #n
  column_id: string;
  position: number;
  title: string;
  notes: string;
  tag_ids: number[];
  archived_at?: string | null; // set only on cards from the archive list
}
interface Column {
  id: string;
  title: string;
  color: string;
}
interface Tag {
  id: number;
  name: string;
  color: string;
  count: number;
}
interface CardEvent {
  id: number;
  card_id: number;
  kind: string;
  text: string;
  author: "You" | "Agent";
  on_behalf_of: "You" | null; // an agent acting on the user's instruction
  created_at: string;
  edited_at: string | null;
  edited_by: "You" | "Agent" | null; // null for edits made before it was recorded
  edited_on_behalf_of: "You" | null;
}

// "Agent, for You" when an agent acted on the user's instruction.
function actorLabel(author: string, onBehalfOf: string | null): string {
  return onBehalfOf ? `${author}, for ${onBehalfOf}` : author;
}
interface BoardData {
  board: Board;
  columns: Column[];
  cards: Card[];
  tags: Tag[];
  filters: { with: number[]; without: number[] };
  archived_count: number;
}


let boards: Board[] = [];
let current: BoardData | null = null;
const filterWith = new Set<number>();
const filterWithout = new Set<number>();
// The search box: narrows the cards (board and archive) and the tag chips.
// A view setting kept in the page only, cleared when another board opens.
let search = "";
// The board shows either its columns or its archive (a list of archived cards).
let view: "board" | "archive" = "board";
let archivedCards: Card[] = [];
// Archive table sort: a header click sorts by it, a second click reverses.
type ArchiveSortKey = "number" | "title" | "column" | "archived";
let archiveSort: { key: ArchiveSortKey; dir: 1 | -1 } = { key: "archived", dir: -1 };
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastUndo: (() => Promise<void>) | null = null;
const TOAST_MS = 4000;
let draggingId: number | null = null;
let draggingEl: HTMLElement | null = null;
let draggingColId: string | null = null;
let draggingColEl: HTMLElement | null = null;


// The card drawer. In "create" mode the card doesn't exist yet: it is created
// when a title is entered. In "edit" mode every change is saved as it happens.
interface DrawerState {
  mode: "edit" | "create";
  cardId: number | null;
  cardNumber: number | null; // per-board number shown as #n
  archived: boolean;
  column: string;
  tagIds: number[];
  newTagColor: string;
  // Last values known to be saved, to skip no-op saves.
  savedTitle: string;
  savedNotes: string;
  saveFailed: boolean;
}
let drawer: DrawerState | null = null;
// The open card's log; automatic events are shown only with "details" on.
let logEvents: CardEvent[] = [];
let logDetails = false;
let logRequest = 0;
let editingEntry: number | null = null; // id of the manual entry being edited
let notesTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSaves = 0;
const NOTES_SAVE_DELAY = 800;
let creating = false;
let splitCard: Card | null = null;
let dialogResolve: ((v: boolean) => void) | null = null;
let editTag: Tag | null = null;
let editTagColor = "";
let editColumn: Column | null = null;
let editColumnColor = "";
let creatingColumn = false;

// Every request says it comes from the web UI, so the card log credits "You".
function send(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("X-Evelane-Client", "web");
  return fetch(url, { ...init, headers });
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await send(url, init);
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
  return HEX_COLOR_RE.test(c) ? c : TAG_PALETTE[0];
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
    name.addEventListener("click", () => {
      closeOverlaySidebar();
      void loadBoard(b.id);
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
      if (current?.board.id === b.id) {
        current = null;
        resetFilters();
      }
      renderSidebar();
      renderBoard();
    });
    li.append(name, rename, del);
    list.appendChild(li);
  }
}

function renderBoard() {
  const main = $("#board-content");
  const archiveToggle = $("#archive-toggle");
  const searchBox = $("#board-search-box");
  if (!current) {
    $("#board-title").textContent = "";
    hide(archiveToggle);
    hide(searchBox);
    main.innerHTML = `<div class="empty">Select a board or create one.</div>`;
    return;
  }
  const { board, cards, tags } = current;
  $("#board-title").textContent = board.name;
  show(archiveToggle);
  show(searchBox);
  archiveToggle.textContent = view === "archive" ? "← Back to board" : `Archive (${current.archived_count})`;
  if (view === "archive") {
    renderArchive();
    return;
  }
  const terms = searchTerms();
  const visible = cards.filter((c) => {
    if (filterWith.size > 0 && !c.tag_ids.some((t) => filterWith.has(t))) return false;
    for (const t of filterWithout) if (c.tag_ids.includes(t)) return false;
    return matchesSearch(c, terms);
  });
  // A tag being filtered on stays visible even when the search hides it.
  const shownTags = tags.filter(
    (t) => filterWith.has(t.id) || filterWithout.has(t.id) || terms.every((term) => t.name.toLowerCase().includes(term)),
  );
  // Redraws also come from changes made elsewhere: keep the horizontal scroll.
  const scrollLeft = main.querySelector(".columns")?.scrollLeft ?? 0;
  const filtering = filterWith.size > 0 || filterWithout.size > 0 || terms.length > 0;
  const strip =
    shownTags.length > 0 || filtering
      ? `<div class="tag-strip">
      <span class="tag-strip-label">Filter</span>
      ${shownTags.map(tagChip).join("")}
      ${filtering ? `<button class="tag-reset" data-filter-reset title="Clear all filters">Reset</button>` : ""}
    </div>`
      : "";
  main.innerHTML = `
    ${strip}
    <div class="columns">
      ${current.columns.map((col) => renderColumn(col, visible)).join("")}
      <button class="add-column" data-add-column title="Add column" aria-label="Add column">+</button>
    </div>
  `;
  main.querySelector(".columns")!.scrollLeft = scrollLeft;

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

  const resetBtn = document.querySelector<HTMLButtonElement>("[data-filter-reset]");
  resetBtn?.addEventListener("click", () => {
    resetFilters();
    saveFilters();
    setSearch("");
    renderBoard();
  });

  for (const col of current.columns) {
    const zone = document.querySelector<HTMLElement>(`[data-dropzone="${col.id}"]`)!;
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (draggingId === null) return;
      const idx = dropIndex(zone, e.clientY, draggingId);
      moveGhost(zone, idx);
    });
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      if (draggingId === null) return;
      const card = cards.find((c) => c.id === draggingId);
      const idx = dropIndex(zone, e.clientY, draggingId);
      const position = card ? columnPosition(zone, idx, card.id, col.id) : undefined;
      endDrag();
      if (!card) return;
      // Compare with where the card was before the drag, not with the ghost:
      // dragover has already moved the ghost to the drop index.
      const original = cards.filter((c) => c.column_id === col.id).findIndex((c) => c.id === card.id);
      // Same column with no visible neighbors (filter hides the rest): nothing
      // to position against, so leave the card where it is.
      if (card.column_id === col.id && (position === undefined || position === original)) return;
      void moveCard(card, col.id, position);
    });
    const addBtn = document.querySelector<HTMLButtonElement>(`[data-add="${col.id}"]`)!;
    addBtn.addEventListener("click", () => void openDrawer({ column: col.id }));
    const titleEl = document.querySelector<HTMLElement>(`[data-col-title="${col.id}"]`)!;
    titleEl.addEventListener("click", () => openEditColumn(col));
    const delBtn = document.querySelector<HTMLButtonElement>(`[data-col-delete="${col.id}"]`);
    delBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      void deleteColumn(col);
    });
  }
  const addColumnBtn = document.querySelector<HTMLButtonElement>("[data-add-column]");
  addColumnBtn?.addEventListener("click", () => openCreateColumn());
  wireColumnDrag();

  for (const card of visible) {
    const elCard = document.querySelector<HTMLElement>(`[data-card="${card.id}"]`)!;
    elCard.addEventListener("dragstart", (e) => {
      draggingId = card.id;
      draggingEl = elCard;
      e.dataTransfer!.effectAllowed = "move";
      elCard.classList.add("ghost");
    });
    elCard.addEventListener("dragend", () => {
      const cancelled = draggingId !== null;
      endDrag();
      if (cancelled && current) void loadBoard(current.board.id);
    });
    elCard.addEventListener("click", () => void openDrawer({ card }));
    elCard.querySelector<HTMLButtonElement>("[data-archive]")!.addEventListener("click", (e) => {
      e.stopPropagation();
      void archiveFromCard(card);
    });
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

// Every term must match: the card's title, notes or tag names (case ignored),
// or its number: "12" matches card #12 as well as text, "#12" only the number.
function searchTerms(): string[] {
  return search.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function matchesSearch(card: Card, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const tagNames = card.tag_ids.map((id) => current?.tags.find((t) => t.id === id)?.name ?? "");
  const text = [card.title, card.notes, ...tagNames].join("\n").toLowerCase();
  return terms.every((term) => {
    const num = /^(#?)(\d+)$/.exec(term);
    if (num && card.number === Number(num[2])) return true;
    if (num?.[1]) return false;
    return text.includes(term);
  });
}

function setSearch(value: string) {
  search = value;
  const input = $<HTMLInputElement>("#board-search");
  if (input.value !== value) input.value = value;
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
  saveFilters();
}

// The tag filter is saved per board on the server. Saves are chained so rapid
// toggles reach the server in order; on failure the board is reloaded from it.
let filterSave: Promise<unknown> = Promise.resolve();
function saveFilters() {
  if (!current) return;
  const boardId = current.board.id;
  const body = JSON.stringify({ with: [...filterWith], without: [...filterWithout] });
  filterSave = filterSave
    .then(() =>
      api(`/api/boards/${boardId}/filters`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body,
      }),
    )
    .catch(() => {
      if (current?.board.id === boardId) void loadBoard(boardId);
    });
}

function applyFilters(board: BoardData) {
  resetFilters();
  for (const id of board.filters.with) filterWith.add(id);
  for (const id of board.filters.without) filterWithout.add(id);
}

function tagChip(tag: Tag): string {
  const cls = filterWith.has(tag.id) ? " with" : filterWithout.has(tag.id) ? " without" : "";
  return `<span class="tag-chip${cls}" data-filter="${tag.id}" style="--chip-color:${safeColor(tag.color)}" tabindex="0" role="button">
<span class="tag-name">${esc(tag.name)}</span> <span class="tag-count">${tag.count}</span>
  </span>`;
}

function renderColumn(col: Column, cards: Card[]): string {
  const inColumn = cards.filter((c) => c.column_id === col.id);
  return `
    <div class="column" data-col="${col.id}" style="--col-color:${safeColor(col.color)}">
      <div class="column-header" draggable="true" data-col-drag="${col.id}" title="Drag to move column">
        <h3 data-col-title="${col.id}" title="Rename column">${esc(col.title)} <span class="count">${inColumn.length}</span></h3>
        <div class="column-actions">
          <button class="add-card" data-add="${col.id}" title="Add card">+</button>
          <button class="column-delete" data-col-delete="${col.id}" title="Delete column">×</button>
        </div>
      </div>
      <div class="dropzone" data-dropzone="${col.id}">
        ${inColumn.map(renderCard).join("")}
      </div>
    </div>
  `;
}

// A box with a lid: the archive action on cards.
const ARCHIVE_ICON = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="1.75" y="2.75" width="12.5" height="3.5" rx="0.75"/><path d="M3 6.25v6.25c0 .41.34.75.75.75h8.5c.41 0 .75-.34.75-.75V6.25M6.25 9h3.5"/></svg>`;

function cardChips(card: Card): string {
  return card.tag_ids
    .map((id) => current?.tags.find((t) => t.id === id))
    .filter((t): t is Tag => Boolean(t))
    .map((tag) => `<span class="card-tag" style="--chip-color:${safeColor(tag.color)}">${esc(tag.name)}</span>`)
    .join("");
}

function renderCard(card: Card): string {
  const chips = cardChips(card);
  const notes = card.notes ? `<p class="card-notes">${esc(card.notes)}</p>` : "";
  return `
    <div class="card${drawer?.cardId === card.id ? " open" : ""}" draggable="true" data-card="${card.id}">
      <button class="card-archive" data-archive="${card.id}" title="Archive card" aria-label="Archive card">${ARCHIVE_ICON}</button>
      <button class="card-delete" data-delete="${card.id}" title="Delete card">×</button>
      <div class="card-title">${esc(card.title)}</div>
      ${chips}
      ${notes}
      <div class="card-id">#${card.number}</div>
    </div>
  `;
}

function plural(n: number): string {
  return `${n} card${n === 1 ? "" : "s"}`;
}

// The archive replaces the columns: a table of archived cards, sortable by header.
const ARCHIVE_HEADERS: { key: ArchiveSortKey | null; label: string; cls: string }[] = [
  { key: "number", label: "#", cls: "col-number" },
  { key: "title", label: "Title", cls: "col-title" },
  { key: null, label: "Tags", cls: "col-tags" },
  { key: "column", label: "Column", cls: "col-column" },
  { key: "archived", label: "Archived", cls: "col-date" },
  { key: null, label: "", cls: "col-actions" },
];

function sortedArchive(): Card[] {
  const colIndex = new Map(current!.columns.map((c, i) => [c.id, i]));
  const { key, dir } = archiveSort;
  const value = (c: Card): number | string =>
    key === "number"
      ? c.number
      : key === "title"
        ? c.title.toLowerCase()
        : key === "column"
          ? (colIndex.get(c.column_id) ?? 0)
          : (c.archived_at ?? "");
  return [...archivedCards].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    const cmp = va < vb ? -1 : va > vb ? 1 : 0;
    // archived_at has one-second precision: same-second ties follow the id in
    // the sort direction. Other ties: most recently archived first.
    if (key === "archived") return (cmp || a.id - b.id) * dir;
    return cmp * dir || (b.archived_at ?? "").localeCompare(a.archived_at ?? "") || b.id - a.id;
  });
}

function renderArchive() {
  if (!current) return;
  const main = $("#board-content");
  const head = ARCHIVE_HEADERS.map((h) => {
    if (!h.key) return `<th class="${h.cls}" scope="col">${h.label}</th>`;
    const active = archiveSort.key === h.key;
    const sort = active ? (archiveSort.dir === 1 ? "ascending" : "descending") : "none";
    const arrow = active ? (archiveSort.dir === 1 ? "▲" : "▼") : "";
    return `<th class="${h.cls}" scope="col" aria-sort="${sort}"><button type="button" class="sort-header${active ? " active" : ""}" data-sort="${h.key}">${h.label}<span class="sort-arrow">${arrow}</span></button></th>`;
  }).join("");
  const terms = searchTerms();
  const shown = sortedArchive().filter((c) => matchesSearch(c, terms));
  const count = terms.length > 0 ? `${shown.length} of ${archivedCards.length}` : `${archivedCards.length}`;
  main.innerHTML = `
    <div class="archive-view">
      <div class="archive-header">
        <h3>Archived cards <span class="count">${count}</span></h3>
      </div>
      ${
        archivedCards.length === 0
          ? `<div class="empty">No archived cards.</div>`
          : shown.length === 0
            ? `<div class="empty">No archived cards match the search.</div>`
            : `<table class="archive-table"><thead><tr>${head}</tr></thead><tbody>${shown.map(renderArchivedRow).join("")}</tbody></table>`
      }
    </div>
  `;
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-sort]")) {
    b.addEventListener("click", () => {
      const key = b.dataset.sort as ArchiveSortKey;
      // Dates start newest first; text and numbers start ascending.
      archiveSort =
        archiveSort.key === key
          ? { key, dir: archiveSort.dir === 1 ? -1 : 1 }
          : { key, dir: key === "archived" ? -1 : 1 };
      renderBoard();
    });
  }
  for (const card of shown) {
    const row = main.querySelector<HTMLElement>(`[data-archived-card="${card.id}"]`)!;
    row.addEventListener("click", () => void openDrawer({ card }));
    row.addEventListener("keydown", (e) => {
      if (e.target === row && e.key === "Enter") void openDrawer({ card });
    });
    row.querySelector<HTMLButtonElement>("[data-restore]")!.addEventListener("click", (e) => {
      e.stopPropagation();
      void restoreArchived(card);
    });
  }
}

function renderArchivedRow(card: Card): string {
  const col = current?.columns.find((c) => c.id === card.column_id);
  return `
    <tr class="archive-row${drawer?.cardId === card.id ? " open" : ""}" data-archived-card="${card.id}" tabindex="0" style="--col-color:${safeColor(col?.color ?? "")}">
      <td class="col-number">#${card.number}</td>
      <td class="col-title" title="${esc(card.title)}">${esc(card.title)}</td>
      <td class="col-tags"><div class="archive-tags">${cardChips(card)}</div></td>
      <td class="col-column"><span class="dot"></span>${esc(col?.title ?? "")}</td>
      <td class="col-date">${card.archived_at ? formatTime(card.archived_at) : ""}</td>
      <td class="col-actions"><button type="button" data-restore="${card.id}">Restore</button></td>
    </tr>
  `;
}

async function toggleArchiveView() {
  if (!current) return;
  if (view === "archive") {
    // The open card may be archived, and archived cards aren't on the board.
    if (drawer?.archived) await closeDrawer();
    view = "board";
  } else {
    view = "archive";
  }
  await loadBoard(current.board.id);
}

async function restoreArchived(card: Card) {
  await api(`/api/cards/${card.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archived: false }),
  });
  await loadBoard(card.board_id);
}

async function archiveFromDrawer() {
  if (!drawer || drawer.mode !== "edit" || !current) return;
  await flushDrawer();
  if (!drawer) return;
  const cardId = drawer.cardId!;
  const boardId = current.board.id;
  const setArchived = (archived: boolean) =>
    api(`/api/cards/${cardId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived }),
    });
  if (drawer.archived) {
    await setArchived(false);
    await loadBoard(boardId); // the drawer stays open on the restored card
    return;
  }
  const number = drawer.cardNumber!;
  dropDrawer();
  await archiveWithUndo(cardId, number, boardId);
}

// The card's own archive button: asks first, since it is one click from the board.
async function archiveFromCard(card: Card) {
  if (!(await confirmDialog(`Archive card #${card.number} "${card.title}"? It can be restored from the archive.`, "Archive"))) return;
  if (drawer?.cardId === card.id) {
    await flushDrawer();
    dropDrawer();
  }
  await archiveWithUndo(card.id, card.number, card.board_id);
}

async function archiveWithUndo(cardId: number, number: number, boardId: number) {
  const setArchived = (archived: boolean) =>
    api(`/api/cards/${cardId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived }),
    });
  await setArchived(true);
  await loadBoard(boardId);
  showToast(`Card #${number} archived`, async () => {
    await setArchived(false);
    if (current?.board.id === boardId) await loadBoard(boardId);
  });
}

// Archives every card matching the tag and/or column, then offers Undo.
async function bulkArchive(body: { tag_id?: number; column_id?: string }) {
  if (!current) return;
  await flushDrawer();
  const boardId = current.board.id;
  const { ids } = await api<{ ids: number[] }>(`/api/boards/${boardId}/archive`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  await loadBoard(boardId);
  if (ids.length === 0) return;
  showToast(`Archived ${plural(ids.length)}`, async () => {
    await api(`/api/boards/${boardId}/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ card_ids: ids }),
    });
    if (current?.board.id === boardId) await loadBoard(boardId);
  });
}

async function archiveByTag() {
  if (!editTag) return;
  const tag = editTag;
  const message = `Archive ${plural(tag.count)} tagged "${tag.name}"? They leave the board and can be restored from the archive.`;
  if (!(await confirmDialog(message, "Archive"))) return;
  closeEditTag();
  await bulkArchive({ tag_id: tag.id });
}

async function archiveColumnCards() {
  if (!editColumn || !current) return;
  const col = editColumn;
  const n = current.cards.filter((c) => c.column_id === col.id).length;
  const message = `Archive all ${plural(n)} in "${col.title}"? They leave the board and can be restored from the archive.`;
  if (!(await confirmDialog(message, "Archive"))) return;
  closeColumnModal();
  await bulkArchive({ column_id: col.id });
}

function showToast(message: string, undo?: () => Promise<void>) {
  $("#toast-message").textContent = message;
  toastUndo = undo ?? null;
  $("#toast-undo").style.display = undo ? "" : "none";
  show($("#toast"));
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, TOAST_MS);
}

function hideToast() {
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = null;
  toastUndo = null;
  hide($("#toast"));
}

// ---------- Actions ----------

async function refreshBoards() {
  boards = await api<Board[]>("/api/boards");
}

// UI preferences kept across reloads.
const PREF_BOARD = "evelane.board";
const PREF_SIDEBAR_OPEN = "evelane.sidebarOpen";

function getPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function setPref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable (private mode, quota): preferences just don't persist
  }
}

// Returns whether the board was redrawn (an `ifChanged` load may skip it).
async function loadBoard(id: number, opts: { ifChanged?: boolean } = {}): Promise<boolean> {
  if (drawer && current && current.board.id !== id) {
    await flushDrawer();
    dropDrawer();
  }
  if (current?.board.id !== id) {
    view = "board";
    archiveSort = { key: "archived", dir: -1 };
    setSearch("");
  }
  await filterSave; // a pending filter save must land before we read it back
  // A newer load that started meanwhile wins. A live refresh never counts as
  // newer: it gives way to the user's loads (a board switch, a reload after a
  // write) and never cancels them.
  const seq = opts.ifChanged ? loadSeq : ++loadSeq;
  const data = await api<BoardData>(`/api/boards/${id}`);
  const archived = view === "archive" ? await api<Card[]>(`/api/boards/${id}/archived`) : [];
  if (seq !== loadSeq) return false;
  const snapshot = JSON.stringify([view, data, archived]);
  if (opts.ifChanged) {
    // A refresh for a change made elsewhere: skip it if this board didn't change,
    // and wait if the user started dragging or renaming in the meantime.
    if (current?.board.id !== id || snapshot === lastSnapshot) return false;
    if (liveBusy()) {
      scheduleLiveRefresh(LIVE_RETRY_MS);
      return false;
    }
  }
  lastSnapshot = snapshot;
  archivedCards = archived;
  current = data;
  applyFilters(data);
  setPref(PREF_BOARD, String(id));
  syncDrawer();
  renderSidebar();
  renderBoard();
  return true;
}

// A card on the board, or in the archive list when it is shown.
function findCard(id: number): Card | undefined {
  return current?.cards.find((c) => c.id === id) ?? archivedCards.find((c) => c.id === id);
}

// After a board reload: close the drawer if its card is gone, otherwise pick up
// changes made elsewhere (column moves, tags) without touching typed text.
function syncDrawer() {
  if (!drawer || drawer.mode !== "edit" || !current) return;
  const card = findCard(drawer.cardId!);
  if (!card) {
    dropDrawer();
    return;
  }
  drawer.archived = Boolean(card.archived_at);
  drawer.column = card.column_id;
  if (pendingSaves === 0) {
    drawer.tagIds = [...card.tag_ids];
    // Title or notes edited elsewhere: show them, unless the field is being
    // edited here (focused, or holding text that isn't saved yet).
    syncDrawerField("#card-title", card.title, "savedTitle");
    syncDrawerField("#card-notes", card.notes, "savedNotes");
  }
  void loadLog();
  renderDrawerChrome();
  renderCardTags();
  renderTagChips();
}

function syncDrawerField(sel: string, value: string, key: "savedTitle" | "savedNotes") {
  if (!drawer || drawer[key] === value) return;
  const field = $<HTMLTextAreaElement>(sel);
  if (document.activeElement === field || field.value !== drawer[key]) return;
  field.value = value;
  drawer[key] = value;
  autoGrow(field);
  refreshDrawerStatus();
}

// ---------- Live refresh ----------
// The server streams a change event after every write, whoever made it (an
// agent over the API, another tab). Each one re-reads the boards and the open
// board, and redraws only what actually changed. A redraw would throw away a
// drag or a rename in progress, so it waits until the user is done.

const LIVE_DEBOUNCE_MS = 150;
const LIVE_RETRY_MS = 300;
let liveTimer: ReturnType<typeof setTimeout> | null = null;
let lastSnapshot = ""; // the board data last rendered
let loadSeq = 0;

function liveBusy(): boolean {
  return (
    draggingId !== null ||
    draggingColId !== null ||
    document.activeElement?.classList.contains("rename-input") === true
  );
}

function scheduleLiveRefresh(delay = LIVE_DEBOUNCE_MS) {
  if (liveTimer) clearTimeout(liveTimer);
  liveTimer = setTimeout(() => {
    liveTimer = null;
    void liveRefresh();
  }, delay);
}

async function liveRefresh() {
  if (liveBusy()) return scheduleLiveRefresh(LIVE_RETRY_MS);
  try {
    const list = await api<Board[]>("/api/boards");
    if (liveBusy()) return scheduleLiveRefresh(LIVE_RETRY_MS);
    const boardsChanged = JSON.stringify(list) !== JSON.stringify(boards);
    boards = list;
    if (current && !boards.some((b) => b.id === current!.board.id)) {
      // The open board was deleted elsewhere.
      dropDrawer();
      current = null;
      resetFilters();
      if (boards.length > 0) {
        await loadBoard(boards[0].id);
      } else {
        renderSidebar();
        renderBoard();
      }
      return;
    }
    if (!current && boards.length > 0) {
      // No board was open and one was created elsewhere: open it, as at startup.
      await loadBoard(boards[0].id);
      return;
    }
    if (boardsChanged) {
      if (current) current.board.name = boards.find((b) => b.id === current!.board.id)!.name;
      renderSidebar();
      renderBoard();
    }
    const redrawn = current ? await loadBoard(current.board.id, { ifChanged: true }) : false;
    // Log entries aren't in the board data; a redraw already reloaded the log.
    if (!redrawn && drawer?.mode === "edit") void loadLog();
  } catch {
    // the server may be restarting; the stream reconnects and asks again
  }
}

function watchChanges() {
  if (typeof EventSource === "undefined") return;
  const source = new EventSource("/api/changes");
  // The first event comes on every (re)connect, so changes missed while
  // disconnected are picked up too.
  source.addEventListener("change", () => scheduleLiveRefresh());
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

async function moveCard(card: Card, columnId: string, position?: number) {
  try {
    await api(`/api/cards/${card.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        position === undefined ? { column_id: columnId } : { column_id: columnId, position },
      ),
    });
  } finally {
    // Reload even on failure so the board matches the server, not the drag.
    await loadBoard(card.board_id);
  }
}

// Fraction of a card's height the pointer must enter — from the top edge when
// dragging down, or the bottom edge when dragging up — before the projected
// card swaps past it. Lower = the flip triggers with less drag movement.
const FLIP_THRESHOLD = 0.3;

function dropIndex(zone: HTMLElement, clientY: number, excludeId: number): number {
  const els = [...zone.querySelectorAll<HTMLElement>("[data-card]")].filter(
    (el) => Number(el.dataset.card) !== excludeId,
  );
  const rects = els.map((el) => el.getBoundingClientRect());
  const n = els.length;
  if (n === 0) return 0;
  let cur = ghostIndexInZone(zone);
  if (cur < 0) cur = 0;
  // Swap down past the cards below once the pointer enters their top band.
  while (cur < n && clientY > rects[cur].top + rects[cur].height * FLIP_THRESHOLD) cur++;
  // Swap up past the cards above once the pointer enters their bottom band.
  while (cur > 0) {
    const r = rects[cur - 1];
    if (clientY > r.bottom - r.height * FLIP_THRESHOLD && clientY < r.bottom) cur--;
    else break;
  }
  return cur;
}

// The drop index counts only the cards shown in the zone, but a tag filter can
// hide some. The server expects an index among *all* other cards of the column,
// so translate via the visible neighbor the card was dropped next to.
function columnPosition(
  zone: HTMLElement,
  idx: number,
  draggedId: number,
  columnId: string,
): number | undefined {
  if (!current) return idx;
  const others = current.cards
    .filter((c) => c.column_id === columnId && c.id !== draggedId)
    .map((c) => c.id);
  const shown = [...zone.querySelectorAll<HTMLElement>("[data-card]")]
    .map((el) => Number(el.dataset.card))
    .filter((id) => id !== draggedId);
  const after = shown[idx];
  if (after !== undefined) return Math.max(0, others.indexOf(after));
  const before = shown[idx - 1];
  if (before !== undefined) return others.indexOf(before) + 1;
  return undefined; // no visible neighbors: append to the column
}

function moveGhost(zone: HTMLElement, idx: number) {
  if (!draggingEl) return;
  const els = [...zone.querySelectorAll<HTMLElement>("[data-card]")].filter(
    (el) => Number(el.dataset.card) !== draggingId,
  );
  const anchor = els[idx] ?? null;
  if (anchor) zone.insertBefore(draggingEl, anchor);
  else zone.appendChild(draggingEl);
}

function ghostIndexInZone(zone: HTMLElement): number {
  if (!draggingEl) return -1;
  const els = [...zone.querySelectorAll<HTMLElement>("[data-card]")];
  return els.indexOf(draggingEl);
}

// Columns are dragged by their header. The column element itself moves in the
// DOM as a placeholder; on drop its new index is sent as the column position.
// Cards stay with their column because they reference it by id.
function wireColumnDrag() {
  if (!current) return;
  const container = document.querySelector<HTMLElement>(".columns");
  if (!container) return;
  const columnEls = () => [...container.querySelectorAll<HTMLElement>(":scope > .column")];

  for (const header of container.querySelectorAll<HTMLElement>("[data-col-drag]")) {
    header.addEventListener("dragstart", (e) => {
      if (draggingId !== null) return; // a card drag is in progress
      draggingColId = header.dataset.colDrag!;
      draggingColEl = header.closest<HTMLElement>(".column");
      e.dataTransfer!.effectAllowed = "move";
      e.dataTransfer!.setData("text/plain", draggingColId);
      draggingColEl?.classList.add("ghost");
    });
    header.addEventListener("dragend", () => {
      const cancelled = draggingColId !== null;
      endColumnDrag();
      if (cancelled && current) void loadBoard(current.board.id);
    });
  }

  container.addEventListener("dragover", (e) => {
    if (draggingColId === null || !draggingColEl) return;
    e.preventDefault();
    const others = columnEls().filter((el) => el !== draggingColEl);
    const anchor = others.find((el) => {
      const r = el.getBoundingClientRect();
      return e.clientX < r.left + r.width / 2;
    });
    if (anchor) {
      if (draggingColEl.nextElementSibling !== anchor) container.insertBefore(draggingColEl, anchor);
    } else {
      // Last column: before the add-column button, which always ends the row.
      const end = container.querySelector(":scope > .add-column");
      if (draggingColEl.nextElementSibling !== end) container.insertBefore(draggingColEl, end);
    }
  });

  container.addEventListener("drop", (e) => {
    if (draggingColId === null || !draggingColEl || !current) return;
    e.preventDefault();
    const colId = draggingColId;
    const position = columnEls().indexOf(draggingColEl);
    const from = current.columns.findIndex((c) => c.id === colId);
    endColumnDrag();
    if (position < 0 || position === from) return;
    void moveColumn(colId, position);
  });
}

function endColumnDrag() {
  draggingColEl?.classList.remove("ghost");
  draggingColEl = null;
  draggingColId = null;
}

async function moveColumn(colId: string, position: number) {
  if (!current) return;
  const boardId = current.board.id;
  try {
    await api(`/api/boards/${boardId}/columns/${encodeURIComponent(colId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ position }),
    });
  } finally {
    await loadBoard(boardId);
  }
}

function endDrag() {
  draggingEl?.classList.remove("ghost");
  draggingEl = null;
  draggingId = null;
}

function openCreateColumn() {
  creatingColumn = true;
  editColumn = null;
  editColumnColor = COLUMN_PALETTE[0];
  $<HTMLInputElement>("#column-name").value = "";
  $("#column-modal-heading").textContent = "New column";
  $("#column-modal-archive").style.display = "none";
  renderColumnPalette();
  show($("#column-modal"));
  $<HTMLInputElement>("#column-name").focus();
}

function openEditColumn(col: Column) {
  creatingColumn = false;
  editColumn = col;
  editColumnColor = col.color;
  $<HTMLInputElement>("#column-name").value = col.title;
  $("#column-modal-heading").textContent = "Edit column";
  const n = current?.cards.filter((c) => c.column_id === col.id).length ?? 0;
  const archiveBtn = $("#column-modal-archive");
  archiveBtn.textContent = `Archive all ${plural(n)}…`;
  archiveBtn.style.display = n > 0 ? "" : "none";
  renderColumnPalette();
  show($("#column-modal"));
  $<HTMLInputElement>("#column-name").focus();
}

function renderColumnPalette() {
  const box = $("#column-palette");
  box.innerHTML = "";
  for (const color of COLUMN_PALETTE) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "swatch" + (editColumnColor === color ? " selected" : "");
    sw.style.background = color;
    sw.addEventListener("click", () => {
      editColumnColor = color;
      renderColumnPalette();
    });
    box.appendChild(sw);
  }
}

function closeColumnModal() {
  editColumn = null;
  creatingColumn = false;
  hide($("#column-modal"));
}

async function saveColumnModal() {
  if (!current) return;
  const title = $<HTMLInputElement>("#column-name").value.trim();
  if (!title) return;
  let r: Response;
  if (creatingColumn) {
    r = await send(`/api/boards/${current.board.id}/columns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, color: editColumnColor }),
    });
  } else if (editColumn) {
    r = await send(`/api/boards/${current.board.id}/columns/${editColumn.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, color: editColumnColor }),
    });
  } else {
    return;
  }
  if (r.status === 409) {
    await alertDialog(`Column "${title}" already exists on this board.`);
    return;
  }
  if (!r.ok) throw new Error(await r.text());
  await loadBoard(current.board.id);
  closeColumnModal();
}

async function deleteColumn(col: Column) {
  if (!current) return;
  if (!(await confirmDialog(`Delete column "${col.title}"? It must be empty.`))) return;
  const r = await send(`/api/boards/${current.board.id}/columns/${col.id}`, {
    method: "DELETE",
  });
  if (r.status === 409) {
    await alertDialog(await r.text());
    return;
  }
  if (!r.ok) throw new Error(await r.text());
  await loadBoard(current.board.id);
}

async function deleteCard(card: Card) {
  if (!(await confirmDialog("Delete this card?"))) return;
  if (drawer?.cardId === card.id) dropDrawer();
  await api(`/api/cards/${card.id}`, { method: "DELETE" });
  await loadBoard(card.board_id);
}

// Asks first; true once the tag is deleted.
async function deleteTag(id: number): Promise<boolean> {
  const tag = current?.tags.find((t) => t.id === id);
  if (!tag || !current) return false;
  if (!(await confirmDialog(`Delete tag "${tag.name}"? It will be removed from all cards.`))) return false;
  await api(`/api/tags/${id}`, { method: "DELETE" });
  filterWith.delete(id);
  filterWithout.delete(id);
  await loadBoard(current.board.id);
  return true;
}

function openEditTag(tag: Tag) {
  editTag = tag;
  editTagColor = tag.color;
  $<HTMLInputElement>("#edit-tag-name").value = tag.name;
  const archiveBtn = $("#tag-modal-archive");
  archiveBtn.textContent = `Archive ${plural(tag.count)}…`;
  archiveBtn.style.display = tag.count > 0 ? "" : "none";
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
  const r = await send(`/api/tags/${editTag.id}`, {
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

async function openDrawer(target: { card: Card } | { column: string }) {
  await flushDrawer();
  const isEdit = "card" in target;
  drawer = {
    mode: isEdit ? "edit" : "create",
    cardId: isEdit ? target.card.id : null,
    cardNumber: isEdit ? target.card.number : null,
    archived: isEdit ? Boolean(target.card.archived_at) : false,
    column: isEdit ? target.card.column_id : target.column,
    tagIds: isEdit ? [...target.card.tag_ids] : [],
    newTagColor: TAG_PALETTE[0],
    savedTitle: isEdit ? target.card.title : "",
    savedNotes: isEdit ? target.card.notes : "",
    saveFailed: false,
  };
  $<HTMLTextAreaElement>("#card-title").value = drawer.savedTitle;
  $<HTMLTextAreaElement>("#card-notes").value = drawer.savedNotes;
  $<HTMLInputElement>("#new-tag-name").value = "";
  $<HTMLInputElement>("#tag-search").value = "";
  hide($("#tag-picker"));
  refreshDrawerStatus();
  renderDrawerChrome();
  renderCardTags();
  renderTagChips();
  renderPalette();
  $<HTMLTextAreaElement>("#log-text").value = "";
  logEvents = [];
  editingEntry = null;
  renderLog();
  void loadLog();
  show($("#drawer"));
  autoGrow($<HTMLTextAreaElement>("#card-title"));
  autoGrow($<HTMLTextAreaElement>("#card-notes"));
  if (!isEdit) $<HTMLTextAreaElement>("#card-title").focus();
  renderBoard(); // highlight the open card
}

// Parts of the drawer that depend on the mode and the card's column.
function renderDrawerChrome() {
  if (!drawer || !current) return;
  const col = current.columns.find((c) => c.id === drawer!.column);
  const colEl = $("#drawer-column");
  const isEdit = drawer.mode === "edit";
  const archived = isEdit && drawer.archived;
  colEl.textContent = col ? (archived ? `${col.title} · Archived` : col.title) : "";
  colEl.style.setProperty("--col-color", safeColor(col?.color ?? ""));
  $("#drawer-card-id").textContent = isEdit ? `#${drawer.cardNumber}` : "";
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
  $<HTMLButtonElement>("#drawer-create").disabled = drawer?.mode !== "create" || !title;
}

// Create the card from the drawer (Enter in the title or the Create button).
function submitCreate() {
  if (drawer?.mode !== "create" || creating) return;
  const text = $<HTMLTextAreaElement>("#card-title").value.replace(/\s*\n\s*/g, " ").trim();
  if (!text) return;
  creating = true;
  void createFromDrawer(text).finally(() => (creating = false));
}

// The status always describes the card's content as shown, so an empty or
// missing status never has to be interpreted.
function refreshDrawerStatus() {
  if (!drawer) return;
  const el = $("#drawer-status");
  let text: string;
  if (drawer.mode === "create") text = "Not created";
  else if (pendingSaves > 0) text = "Saving…";
  else if (drawer.saveFailed) text = "Save failed";
  else if (drawerDirty()) text = "Unsaved changes";
  else text = "Saved ✓";
  el.textContent = text;
  el.classList.toggle("error", drawer.saveFailed && pendingSaves === 0);
}

function drawerDirty(): boolean {
  if (!drawer || drawer.mode !== "edit") return false;
  const title = $<HTMLTextAreaElement>("#card-title").value.replace(/\s*\n\s*/g, " ").trim();
  const notes = $<HTMLTextAreaElement>("#card-notes").value;
  return (title !== "" && title !== drawer.savedTitle) || notes !== drawer.savedNotes;
}

function autoGrow(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight + 2}px`;
}

// Saves a partial card update. The drawer's fields are never overwritten from
// the server afterwards, so typing during a save is safe.
async function saveCard(patch: { title?: string; notes?: string; tag_ids?: number[] }) {
  if (!drawer || drawer.mode !== "edit" || !current) return;
  const cardId = drawer.cardId!;
  const boardId = current.board.id;
  pendingSaves++;
  refreshDrawerStatus();
  try {
    await api(`/api/cards/${cardId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (drawer?.cardId === cardId) {
      if (patch.title !== undefined) drawer.savedTitle = patch.title;
      if (patch.notes !== undefined) drawer.savedNotes = patch.notes;
      drawer.saveFailed = false;
    }
  } catch {
    if (drawer?.cardId === cardId) drawer.saveFailed = true;
  }
  pendingSaves--;
  if (drawer?.cardId === cardId) refreshDrawerStatus();
  if (current?.board.id === boardId) await loadBoard(boardId);
}

async function saveTitle() {
  if (!drawer || drawer.mode !== "edit") return;
  const input = $<HTMLTextAreaElement>("#card-title");
  const title = input.value.replace(/\s*\n\s*/g, " ").trim();
  if (!title) {
    input.value = drawer.savedTitle; // a card always has a title
    autoGrow(input);
    return;
  }
  if (title !== drawer.savedTitle) await saveCard({ title });
}

async function saveNotes() {
  if (notesTimer) {
    clearTimeout(notesTimer);
    notesTimer = null;
  }
  if (!drawer || drawer.mode !== "edit") return;
  const notes = $<HTMLTextAreaElement>("#card-notes").value;
  if (notes !== drawer.savedNotes) await saveCard({ notes });
}

// Save whatever is still unsaved (before switching card, closing, or leaving).
async function flushDrawer() {
  if (!drawer || drawer.mode !== "edit") return;
  await saveTitle();
  await saveNotes();
}

async function createFromDrawer(title: string) {
  if (!drawer || !current) return;
  const state = drawer;
  const card = await api<Card>(`/api/boards/${current.board.id}/cards`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title,
      notes: $<HTMLTextAreaElement>("#card-notes").value,
      column_id: state.column,
      tag_ids: state.tagIds,
    }),
  });
  if (drawer !== state) return;
  drawer.mode = "edit";
  drawer.cardId = card.id;
  drawer.cardNumber = card.number;
  drawer.archived = false;
  drawer.column = card.column_id;
  drawer.savedTitle = card.title;
  drawer.savedNotes = card.notes;
  refreshDrawerStatus();
  renderDrawerChrome();
  await loadBoard(current.board.id);
}

async function toggleCardTag(tagId: number) {
  if (!drawer) return;
  const ids = drawer.tagIds;
  const i = ids.indexOf(tagId);
  if (i >= 0) {
    ids.splice(i, 1);
  } else {
    if (ids.length >= 4) {
      await alertDialog("A card can have at most 4 tags.");
      return;
    }
    ids.push(tagId);
  }
  renderCardTags();
  renderTagChips();
  await saveCard({ tag_ids: [...ids] });
}

// The card's own tags, each removable.
function renderCardTags() {
  if (!drawer || !current) return;
  const box = $("#card-tags");
  box.innerHTML = "";
  for (const id of drawer.tagIds) {
    const tag = current.tags.find((t) => t.id === id);
    if (!tag) continue;
    const chip = document.createElement("span");
    chip.className = "tag-chip active";
    chip.style.setProperty("--chip-color", safeColor(tag.color));
    chip.innerHTML = `<span class="tag-name">${esc(tag.name)}</span>`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "tag-remove";
    remove.title = "Remove tag";
    remove.textContent = "×";
    remove.addEventListener("click", () => void toggleCardTag(tag.id));
    chip.appendChild(remove);
    box.appendChild(chip);
  }
}

// The picker: every board tag, toggled on click.
function renderTagChips() {
  if (!drawer || !current) return;
  const query = $<HTMLInputElement>("#tag-search").value.trim().toLowerCase();
  const box = $("#tag-chips");
  box.innerHTML = "";
  const tags = query
    ? current.tags.filter((t) => t.name.toLowerCase().includes(query))
    : current.tags;
  for (const tag of tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    const selected = drawer.tagIds.includes(tag.id);
    chip.className = "tag-chip" + (selected ? " active" : "");
    chip.style.setProperty("--chip-color", safeColor(tag.color));
    chip.innerHTML = esc(tag.name);
    chip.title = selected ? "Remove from card" : "Add to card";
    chip.addEventListener("click", () => void toggleCardTag(tag.id));
    box.appendChild(chip);
  }
}

function renderPalette() {
  if (!drawer) return;
  const box = $("#color-palette");
  box.innerHTML = "";
  for (const color of TAG_PALETTE) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "swatch" + (drawer.newTagColor === color ? " selected" : "");
    sw.style.background = color;
    sw.addEventListener("click", () => {
      drawer!.newTagColor = color;
      renderPalette();
    });
    box.appendChild(sw);
  }
}

async function createTagFromDrawer() {
  if (!drawer || !current) return;
  const name = $<HTMLInputElement>("#new-tag-name").value.trim();
  if (!name) return;
  const r = await send(`/api/boards/${current.board.id}/tags`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, color: drawer.newTagColor }),
  });
  if (r.status === 409) {
    await alertDialog(`Tag "${name}" already exists on this board.`);
    return;
  }
  if (!r.ok) throw new Error(await r.text());
  const tag = (await r.json()) as Tag;
  $<HTMLInputElement>("#new-tag-name").value = "";
  await loadBoard(current.board.id);
  await toggleCardTag(tag.id);
}

// ---------- Card log ----------

async function loadLog() {
  if (!drawer || drawer.mode !== "edit") return;
  const cardId = drawer.cardId!;
  const req = ++logRequest;
  try {
    const events = await api<CardEvent[]>(`/api/cards/${cardId}/events?all=1`);
    if (req !== logRequest || drawer?.cardId !== cardId) return; // a newer load or another card
    logEvents = events;
    renderLog(); // keeps an open editor's draft
  } catch {
    // the card may have just been deleted; the board reload closes the drawer
  }
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function renderLog() {
  const list = $("#log-list");
  $<HTMLInputElement>("#log-details").checked = logDetails;
  // Redrawing must not lose an entry being edited: keep its draft, focus and caret.
  const open = list.querySelector<HTMLTextAreaElement>(".log-edit-text");
  // Only for the entry still being edited: opening another entry's editor
  // must not carry this text over to it.
  const draft =
    open && editingEntry !== null && open.dataset.entryId === String(editingEntry)
      ? {
          value: open.value,
          focused: document.activeElement === open,
          start: open.selectionStart,
          end: open.selectionEnd,
        }
      : null;
  list.innerHTML = "";
  // The entry being edited was deleted elsewhere: drop the editor.
  if (editingEntry !== null && !logEvents.some((e) => e.id === editingEntry)) editingEntry = null;
  const shown = logDetails ? logEvents : logEvents.filter((e) => e.kind === "note");
  if (shown.length === 0) {
    const empty = document.createElement("p");
    empty.className = "hint log-empty";
    empty.textContent = logDetails ? "No activity yet." : "No entries yet.";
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
        <span class="log-author">${esc(actorLabel(ev.author, ev.on_behalf_of))}</span>
        <time datetime="${esc(ev.created_at)}">${esc(formatTime(ev.created_at))}</time>
      </div>
      <div class="log-text"></div>
      ${
        ev.edited_at
          ? `<div class="log-edited">Edited${ev.edited_by ? ` by ${esc(actorLabel(ev.edited_by, ev.edited_on_behalf_of))}` : ""} · <time datetime="${esc(ev.edited_at)}">${esc(formatTime(ev.edited_at))}</time></div>`
          : ""
      }`;
    item.querySelector(".log-text")!.textContent = ev.text;
    if (manual && editingEntry === ev.id) {
      item.classList.add("editing");
      item.querySelector(".log-text")!.replaceWith(logEditor(ev));
    } else if (manual) {
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "log-edit";
      edit.title = "Edit entry";
      edit.textContent = "✎";
      edit.addEventListener("click", () => {
        editingEntry = ev.id;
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
    editingEntry = null;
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
    await alertDialog(`Could not save the entry: ${e instanceof Error ? e.message : e}`);
    return;
  }
  if (editingEntry === ev.id) editingEntry = null;
  if (drawer?.cardId !== ev.card_id) return;
  // Show the saved entry right away, then pick up anything else that changed.
  logEvents = logEvents.map((e) => (e.id === saved.id ? saved : e));
  renderLog();
  await loadLog();
}

async function addLogEntry() {
  if (!drawer || drawer.mode !== "edit") return;
  const input = $<HTMLTextAreaElement>("#log-text");
  const text = input.value.trim();
  if (!text) return;
  const cardId = drawer.cardId!;
  try {
    await api(`/api/cards/${cardId}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (e) {
    await alertDialog(`Could not add the entry: ${e instanceof Error ? e.message : e}`);
    return;
  }
  if (drawer?.cardId !== cardId) return;
  input.value = "";
  autoGrow(input);
  await loadLog();
}

async function deleteLogEntry(ev: CardEvent) {
  if (!(await confirmDialog("Delete this log entry?"))) return;
  try {
    await api(`/api/cards/${ev.card_id}/events/${ev.id}`, { method: "DELETE" });
  } catch (e) {
    await alertDialog(`Could not delete the entry: ${e instanceof Error ? e.message : e}`);
  }
  await loadLog(); // show the log as it is now, either way
}

async function closeDrawer() {
  if (!drawer) return;
  await flushDrawer();
  drawer = null;
  hide($("#drawer"));
  // Only the open card's highlight changes. No full redraw: it would drop
  // inline editing started by the same click (renaming the board).
  for (const el of document.querySelectorAll(".card.open, .archive-row.open")) el.classList.remove("open");
}

// Close without saving: the card is gone (deleted, split, or another board).
function dropDrawer() {
  if (notesTimer) clearTimeout(notesTimer);
  notesTimer = null;
  drawer = null;
  hide($("#drawer"));
}

async function deleteFromDrawer() {
  if (!drawer || drawer.mode !== "edit" || !current) return;
  const card = findCard(drawer.cardId!);
  if (!card) return;
  if (!(await confirmDialog("Delete this card?"))) return;
  dropDrawer();
  await api(`/api/cards/${card.id}`, { method: "DELETE" });
  await loadBoard(card.board_id);
}

function openSplit(card: Card) {
  splitCard = card;
  const tagNames = card.tag_ids
    .map((id) => current?.tags.find((t) => t.id === id)?.name)
    .filter((n): n is string => Boolean(n));
  $("#split-tag-name").textContent = tagNames.length > 0 ? tagNames.join(", ") : card.title;
  const sel = $<HTMLSelectElement>("#split-column");
  sel.innerHTML = (current?.columns ?? []).map(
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
  await loadBoard(current.board.id); // closes the drawer if the epic was deleted
  closeSplit();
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

function wireDrawer() {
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
    if (drawer?.mode === "create") {
      submitCreate();
    } else {
      title.blur();
    }
  });
  // In create mode only Enter creates the card; leaving the field doesn't.
  title.addEventListener("blur", () => {
    if (drawer?.mode === "edit") void saveTitle();
  });
  notes.addEventListener("input", () => {
    autoGrow(notes);
    refreshDrawerStatus();
    if (notesTimer) clearTimeout(notesTimer);
    notesTimer = setTimeout(() => void saveNotes(), NOTES_SAVE_DELAY);
  });
  notes.addEventListener("blur", () => void saveNotes());

  $("#drawer-close").addEventListener("click", () => void closeDrawer());
  $("#drawer-create").addEventListener("click", () => submitCreate());
  $("#drawer-delete").addEventListener("click", () => void deleteFromDrawer());
  $("#drawer-archive").addEventListener("click", () => void archiveFromDrawer());
  $("#drawer-split").addEventListener("click", async () => {
    if (!drawer || drawer.mode !== "edit" || !current) return;
    await flushDrawer();
    const card = current.cards.find((c) => c.id === drawer?.cardId);
    if (card) openSplit(card);
  });
  $("#tag-toggle").addEventListener("click", () => {
    const picker = $("#tag-picker");
    if (picker.classList.toggle("hidden")) return;
    $<HTMLInputElement>("#tag-search").focus();
  });
  $("#new-tag-create").addEventListener("click", () => void createTagFromDrawer());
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
    logDetails = (e.target as HTMLInputElement).checked;
    renderLog();
  });
  $<HTMLInputElement>("#new-tag-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") void createTagFromDrawer();
  });

  // Leaving the page with unsaved text: send it with a request that outlives it.
  window.addEventListener("pagehide", () => {
    if (!drawer || drawer.mode !== "edit") return;
    const patch: { title?: string; notes?: string } = {};
    const t = title.value.replace(/\s*\n\s*/g, " ").trim();
    if (t && t !== drawer.savedTitle) patch.title = t;
    if (notes.value !== drawer.savedNotes) patch.notes = notes.value;
    if (Object.keys(patch).length === 0) return;
    void send(`/api/cards/${drawer.cardId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
      keepalive: true,
    });
  });
}

// On a phone the sidebar slides over the board (style.css, same breakpoint):
// choosing a board, tapping outside it or Esc closes it. That close is not
// saved: the saved preference is the one set with the toggle.
const overlaySidebar = () => matchMedia("(max-width: 720px)").matches;

function setSidebarOpen(open: boolean) {
  $("#sidebar").classList.toggle("collapsed", !open);
  setPref(PREF_SIDEBAR_OPEN, open ? "1" : "0");
}

function overlaySidebarOpen() {
  return overlaySidebar() && !$("#sidebar").classList.contains("collapsed");
}

function closeOverlaySidebar() {
  if (overlaySidebarOpen()) $("#sidebar").classList.add("collapsed");
}

// The tap that closes the overlay only closes it: its click doesn't reach
// what was under it.
function swallowNextClick() {
  const swallow = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => document.removeEventListener("click", swallow, true), 600);
}

function wire() {
  $("#sidebar-toggle").addEventListener("click", () => {
    setSidebarOpen($("#sidebar").classList.contains("collapsed"));
  });

  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!overlaySidebarOpen() || (e.target as Element).closest("#sidebar, #sidebar-toggle")) return;
      closeOverlaySidebar();
      swallowNextClick();
    },
    true,
  );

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

  wireDrawer();

  $("#tag-search").addEventListener("input", () => renderTagChips());

  $("#split-cancel").addEventListener("click", closeSplit);
  $("#split-confirm").addEventListener("click", () => void confirmSplit());

  $("#archive-toggle").addEventListener("click", () => void toggleArchiveView());
  $("#tag-modal-archive").addEventListener("click", () => void archiveByTag());
  // The window stays until the delete is confirmed: Cancel keeps its edits.
  $("#tag-modal-delete").addEventListener("click", async () => {
    const id = editTag?.id;
    if (id === undefined) return;
    if ((await deleteTag(id)) && editTag?.id === id) closeEditTag();
  });
  $("#column-modal-archive").addEventListener("click", () => void archiveColumnCards());
  $("#toast-undo").addEventListener("click", async () => {
    const undo = toastUndo;
    hideToast();
    if (!undo) return;
    try {
      await undo();
    } catch {
      showToast("Undo failed. The cards are still in the archive.");
      if (current) await loadBoard(current.board.id);
    }
  });
  $("#tag-modal-save").addEventListener("click", () => void saveEditTag());
  $("#tag-modal-cancel").addEventListener("click", closeEditTag);

  $("#column-modal-save").addEventListener("click", () => void saveColumnModal());
  $("#column-modal-cancel").addEventListener("click", closeColumnModal);

  $("#split-modal").addEventListener("click", (e) => {
    if (e.target === $("#split-modal")) closeSplit();
  });
  $("#tag-modal").addEventListener("click", (e) => {
    if (e.target === $("#tag-modal")) closeEditTag();
  });
  $("#column-modal").addEventListener("click", (e) => {
    if (e.target === $("#column-modal")) closeColumnModal();
  });
  $("#dialog").addEventListener("click", (e) => {
    if (e.target === $("#dialog")) closeDialog(false);
  });

  const searchInput = $<HTMLInputElement>("#board-search");
  searchInput.addEventListener("input", () => {
    search = searchInput.value;
    renderBoard();
  });
  // Escape clears the search first, then leaves the box; it never reaches the
  // drawer or a modal while the box has focus.
  searchInput.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    if (searchInput.value) {
      setSearch("");
      renderBoard();
    } else {
      searchInput.blur();
    }
  });
  // "/" focuses the search box, unless the user is typing or a modal is open.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || !current) return;
    const el = document.activeElement as HTMLElement | null;
    if (el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))) return;
    if (document.querySelector(".modal:not(.hidden)")) return;
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  });

  // A click outside the drawer closes it, like the close button. Clicks that
  // open a card (a card, a column's +) switch the drawer instead, and so does
  // anything in the archive table (a row, a sort header, Restore); overlays above it (modals, the toast, and any click that opens a
  // modal), the search box and the
  // sidebar (a board switch handles the drawer itself) keep it. Buttons that
  // stop propagation (a card's archive and delete, Restore) act on their own
  // item and leave it too. The press must start outside: selecting text in the
  // drawer and letting go over the board is not a click outside. Keyboard
  // clicks (detail 0) have no press and never count. A new card with a typed
  // title stays open, since closing it without Enter would drop the title.
  let pressedOutside = false;
  document.addEventListener(
    "pointerdown",
    (e) => {
      pressedOutside = !(e.target as Element).closest("#drawer");
    },
    true,
  );
  document.addEventListener("click", (e) => {
    if (!drawer || !pressedOutside || e.detail === 0) return;
    const target = e.target as Element;
    if (target.closest("#drawer, .card, .archive-table, [data-add], .modal, #toast, #board-search-box, #sidebar")) return;
    // The click opened a window (renaming a column): it sits above
    // the drawer, which stays, as it does for a tag's edit window.
    if (document.querySelector(".modal:not(.hidden)")) return;
    if (drawer.mode === "create" && $<HTMLTextAreaElement>("#card-title").value.trim()) return;
    void closeDrawer();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (overlaySidebarOpen()) closeOverlaySidebar();
    else if (!$("#dialog").classList.contains("hidden")) closeDialog(false);
    else if (splitCard) closeSplit();
    else if (editTag) closeEditTag();
    else if (editColumn || creatingColumn) closeColumnModal();
    else if (drawer) void closeDrawer();
  });
}

async function init() {
  wire();
  if (getPref(PREF_SIDEBAR_OPEN) === "1") $("#sidebar").classList.remove("collapsed");
  await refreshBoards();
  renderSidebar();
  if (boards.length > 0) {
    const saved = Number(getPref(PREF_BOARD));
    const board = boards.find((b) => b.id === saved) ?? boards[0];
    await loadBoard(board.id);
  } else {
    renderBoard();
  }
  watchChanges();
}

void init();
