import { MAX_CHANGESETS_PER_BOARD, MAX_TAGS_PER_CARD } from "../limits";
import { foldText } from "../text";
import { COLUMN_PALETTE, PALETTE, TAG_PALETTE } from "../palette";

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
  // Has cards and all of them are archived: shown in the archive, not on the board.
  archived: boolean;
}
interface CardEvent {
  id: number;
  card_id: number;
  kind: string;
  text: string;
  // Who: a person (the web UI) or an agent, by name; null for an agent that
  // didn't name itself. on_behalf_of names the person an agent acted for.
  author_kind: ActorKind;
  author: string | null;
  session: string | null;
  on_behalf_of: string | null;
  created_at: string;
  edited_at: string | null;
  edited_by_kind: ActorKind | null; // null for edits made before it was recorded
  edited_by: string | null;
  edited_session: string | null;
  edited_on_behalf_of: string | null;
}
type ActorKind = "human" | "agent";

// "[Agent] claude-code/opus, for Ada" when an agent acted on the person's instruction.
// As HTML: an agent's name follows an "Agent" badge, so an agent can't pass for
// the person by taking their name; the badge is text, so it is read out too.
function actorHtml(kind: ActorKind, name: string | null, onBehalfOf: string | null): string {
  const who =
    kind === "agent" ? `<span class="actor-kind">Agent</span>${name ? ` ${esc(name)}` : ""}` : esc(name ?? "You");
  return onBehalfOf ? `${who}, for ${esc(onBehalfOf)}` : who;
}

// The agent's session, as a tooltip on its name.
function sessionTitle(session: string | null): string {
  return session ? ` title="Session ${esc(session)}"` : "";
}

// App-wide settings (GET /api/settings), read at start.
interface Settings {
  person_name: string;
  backup_dir: string | null; // where each day's latest snapshot is also copied
}
let settings: Settings | null = null;
// A copy of the whole database (see src/snapshots.ts).
interface Snapshot {
  id: string;
  created_at: string;
  reason: string;
  size: number;
  boards: { id: number; name: string; cards: number }[];
}
// The server's latest attempt to take a snapshot (GET /api/snapshots).
interface SnapshotAttempt {
  at: string;
  reason: string;
  id: string | null;
  error: string | null;
}
// One journaled write (see src/journal.ts), as the History panel lists it.
interface Changeset {
  id: number;
  at: string;
  author_kind: ActorKind;
  author: string | null;
  session: string | null;
  on_behalf_of: string | null;
  kind: "change" | "undo" | "redo";
  summary: string;
  reverts: number | null;
  reverted_by: number | null;
}
interface BoardData {
  board: Board;
  columns: Column[];
  cards: Card[];
  tags: Tag[];
  filters: { with: number[]; without: number[]; created_by: string | null };
  archived_count: number;
}


let boards: Board[] = [];
let current: BoardData | null = null;
const filterWith = new Set<number>();
const filterWithout = new Set<number>();
// Who created the cards to show (a card search created_by value), saved with
// the tag filter, and the cards it matches, read with the board.
let filterCreatedBy: string | null = null;
let creatorIds: Set<number> | null = null;
const CREATED_BY_OPTIONS: [string, string][] = [
  ["", "Anyone"],
  ["human", "A person"],
  ["agent", "An agent"],
  ["agent-own", "An agent, on its own"],
  ["agent-for", "An agent, for a person"],
];
// The search box: narrows the cards (board and archive) and the tag chips.
// A view setting kept in the page only, cleared when another board opens.
let search = "";
// The board shows its columns, its archive (a list of archived cards) or its
// history (the snapshots that hold it, to restore it from).
let view: "board" | "archive" | "history" = "board";
let archivedCards: Card[] = [];
let snapshots: Snapshot[] = []; // those holding the open board, newest first
let snapshotFailure: SnapshotAttempt | null = null; // the latest attempt, when it failed
let changesets: Changeset[] = []; // the open board's recent changes, newest first
// Where the server keeps its data (GET /api/info) and its version (GET
// /api/version), read once when History opens.
let serverInfo: { data_dir: string | null; backup_dir: string | null; version: string } | null = null;
// Archive table sort: a header click sorts by it, a second click reverses.
type ArchiveSortKey = "number" | "title" | "column" | "archived";
let archiveSort: { key: ArchiveSortKey; dir: 1 | -1 } = { key: "archived", dir: -1 };
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastUndo: (() => Promise<void>) | null = null;
const TOAST_MS = 4000;
const SEARCH_DEBOUNCE_MS = 150;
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
let dialogReturnFocus: HTMLElement | null = null;

// Every request says it comes from the web UI, so the card log credits the
// person (the person_name setting).
function send(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("X-Evelane-Client", "web");
  return fetch(url, { ...init, headers });
}

// A refused or failed request: the message is the server's own text.
class ServerError extends Error {}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await send(url, init);
  if (!r.ok) throw new ServerError(await r.text());
  return r.json() as Promise<T>;
}

// A write whose changeset the toast can offer to undo. Throws the server's
// reason when it fails; returns the changeset id (null if nothing changed).
async function write(url: string, init: RequestInit): Promise<number | null> {
  const r = await send(url, init);
  if (!r.ok) throw new ServerError(await r.text());
  const id = r.headers.get("X-Evelane-Changeset");
  return id ? Number(id) : null;
}

// Reverts one changeset; throws the server's reason when it is refused.
async function revertChange(id: number): Promise<Changeset> {
  const r = await send(`/api/changesets/${id}/revert`, { method: "POST" });
  if (!r.ok) throw new ServerError(await r.text());
  return ((await r.json()) as { changeset: Changeset }).changeset;
}

// The toast's Undo for a changeset: reverts it, then redraws the board.
function undoChange(id: number | null, boardId: number): (() => Promise<void>) | undefined {
  if (id === null) return undefined;
  return async () => {
    await revertChange(id);
    if (current?.board.id === boardId) await loadBoard(boardId);
  };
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
      e.stopPropagation(); // cancels the rename only, not the drawer behind it
      finish(null);
    }
  });
  return input;
}

// ---------- Rendering ----------

function renderSidebar() {
  const list = $("#board-list");
  // A redraw (a change from another client) keeps the keyboard focus on the
  // same control of the same board. An open rename input is dropped, as before.
  const focused = document.activeElement as HTMLElement | null;
  const keep = focused && list.contains(focused) && focused.tagName === "BUTTON"
    ? { board: focused.closest<HTMLElement>(".board-item")?.dataset.board, cls: focused.className }
    : null;
  list.innerHTML = "";
  for (const b of boards) {
    const li = document.createElement("li");
    li.className = "board-item" + (current?.board.id === b.id ? " active" : "");
    li.dataset.board = String(b.id);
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
      const message = "Its columns, cards and tags are deleted with it.";
      if (!(await confirmDialog(`Delete board "${b.name}"?`, message))) return;
      const changeset = await write(`/api/boards/${b.id}`, { method: "DELETE" });
      await refreshBoards();
      if (current?.board.id === b.id) {
        current = null;
        resetFilters();
      }
      renderSidebar();
      renderBoard();
      if (changeset === null) return;
      showToast(`Board "${b.name}" deleted`, async () => {
        await revertChange(changeset);
        await refreshBoards();
        await loadBoard(b.id);
      });
    });
    li.append(name, rename, del);
    list.appendChild(li);
  }
  if (keep?.board) list.querySelector<HTMLElement>(`[data-board="${keep.board}"] .${CSS.escape(keep.cls)}`)?.focus();
}

function renderBoard() {
  const main = $("#board-content");
  const archiveToggle = $("#archive-toggle");
  const historyToggle = $("#history-toggle");
  const searchBox = $("#board-search-box");
  if (!current) {
    $("#board-title").textContent = "";
    hide(archiveToggle);
    hide(historyToggle);
    hide(searchBox);
    main.innerHTML = `<div class="empty">Select a board or create one.</div>`;
    syncPopover();
    return;
  }
  const { board, cards, tags } = current;
  if (!document.querySelector("#board-title .rename-input")) renderBoardTitle(board.name);
  show(archiveToggle);
  show(historyToggle);
  archiveToggle.textContent = view === "archive" ? "← Back to board" : `Archive (${current.archived_count})`;
  historyToggle.textContent = view === "history" ? "← Back to board" : "History";
  if (view === "history") {
    hide(searchBox); // the search narrows cards; history lists none
    renderHistory();
    syncPopover();
    return;
  }
  show(searchBox);
  if (view === "archive") {
    renderArchive();
    syncPopover(); // closes a column popover; a tag popover follows its archived-tag chip
    return;
  }
  const terms = searchTerms();
  const visible = cards.filter((c) => {
    if (filterWith.size > 0 && !c.tag_ids.some((t) => filterWith.has(t))) return false;
    for (const t of filterWithout) if (c.tag_ids.includes(t)) return false;
    if (creatorIds && !creatorIds.has(c.id)) return false;
    return matchesSearch(c, terms);
  });
  // A tag being filtered on stays visible even when the search or the
  // archive hides it, so a saved filter is never invisible.
  const shownTags = tags.filter(
    (t) =>
      filterWith.has(t.id) ||
      filterWithout.has(t.id) ||
      (!t.archived && terms.every((term) => t.name.toLowerCase().includes(term))),
  );
  // Redraws also come from changes made elsewhere: keep the horizontal scroll,
  // and the focus on a tag's or a column's control.
  const scrollLeft = main.querySelector(".columns")?.scrollLeft ?? 0;
  const refocus = focusedBoardControl();
  const filtering = filterWith.size > 0 || filterWithout.size > 0 || filterCreatedBy !== null || terms.length > 0;
  // Always shown: "Created by" filters every board, tags or not.
  const strip = `<div class="tag-strip">
      <span class="tag-strip-label">Filter</span>
      ${createdBySelect()}
      ${shownTags.map(tagChip).join("")}
      ${filtering ? `<button class="tag-reset" data-filter-reset title="Clear all filters">Reset</button>` : ""}
    </div>`;
  main.innerHTML = `
    ${strip}
    <div class="columns">
      ${current.columns.map((col) => renderColumn(col, visible)).join("")}
      <button class="add-column" data-add-column title="Add column" aria-label="Add column">+</button>
    </div>
  `;
  main.querySelector(".columns")!.scrollLeft = scrollLeft;

  // A chip holds two buttons: its name toggles the filter, ⋯ edits the tag.
  // A right-click (or the context-menu key) anywhere on it edits it too.
  for (const chipEl of document.querySelectorAll<HTMLElement>(".tag-strip [data-filter]")) {
    const id = Number(chipEl.dataset.filter!);
    chipEl.querySelector(".tag-filter")!.addEventListener("click", () => {
      toggleFilter(id);
      renderBoard();
    });
    chipEl.querySelector(".tag-edit")!.addEventListener("click", () => togglePopover({ kind: "tag", id }));
    chipEl.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openPopover({ kind: "tag", id });
    });
  }

  main.querySelector<HTMLSelectElement>("[data-created-by]")?.addEventListener("change", (e) => {
    filterCreatedBy = (e.target as HTMLSelectElement).value || null;
    saveFilters();
    if (current) void loadBoard(current.board.id); // reads the matching cards
  });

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
    titleEl.closest<HTMLElement>(".column-header")!.addEventListener("keydown", (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !(e.target as Element).matches("button")) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      keyMoveColumn(col.id, e.key);
    });
    titleEl.addEventListener("click", () => renameColumnInPlace(col, titleEl));
    document
      .querySelector<HTMLButtonElement>(`[data-col-color="${col.id}"]`)!
      .addEventListener("click", () => togglePopover({ kind: "column", id: col.id }));
    document
      .querySelector<HTMLButtonElement>(`[data-col-archive="${col.id}"]`)
      ?.addEventListener("click", () => void archiveColumnCards(col.id));
    const delBtn = document.querySelector<HTMLButtonElement>(`[data-col-delete="${col.id}"]`);
    delBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      void deleteColumn(col);
    });
  }
  const addColumnBtn = document.querySelector<HTMLButtonElement>("[data-add-column]");
  addColumnBtn?.addEventListener("click", () => startNewColumn());
  wireColumnDrag();
  if (refocus) main.querySelector<HTMLElement>(refocus)?.focus();
  syncPopover();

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
    elCard.addEventListener("keydown", (e) => {
      if (e.target !== elCard) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.startsWith("Arrow")) {
        // Also keeps Alt+left from going back in the browser's history.
        e.preventDefault();
        keyMoveCard(card.id, e.key);
        return;
      }
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      void openDrawer({ card }, { focus: true });
    });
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

// A selector for the focused control, if it is one a redraw rebuilds.
function focusedBoardControl(): string | null {
  const el = document.activeElement as HTMLElement | null;
  if (!el || !$("#board-content").contains(el)) return null;
  for (const attr of [
    "data-card", "data-archive", "data-delete", "data-archived-card", "data-restore", "data-sort",
    "data-tag-edit", "data-col-color", "data-col-title", "data-col-archive", "data-col-delete", "data-add", "data-add-column",
    "data-created-by",
  ]) {
    const v = el.getAttribute(attr);
    if (v !== null) return `[${attr}="${CSS.escape(v)}"]`;
  }
  const chip = el.closest<HTMLElement>(".tag-filter") && el.closest<HTMLElement>("[data-filter]");
  return chip ? `[data-filter="${chip.dataset.filter}"] .tag-filter` : null;
}

function resetFilters() {
  filterWith.clear();
  filterWithout.clear();
  filterCreatedBy = null;
  creatorIds = null;
}

// "Created by" in the filter bar. A value set over the API that the list
// doesn't have (a named agent or person) is shown as it is.
function createdBySelect(): string {
  const options = [...CREATED_BY_OPTIONS];
  if (filterCreatedBy && !options.some(([v]) => v === filterCreatedBy)) options.push([filterCreatedBy, filterCreatedBy]);
  const selected = filterCreatedBy ?? "";
  return `<label class="creator-filter${filterCreatedBy ? " active" : ""}">
      <span>Created by</span>
      <select data-created-by="">${options
        .map(([v, label]) => `<option value="${esc(v)}"${v === selected ? " selected" : ""}>${esc(label)}</option>`)
        .join("")}</select>
    </label>`;
}

// Every term must match: the card's title, notes or tag names (case ignored),
// or its number: "12" matches card #12 as well as text, "#12" only the number.
function searchTerms(): string[] {
  return foldText(search.trim()).split(/\s+/).filter(Boolean);
}

function matchesSearch(card: Card, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const tagNames = card.tag_ids.map((id) => current?.tags.find((t) => t.id === id)?.name ?? "");
  const text = foldText([card.title, card.notes, ...tagNames].join("\n"));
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
  const body = JSON.stringify({ with: [...filterWith], without: [...filterWithout], created_by: filterCreatedBy });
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

function applyFilters(board: BoardData, createdIds: number[] | null) {
  resetFilters();
  for (const id of board.filters.with) filterWith.add(id);
  for (const id of board.filters.without) filterWithout.add(id);
  filterCreatedBy = board.filters.created_by;
  creatorIds = createdIds && new Set(createdIds);
}

function tagChip(tag: Tag): string {
  const state = filterWith.has(tag.id) ? "with" : filterWithout.has(tag.id) ? "without" : "";
  const next =
    state === "with"
      ? "Hide cards with this tag"
      : state === "without"
        ? "Stop filtering on this tag"
        : "Show only cards with this tag";
  return `<span class="tag-chip${state ? ` ${state}` : ""}" data-filter="${tag.id}" style="--chip-color:${safeColor(tag.color)}">
<button type="button" class="tag-filter" title="${next}"><span class="tag-name">${esc(tag.name)}</span> <span class="tag-count">${tag.count}</span></button>
<button type="button" class="tag-edit" data-tag-edit="${tag.id}" title="Edit tag" aria-label="Edit tag ${esc(tag.name)}" aria-haspopup="dialog" aria-expanded="false">⋯</button>
  </span>`;
}

function renderColumn(col: Column, cards: Card[]): string {
  const inColumn = cards.filter((c) => c.column_id === col.id);
  return `
    <div class="column" data-col="${col.id}" style="--col-color:${safeColor(col.color)}">
      <div class="column-header" draggable="true" data-col-drag="${col.id}" title="Drag to move column, or Alt+←/→ on its buttons">
        <h3>
          <button type="button" class="column-color" data-col-color="${col.id}" title="Color and position" aria-label="Color and position of ${esc(col.title)}" aria-haspopup="dialog" aria-expanded="false"></button>
          <button type="button" class="column-title" data-col-title="${col.id}" title="Rename column" aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight">${esc(col.title)}</button>
          <span class="count">${inColumn.length}</span>
          <button type="button" class="add-card" data-add="${col.id}" title="Add card" aria-label="Add card to ${esc(col.title)}">+</button>
        </h3>
        <div class="column-actions">
          ${
            current!.cards.some((c) => c.column_id === col.id)
              ? `<button type="button" class="column-archive" data-col-archive="${col.id}" title="Archive all cards in this column" aria-label="Archive all cards in ${esc(col.title)}">${ARCHIVE_ICON}</button>`
              : ""
          }
          <button type="button" class="column-delete" data-col-delete="${col.id}" title="Delete column" aria-label="Delete column ${esc(col.title)}">×</button>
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
    <div class="card${drawer?.cardId === card.id ? " open" : ""}" draggable="true" data-card="${card.id}" tabindex="0" aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown" aria-labelledby="card-title-${card.id}" aria-describedby="card-number-${card.id}">
      <button class="card-archive" data-archive="${card.id}" title="Archive card" aria-label="Archive card">${ARCHIVE_ICON}</button>
      <button class="card-delete" data-delete="${card.id}" title="Delete card">×</button>
      <div class="card-title" id="card-title-${card.id}">${esc(card.title)}</div>
      ${chips}
      ${notes}
      <div class="card-id" id="card-number-${card.id}">#${card.number}</div>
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
  const archivedTags = current.tags.filter(
    (t) => t.archived && terms.every((term) => t.name.toLowerCase().includes(term)),
  );
  const tagStrip =
    archivedTags.length > 0
      ? `<div class="tag-strip archived-tags">
      <span class="tag-strip-label">Archived tags</span>
      ${archivedTags.map(archivedTagChip).join("")}
    </div>`
      : "";
  main.innerHTML = `
    <div class="archive-view">
      <div class="archive-header">
        <h3>Archived cards <span class="count">${count}</span></h3>
      </div>
      ${tagStrip}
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
  for (const chipEl of main.querySelectorAll<HTMLElement>(".archived-tags [data-archived-tag]")) {
    const id = Number(chipEl.dataset.archivedTag!);
    chipEl.querySelector(".tag-edit")!.addEventListener("click", () => togglePopover({ kind: "tag", id }));
    chipEl.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openPopover({ kind: "tag", id });
    });
  }
  for (const card of shown) {
    const row = main.querySelector<HTMLElement>(`[data-archived-card="${card.id}"]`)!;
    row.addEventListener("click", () => void openDrawer({ card }));
    row.addEventListener("keydown", (e) => {
      if (e.target !== row || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      void openDrawer({ card }, { focus: true });
    });
    row.querySelector<HTMLButtonElement>("[data-restore]")!.addEventListener("click", (e) => {
      e.stopPropagation();
      void restoreArchived(card);
    });
  }
}

// A tag only archived cards use: its name, how many archived cards have it,
// and ⋯ for its popover (rename, color, delete).
function archivedTagChip(tag: Tag): string {
  const n = archivedCards.filter((c) => c.tag_ids.includes(tag.id)).length;
  return `<span class="tag-chip" data-archived-tag="${tag.id}" style="--chip-color:${safeColor(tag.color)}">
<span class="tag-label"><span class="tag-name">${esc(tag.name)}</span> <span class="tag-count">${n}</span></span>
<button type="button" class="tag-edit" data-tag-edit="${tag.id}" title="Edit tag" aria-label="Edit tag ${esc(tag.name)}" aria-haspopup="dialog" aria-expanded="false">⋯</button>
  </span>`;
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

// ---------- History ----------

const SNAPSHOT_REASONS: Record<string, string> = {
  start: "Server start",
  migrate: "Before upgrading the database",
  hourly: "Hourly",
  manual: "Taken by hand",
  "delete-board": "Before deleting a board",
  "delete-column": "Before deleting a column",
  "delete-tag": "Before deleting a tag",
  archive: "Before archiving cards",
  restore: "Before a restore",
  "cli-restore": "Before a full restore",
  move: "Before moving to the data folder",
};

// Like the archive: a panel in place of the columns. Recent changes first,
// one row each with Revert, then the snapshots.
function renderHistory() {
  if (!current) return;
  const boardId = current.board.id;
  const main = $("#board-content");
  const changeRows = changesets
    .map((cs) => {
      const action =
        cs.reverted_by !== null
          ? `<span class="reverted">${cs.kind === "undo" ? "Redone" : "Undone"}</span>`
          : `<button type="button" data-revert="${cs.id}" aria-label="Revert: ${esc(cs.summary)}">Revert</button>`;
      return `
    <tr class="history-row">
      <td class="col-when"><time datetime="${esc(cs.at)}">${esc(formatTime(cs.at))}</time></td>
      <td class="col-who"${sessionTitle(cs.session)}>${actorHtml(cs.author_kind, cs.author, cs.on_behalf_of)}</td>
      <td class="col-what">${esc(cs.summary)}</td>
      <td class="col-actions">${action}</td>
    </tr>`;
    })
    .join("");
  const rows = snapshots
    .map((s) => {
      const cards = s.boards.find((b) => b.id === boardId)?.cards ?? 0;
      return `
    <tr class="history-row">
      <td class="col-when"><time datetime="${esc(s.created_at)}">${esc(formatTime(s.created_at))}</time></td>
      <td class="col-reason">${esc(SNAPSHOT_REASONS[s.reason] ?? s.reason)}</td>
      <td class="col-cards">${plural(cards)}</td>
      <td class="col-actions"><button type="button" data-snapshot-restore="${esc(s.id)}" aria-label="Restore this board to ${esc(formatTime(s.created_at))}">Restore</button></td>
    </tr>`;
    })
    .join("");
  main.innerHTML = `
    <div class="archive-view history-view">
      <section class="history-section changes-section" aria-labelledby="changes-heading">
      <div class="archive-header">
        <h3 id="changes-heading">Recent changes <span class="count">${changesets.length}</span></h3>
      </div>
      <p class="history-hint">Changes to this board from everyone, newest first: the last ${MAX_CHANGESETS_PER_BOARD}, from the past 30 days at most. Revert undoes one change, unless what it changed has changed again since. Ctrl+Z and Ctrl+Shift+Z undo and redo your own.</p>
      ${
        changesets.length === 0
          ? `<div class="empty">No changes to this board yet.</div>`
          : `<table class="archive-table history-table changes-table"><thead><tr>
              <th class="col-when" scope="col">When</th>
              <th class="col-who" scope="col">Who</th>
              <th class="col-what" scope="col">What</th>
              <th class="col-actions" scope="col"></th>
            </tr></thead><tbody>${changeRows}</tbody></table>`
      }
      </section>
      <section class="history-section snapshots-section" aria-labelledby="snapshots-heading">
      <div class="archive-header">
        <h3 id="snapshots-heading">Snapshots <span class="count">${snapshots.length}</span></h3>
        <span class="spacer"></span>
        <button type="button" data-snapshot-take>Take snapshot</button>
      </div>
      <p class="history-hint">Copies of the whole database, taken at start when something changed, hourly and before deletes. Restore puts back this board only, as it was then; other boards stay as they are.</p>
      ${
        snapshotFailure
          ? `<p class="history-warning snapshot-failure" role="alert">The latest snapshot (${esc(
              (SNAPSHOT_REASONS[snapshotFailure.reason] ?? snapshotFailure.reason).toLowerCase(),
            )}, ${esc(formatTime(snapshotFailure.at))}) failed: ${esc(snapshotFailure.error ?? "")}. Check the free space in the data folder, then take one by hand.</p>`
          : ""
      }
      ${
        serverInfo?.data_dir
          ? `<p class="history-hint data-dir">Data folder: <span class="path">${esc(serverInfo.data_dir)}</span>. ${
              serverInfo.backup_dir
                ? `Daily copies in <span class="path">${esc(serverInfo.backup_dir)}</span>`
                : "No daily copies to another folder: set a backup folder in Settings, the cog at the top of the sidebar"
            }.</p>`
          : ""
      }
      ${serverInfo ? `<p class="history-hint app-version">Evelane ${esc(serverInfo.version)}</p>` : ""}
      ${
        snapshots.length === 0
          ? `<div class="empty">No snapshots of this board yet.</div>`
          : `<table class="archive-table history-table snapshots-table"><thead><tr>
              <th class="col-when" scope="col">Taken</th>
              <th class="col-reason" scope="col">Why</th>
              <th class="col-cards" scope="col">Cards</th>
              <th class="col-actions" scope="col"></th>
            </tr></thead><tbody>${rows}</tbody></table>`
      }
      </section>
    </div>
  `;
  main.querySelector<HTMLButtonElement>("[data-snapshot-take]")!.addEventListener("click", () => void takeSnapshot());
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-snapshot-restore]")) {
    b.addEventListener("click", () => void restoreSnapshot(snapshots.find((s) => s.id === b.dataset.snapshotRestore)!));
  }
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-revert]")) {
    b.addEventListener("click", () => void revertFromHistory(Number(b.dataset.revert)));
  }
}

// Revert from the History panel; the toast offers to revert the revert.
async function revertFromHistory(id: number) {
  if (!current) return;
  const boardId = current.board.id;
  let done: Changeset;
  try {
    done = await revertChange(id);
  } catch (e) {
    showToast(e instanceof Error ? e.message : String(e));
    await loadBoard(boardId);
    return;
  }
  await loadBoard(boardId);
  showToast(done.summary, undoChange(done.id, boardId));
  // The row's button is gone: keep the keyboard in the list.
  if (document.activeElement === document.body) $("#board-content").querySelector<HTMLElement>("[data-revert]")?.focus();
}

// ---------- Undo and redo ----------
// Ctrl+Z and Ctrl+Shift+Z (or Ctrl+Y) undo and redo the user's own changes on
// the open board, one changeset at a time, on the server (so they work across
// reloads). Inside a text field the field's own undo wins.

let undoing = false;

async function undoRedo(action: "undo" | "redo") {
  if (!current || undoing) return;
  undoing = true;
  const boardId = current.board.id;
  try {
    await flushDrawer();
    const r = await send(`/api/boards/${boardId}/${action}`, { method: "POST" });
    if (!r.ok) {
      showToast(await r.text());
      return;
    }
    showToast(((await r.json()) as { changeset: Changeset }).changeset.summary);
  } finally {
    undoing = false;
    if (current?.board.id === boardId) await loadBoard(boardId);
  }
}

function undoKey(e: KeyboardEvent): "undo" | "redo" | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (key === "z") return e.shiftKey ? "redo" : "undo";
  if (key === "y" && !e.shiftKey) return "redo";
  return null;
}

async function toggleHistoryView() {
  if (!current) return;
  if (view === "archive" && drawer?.archived) await closeDrawer();
  view = view === "history" ? "board" : "history";
  await loadBoard(current.board.id);
}

async function takeSnapshot() {
  if (!current) return;
  try {
    await api("/api/snapshots", { method: "POST" });
  } catch {
    showToast("The snapshot could not be taken.");
  }
  await loadBoard(current.board.id);
}

// No confirm: the server snapshots the present first, and the toast's Undo
// restores that.
async function restoreSnapshot(snap: Snapshot) {
  if (!current) return;
  const boardId = current.board.id;
  const restore = (id: string) =>
    api<{ snapshot: Snapshot }>(`/api/snapshots/${encodeURIComponent(id)}/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ board_id: boardId }),
    });
  let undoTo: Snapshot;
  try {
    undoTo = (await restore(snap.id)).snapshot;
  } catch {
    showToast("The board could not be restored.");
    await loadBoard(boardId);
    return;
  }
  await loadBoard(boardId);
  showToast(`Board restored to ${formatTime(snap.created_at)}`, async () => {
    try {
      await restore(undoTo.id);
    } catch {
      showToast("Undo failed. Restore the snapshot taken before the restore.");
    }
    if (current?.board.id === boardId) await loadBoard(boardId); // else the feed redraws it
  });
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

// The card's own archive button. No confirm: the toast offers Undo.
async function archiveFromCard(card: Card) {
  if (drawer?.cardId === card.id) {
    await flushDrawer();
    dropDrawer();
  }
  await archiveWithUndo(card.id, card.number, card.board_id);
}

async function archiveWithUndo(cardId: number, number: number, boardId: number) {
  const changeset = await write(`/api/cards/${cardId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archived: true }),
  });
  await loadBoard(boardId);
  showToast(`Card #${number} archived`, undoChange(changeset, boardId));
}

// Archives every card matching the tag and/or column, then offers Undo.
async function bulkArchive(body: { tag_id?: number; column_id?: string }) {
  if (!current) return;
  await flushDrawer();
  const boardId = current.board.id;
  const r = await send(`/api/boards/${boardId}/archive`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new ServerError(await r.text());
  const { ids } = (await r.json()) as { ids: number[] };
  const changeset = r.headers.get("X-Evelane-Changeset");
  await loadBoard(boardId);
  if (ids.length === 0) return;
  showToast(`Archived ${plural(ids.length)}`, undoChange(changeset ? Number(changeset) : null, boardId));
}

// Bulk archives: from a tag's popover, or a column's archive button. No
// confirm: the toast offers Undo.
async function archiveByTag(tagId: number) {
  closePopover({ focusAnchor: true });
  await bulkArchive({ tag_id: tagId });
}

async function archiveColumnCards(colId: string) {
  closePopover();
  await bulkArchive({ column_id: colId });
  // The archive button is gone with the cards: keep the keyboard in the column.
  if (document.activeElement === document.body) {
    document.querySelector<HTMLElement>(`[data-add="${CSS.escape(colId)}"]`)?.focus();
  }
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

function removePref(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    // storage unavailable: nothing was saved
  }
}

function setPref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable (private mode, quota): preferences just don't persist
  }
}

// Theme: follow the system (nothing saved), or a saved "light" or "dark".
// The page's head script applies it before the first paint; this keeps
// <html data-theme> and the toolbar button in step after that.
const PREF_THEME = "evelane.theme";
type ThemeChoice = "system" | "light" | "dark";
const THEME_ORDER: ThemeChoice[] = ["system", "light", "dark"];
const THEME_LABEL: Record<ThemeChoice, string> = { system: "System", light: "Light", dark: "Dark" };
const THEME_ICON: Record<ThemeChoice, string> = {
  system: '<rect width="20" height="14" x="2" y="3" rx="2" /><path d="M8 21h8M12 17v4" />',
  light:
    '<circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />',
  dark: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />',
};
const systemLight = matchMedia("(prefers-color-scheme: light)");

function themeChoice(): ThemeChoice {
  const saved = getPref(PREF_THEME);
  return saved === "light" || saved === "dark" ? saved : "system";
}

function applyTheme() {
  const choice = themeChoice();
  const light = choice === "light" || (choice === "system" && systemLight.matches);
  document.documentElement.dataset.theme = light ? "light" : "dark";
  const next = THEME_ORDER[(THEME_ORDER.indexOf(choice) + 1) % THEME_ORDER.length]!;
  const button = $("#theme-toggle");
  const label = `Theme: ${THEME_LABEL[choice]}. Switch to ${THEME_LABEL[next]}`;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.dataset.theme = choice;
  button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${THEME_ICON[choice]}</svg>`;
}

function cycleTheme() {
  const next = THEME_ORDER[(THEME_ORDER.indexOf(themeChoice()) + 1) % THEME_ORDER.length]!;
  if (next === "system") removePref(PREF_THEME);
  else setPref(PREF_THEME, next);
  applyTheme();
}

// Returns whether the board was redrawn (an `ifChanged` load may skip it).
async function loadBoard(id: number, opts: { ifChanged?: boolean } = {}): Promise<boolean> {
  if (drawer && current && current.board.id !== id) {
    await flushDrawer();
    dropDrawer();
  }
  if (current?.board.id !== id) {
    closePopover({ cancel: true }); // column ids repeat across boards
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
  const createdBy = data.filters.created_by;
  const createdIds = createdBy
    ? (await api<{ id: number }[]>(`/api/boards/${id}/cards?created_by=${encodeURIComponent(createdBy)}`)).map((c) => c.id)
    : null;
  const archived = view === "archive" ? await api<Card[]>(`/api/boards/${id}/archived`) : [];
  const listed =
    view === "history"
      ? await api<{ snapshots: Snapshot[]; last_attempt: SnapshotAttempt | null }>("/api/snapshots")
      : { snapshots: [], last_attempt: null };
  const history = listed.snapshots.filter((s) => s.boards.some((b) => b.id === id));
  const failure = listed.last_attempt?.error ? listed.last_attempt : null;
  if (view === "history" && serverInfo === null) {
    const [info, { version }] = await Promise.all([
      api<{ data_dir: string | null; backup_dir: string | null }>("/api/info"),
      api<{ version: string }>("/api/version"),
    ]);
    serverInfo = { ...info, version };
  }
  const changes =
    view === "history"
      ? (await api<{ changesets: Changeset[] }>(`/api/boards/${id}/changesets?limit=${MAX_CHANGESETS_PER_BOARD}`)).changesets
      : [];
  if (seq !== loadSeq) return false;
  const snapshot = JSON.stringify([view, data, createdIds, archived, history, failure, changes]);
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
  snapshots = history;
  snapshotFailure = failure;
  changesets = changes;
  current = data;
  applyFilters(data, createdIds);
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
    popover !== null ||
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

// The board's name is a button that turns into an input to rename the board.
function renderBoardTitle(name: string, focus = false) {
  const titleEl = $("#board-title");
  focus ||= titleEl.contains(document.activeElement); // a redraw keeps the focus
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "board-title-button";
  btn.title = "Rename board";
  btn.textContent = name;
  titleEl.replaceChildren(btn);
  if (focus) btn.focus();
}

function editBoardTitle(board: Board) {
  const titleEl = $("#board-title");
  if (titleEl.querySelector(".rename-input")) return;
  // Back to the button, keeping keyboard focus on it when the input had it.
  const restore = (name: string) => renderBoardTitle(name);
  const input = makeRenameInput(
    board.name,
    (name) => {
      restore(name);
      void renameBoard(board.id, name).catch(() => restore(board.name));
    },
    () => restore(board.name),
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

// ---------- Columns in place ----------

function patchColumn(colId: string, body: { title?: string; color?: string }): Promise<Response> {
  return send(`/api/boards/${current!.board.id}/columns/${encodeURIComponent(colId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Click on a column's title: it becomes an input. Enter or leaving saves,
// Escape cancels.
function renameColumnInPlace(col: Column, titleEl: HTMLElement) {
  const header = titleEl.closest<HTMLElement>(".column-header");
  if (header) header.draggable = false; // lets the mouse select text in the input
  const restore = () => {
    if (current) renderBoard();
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
  if (!current) return;
  const boardId = current.board.id;
  const r = await patchColumn(col.id, { title });
  if (r.status === 409) showToast(`Column "${title}" already exists on this board.`);
  else if (!r.ok) showToast(`Could not rename the column: ${await r.text()}`);
  else await loadBoard(boardId);
}

async function setColumnColor(colId: string, color: string) {
  if (!current) return;
  const boardId = current.board.id;
  const r = await patchColumn(colId, { color });
  if (!r.ok) showToast(`Could not change the color: ${await r.text()}`);
  await loadBoard(boardId);
}

// The + at the end of the columns row: a new column appears there with its
// name input. Enter or leaving creates it, Escape or an empty name drops it.
// Its color comes from the server's palette and can be changed afterwards.
function startNewColumn(initial = "") {
  const container = document.querySelector<HTMLElement>(".columns");
  if (!container || !current) return;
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
  if (!current) return;
  const boardId = current.board.id;
  const r = await send(`/api/boards/${boardId}/columns`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
  if (!r.ok) {
    showToast(r.status === 409 ? `Column "${title}" already exists on this board.` : `Could not create the column: ${await r.text()}`);
    placeholder.remove();
    if (current?.board.id === boardId) startNewColumn(title); // keep what was typed
    return;
  }
  await loadBoard(boardId);
}

async function deleteColumn(col: Column) {
  if (!current) return;
  if (current.cards.some((c) => c.column_id === col.id)) {
    showToast(`Column "${col.title}" has cards: move or archive them first.`);
    return;
  }
  // No confirm: the toast offers Undo.
  const boardId = current.board.id;
  let changeset: number | null;
  try {
    changeset = await write(`/api/boards/${boardId}/columns/${col.id}`, { method: "DELETE" });
  } catch (e) {
    showToast(`Could not delete the column: ${e instanceof Error ? e.message : e}`);
    await loadBoard(boardId);
    return;
  }
  await loadBoard(boardId);
  showToast(`Column "${col.title}" deleted`, undoChange(changeset, boardId));
}

// No confirm: the toast offers Undo, which brings the card back with its log.
async function deleteCard(card: Card) {
  const changeset = await write(`/api/cards/${card.id}`, { method: "DELETE" });
  if (drawer?.cardId === card.id) dropDrawer();
  await loadBoard(card.board_id);
  showToast(`Card #${card.number} deleted`, undoChange(changeset, card.board_id));
}

// ---------- Tags in place ----------

function patchTag(id: number, body: { name?: string; color?: string }): Promise<Response> {
  return send(`/api/tags/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// True once the tag is renamed.
async function renameTag(id: number, name: string): Promise<boolean> {
  if (!current) return false;
  const boardId = current.board.id;
  const r = await patchTag(id, { name });
  if (r.status === 409) showToast(`Tag "${name}" already exists on this board.`);
  else if (!r.ok) showToast(`Could not rename the tag: ${await r.text()}`);
  if (current?.board.id === boardId) await loadBoard(boardId);
  return r.ok;
}

async function setTagColor(id: number, color: string) {
  if (!current) return;
  const boardId = current.board.id;
  const r = await patchTag(id, { color });
  if (!r.ok) showToast(`Could not change the color: ${await r.text()}`);
  await loadBoard(boardId);
}

// No confirm: the toast offers Undo, which puts the tag back on its cards.
async function deleteTag(id: number) {
  const tag = current?.tags.find((t) => t.id === id);
  if (!tag || !current) return;
  const boardId = current.board.id;
  // A name typed for a tag about to go is dropped; focus goes back to ⋯ (or the column, once ⋯ is gone).
  closePopover({ cancel: true, focusAnchor: true });
  const changeset = await write(`/api/tags/${id}`, { method: "DELETE" });
  filterWith.delete(id);
  filterWithout.delete(id);
  await loadBoard(boardId);
  showToast(`Tag "${tag.name}" deleted`, undoChange(changeset, boardId));
}

// ---------- Popover ----------
// A small panel anchored to the control that opened it: a column's color, or
// a tag's name, color and actions. Not a window: no backdrop, a
// press outside or Escape closes it, and the board stays as it is.

// "move" is the drawer's column picker: id is the open card's id, 0 for a new card.
// "settings" is the app's settings, from the cog in the sidebar header (id is always 0).
type PopoverTarget =
  | { kind: "tag"; id: number }
  | { kind: "column"; id: string }
  | { kind: "move"; id: number }
  | { kind: "settings"; id: 0 };
let popover: PopoverTarget | null = null;
// Saves the tag name typed in the popover, if it changed; set while it is open.
let popoverCommit: (() => void) | null = null;
// The press that closed the popover only closes it (see the drawer's click-outside).
let pressClosedPopover = false;

const COLOR_NAMES = new Map(Object.entries(PALETTE).map(([name, hex]) => [hex, name]));

function samePopover(a: PopoverTarget | null, b: PopoverTarget): boolean {
  return a !== null && a.kind === b.kind && a.id === b.id;
}

function popoverAnchor(t: PopoverTarget): HTMLElement | null {
  if (t.kind === "move") return drawer && (drawer.cardId ?? 0) === t.id ? $("#drawer-column") : null;
  if (t.kind === "settings") return $("#settings-toggle");
  const sel = t.kind === "tag" ? `[data-tag-edit="${t.id}"]` : `[data-col-color="${CSS.escape(t.id)}"]`;
  return document.querySelector<HTMLElement>(sel);
}

function togglePopover(t: PopoverTarget) {
  if (samePopover(popover, t)) closePopover();
  else openPopover(t);
}

function openPopover(t: PopoverTarget) {
  closePopover();
  popover = t;
  if (!renderPopover()) return;
  show($("#popover"));
  positionPopover();
  popoverAnchor(t)?.setAttribute("aria-expanded", "true");
  const el = $("#popover");
  (el.querySelector<HTMLElement>("input") ?? el.querySelector<HTMLElement>(".selected") ?? el.querySelector<HTMLElement>("button"))?.focus();
}

// `focusAnchor` puts the focus back where the popover came from (Escape).
function closePopover(opts: { focusAnchor?: boolean; cancel?: boolean } = {}) {
  if (!popover) return;
  const anchor = popoverAnchor(popover);
  const commit = popoverCommit;
  popover = null;
  popoverCommit = null;
  if (!opts.cancel) commit?.();
  const el = $("#popover");
  hide(el);
  el.innerHTML = "";
  anchor?.setAttribute("aria-expanded", "false");
  if (opts.focusAnchor) anchor?.focus();
}

// After a redraw: follow the new anchor, or close if it is gone.
function syncPopover() {
  if (!popover) return;
  if (!popoverAnchor(popover)) return closePopover({ cancel: true });
  popoverAnchor(popover)!.setAttribute("aria-expanded", "true");
  if (renderPopover()) positionPopover();
}

function swatches(colors: string[], selected: string, label: string, pick: (color: string) => void): HTMLElement {
  const box = document.createElement("div");
  box.className = "popover-swatches";
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", label);
  for (const color of colors) {
    const sw = document.createElement("button");
    sw.type = "button";
    const isSelected = color.toLowerCase() === selected.toLowerCase();
    sw.className = "swatch" + (isSelected ? " selected" : "");
    sw.style.background = color;
    sw.title = COLOR_NAMES.get(color) ?? color;
    sw.setAttribute("aria-label", sw.title);
    sw.setAttribute("aria-pressed", String(isSelected));
    sw.addEventListener("click", () => pick(color));
    box.appendChild(sw);
  }
  return box;
}

function popoverButton(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  if (cls) b.className = cls;
  b.addEventListener("click", onClick);
  return b;
}

// Builds the popover's content from the current data; false if its tag or
// column is gone. A tag name being typed survives the rebuild.
function renderPopover(): boolean {
  const t = popover;
  if (t?.kind === "settings") {
    renderSettingsPopover($("#popover"));
    return true;
  }
  if (!t || !current) return false;
  const el = $("#popover");
  const oldInput = el.querySelector<HTMLInputElement>(".popover-name");
  const nameFocused = oldInput !== null && document.activeElement === oldInput;
  const draft = oldInput && t.kind === "tag" && oldInput.dataset.tag === String(t.id) ? oldInput.value : null;
  const active = document.activeElement as HTMLElement | null;
  const focusedColor = active?.closest("#popover .swatch") ? active.title : null;
  // Any other button keeps focus across the rebuild too (Move left twice).
  const focusedButton = active?.closest("#popover") && active.matches("button:not(.swatch)") ? active.textContent : null;
  el.innerHTML = "";
  if (t.kind === "tag") {
    const tag = current.tags.find((x) => x.id === t.id);
    if (!tag) {
      closePopover({ cancel: true });
      return false;
    }
    el.setAttribute("aria-label", `Tag ${tag.name}`);
    const name = document.createElement("input");
    name.className = "popover-name";
    name.setAttribute("aria-label", "Tag name");
    name.value = draft ?? tag.name;
    name.dataset.tag = String(tag.id);
    const tagId = tag.id;
    let saving = false;
    // Enter or leaving the popover saves the name; Escape drops it.
    const commit = () => {
      const value = name.value.trim();
      const saved = current?.tags.find((x) => x.id === tagId)?.name;
      if (saving || !value || value === saved) return;
      saving = true;
      void renameTag(tagId, value).finally(() => (saving = false));
    };
    popoverCommit = commit;
    name.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        closePopover({ focusAnchor: true, cancel: true });
      }
    });
    el.appendChild(name);
    el.appendChild(swatches(TAG_PALETTE, tag.color, "Tag color", (color) => void setTagColor(tagId, color)));
    const actions = document.createElement("div");
    actions.className = "popover-actions";
    if (tag.count > 0) actions.appendChild(popoverButton(`Archive ${plural(tag.count)}`, () => void archiveByTag(tagId)));
    actions.appendChild(popoverButton("Delete tag", () => void deleteTag(tagId), "danger"));
    el.appendChild(actions);
    if (nameFocused) name.focus();
  } else if (t.kind === "column") {
    const col = current.columns.find((x) => x.id === t.id);
    if (!col) {
      closePopover({ cancel: true });
      return false;
    }
    popoverCommit = null;
    el.setAttribute("aria-label", `Column ${col.title}`);
    const colId = col.id;
    el.appendChild(swatches(COLUMN_PALETTE, col.color, "Column color", (color) => void setColumnColor(colId, color)));
    // Moving without dragging, for touch screens (the keyboard has Alt+arrows).
    const index = current.columns.indexOf(col);
    const actions = document.createElement("div");
    actions.className = "popover-actions";
    const left = popoverButton("← Move left", () => void moveColumn(colId, index - 1));
    left.disabled = index === 0;
    const right = popoverButton("Move right →", () => void moveColumn(colId, index + 1));
    right.disabled = index === current.columns.length - 1;
    actions.append(left, right);
    el.appendChild(actions);
  } else {
    if (!drawer) {
      closePopover({ cancel: true });
      return false;
    }
    popoverCommit = null;
    renderMovePopover(el, drawer);
  }
  if (focusedColor) el.querySelector<HTMLElement>(`.swatch[title="${CSS.escape(focusedColor)}"]`)?.focus();
  if (focusedButton !== null) {
    // The same button, or, if it is now disabled (an edge), another one in its
    // row, or the popover itself: focus never drops out and closes it.
    const buttons = [...el.querySelectorAll<HTMLButtonElement>("button:not(.swatch)")];
    const same = buttons.find((b) => b.textContent === focusedButton);
    const row = same?.parentElement ?? null;
    const fallback = [...(row?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) => !b.disabled);
    (same && !same.disabled ? same : fallback ?? el).focus();
  }
  return true;
}

// The app's settings, saved as they are entered: Enter or leaving a field
// saves it, Escape drops what was typed. A refused value stays in its field
// with the server's reason under it.
let settingsError: string | null = null;
// Set after a save: the next render shows the saved values, not what was typed.
let settingsSaved = false;

function renderSettingsPopover(el: HTMLElement) {
  const drafts = new Map<string, string>();
  if (!settingsSaved) {
    for (const input of el.querySelectorAll<HTMLInputElement>(".settings input")) drafts.set(input.id, input.value);
  }
  settingsSaved = false;
  const focusedId = (document.activeElement as HTMLElement | null)?.closest("#popover") ? document.activeElement!.id : "";
  el.innerHTML = "";
  el.setAttribute("aria-label", "Settings");
  const box = document.createElement("div");
  box.className = "settings";
  box.innerHTML = `
    <h3 class="settings-title">Settings</h3>
    <label class="settings-field">
      <span class="section-label">Your name</span>
      <input id="settings-name" class="popover-name" maxlength="100" autocomplete="off" spellcheck="false" aria-describedby="settings-name-hint" />
    </label>
    <p id="settings-name-hint" class="hint">How the log and History name you, and the person agents act for. Earlier entries keep the name they had.</p>
    <label class="settings-field">
      <span class="section-label">Backup folder</span>
      <input id="settings-backup" class="popover-name" placeholder="None" autocomplete="off" spellcheck="false" aria-describedby="settings-backup-hint settings-error" />
    </label>
    <p id="settings-backup-hint" class="hint">Another disk, a NAS or a synced folder, as a full path: it gets a copy of the latest snapshot of each day, kept for 30 days. Empty for none.</p>
    <p id="settings-error" class="settings-error" role="alert">${settingsError ? esc(settingsError) : ""}</p>`;
  el.appendChild(box);
  const name = box.querySelector<HTMLInputElement>("#settings-name")!;
  const folder = box.querySelector<HTMLInputElement>("#settings-backup")!;
  name.value = drafts.get(name.id) ?? settings?.person_name ?? "";
  folder.value = drafts.get(folder.id) ?? settings?.backup_dir ?? "";
  let saving = false;
  const commit = () => {
    if (saving || !settings) return;
    const changes: Partial<Settings> = {};
    const typedName = name.value.trim();
    if (typedName && typedName !== settings.person_name) changes.person_name = typedName;
    const typedFolder = folder.value.trim() || null;
    if (typedFolder !== settings.backup_dir) changes.backup_dir = typedFolder;
    if (Object.keys(changes).length === 0) return;
    saving = true;
    void saveSettings(changes).finally(() => (saving = false));
  };
  popoverCommit = commit;
  for (const input of [name, folder]) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        settingsError = null;
        closePopover({ focusAnchor: true, cancel: true });
      }
    });
  }
  if (focusedId) box.querySelector<HTMLElement>(`#${CSS.escape(focusedId)}`)?.focus();
}

async function loadSettings() {
  settings = await api<Settings>("/api/settings");
}

async function saveSettings(changes: Partial<Settings>) {
  try {
    settings = await api<Settings>("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(changes),
    });
  } catch (e) {
    if (!(e instanceof ServerError)) throw e;
    settingsError = e.message;
    if (popover?.kind === "settings") renderPopover();
    else showToast(e.message);
    return;
  }
  settingsError = null;
  if (serverInfo) serverInfo.backup_dir = settings.backup_dir;
  if (popover?.kind === "settings") {
    settingsSaved = true;
    renderPopover();
  }
  if (view === "history" && current) renderHistory();
  showToast(
    "backup_dir" in changes
      ? settings.backup_dir
        ? "Backup folder set: the latest snapshot was copied there"
        : "Backup folder turned off"
      : "Settings saved",
  );
}

// The drawer's column picker: pick a column to move the card there (to its
// end), or move it to the top or bottom of its column. For a new card it
// picks the column the card will be created in.
function renderMovePopover(el: HTMLElement, state: DrawerState) {
  const isEdit = state.mode === "edit";
  el.setAttribute("aria-label", isEdit ? "Move card" : "Column for the new card");
  const list = document.createElement("div");
  list.className = "popover-columns";
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "Columns");
  for (const col of current!.columns) {
    const here = col.id === state.column;
    const b = popoverButton(col.title, () => void pickDrawerColumn(col.id), "popover-column");
    b.style.setProperty("--col-color", safeColor(col.color));
    b.setAttribute("aria-pressed", String(here));
    if (here) b.classList.add("selected");
    list.appendChild(b);
  }
  el.appendChild(list);
  if (isEdit) {
    const inColumn = current!.cards.filter((c) => c.column_id === state.column);
    const at = inColumn.findIndex((c) => c.id === state.cardId);
    const actions = document.createElement("div");
    actions.className = "popover-actions";
    const top = popoverButton("Move to top", () => void moveDrawerCard(state.column, 0));
    top.disabled = at <= 0;
    const bottom = popoverButton("Move to bottom", () => void moveDrawerCard(state.column));
    bottom.disabled = at === inColumn.length - 1;
    actions.append(top, bottom);
    el.appendChild(actions);
  }
}

async function pickDrawerColumn(columnId: string) {
  if (!drawer) return;
  if (drawer.mode === "create") {
    drawer.column = columnId;
    closePopover({ focusAnchor: true });
    renderDrawerChrome();
    return;
  }
  if (columnId === drawer.column) return closePopover({ focusAnchor: true });
  await moveDrawerCard(columnId);
}

async function moveDrawerCard(columnId: string, position?: number) {
  const card = drawer?.cardId ? findCard(drawer.cardId) : undefined;
  closePopover({ focusAnchor: true });
  if (card) await moveCard(card, columnId, position);
}

// Keyboard moves run one after another, each from the board as the previous
// one left it, so quick presses all count. A held key can't run far ahead.
let keyMoves: Promise<void> = Promise.resolve();
let keyMovesPending = 0;
const KEY_MOVES_MAX = 3;

function queueKeyMove(move: () => Promise<void> | undefined) {
  if (keyMovesPending >= KEY_MOVES_MAX) return;
  keyMovesPending++;
  keyMoves = keyMoves
    .then(move)
    // The board reloads either way (moveCard, moveColumn): it shows the truth.
    .catch((err: unknown) => showToast(`Could not move: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => keyMovesPending--);
}

// Alt+arrows on a focused card: left and right move it to the neighbouring
// column, at the place it has among the cards shown (with a filter on, the
// target column's hidden cards count too); up and down past the previous or
// next card shown.
// At an edge the key does nothing.
function keyMoveCard(cardId: number, key: string) {
  queueKeyMove(() => {
    const card = current?.cards.find((c) => c.id === cardId);
    if (!current || !card) return;
    const others = (columnId: string) => current!.cards.filter((c) => c.column_id === columnId && c.id !== card.id);
    const shown = [...document.querySelectorAll<HTMLElement>(`[data-dropzone="${CSS.escape(card.column_id)}"] [data-card]`)]
      .map((el) => Number(el.dataset.card));
    const k = shown.indexOf(card.id);
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const ci = current.columns.findIndex((c) => c.id === card.column_id);
      const target = current.columns[ci + (key === "ArrowLeft" ? -1 : 1)];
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
function keyMoveColumn(colId: string, key: "ArrowLeft" | "ArrowRight") {
  queueKeyMove(() => {
    if (!current) return;
    const index = current.columns.findIndex((c) => c.id === colId) + (key === "ArrowLeft" ? -1 : 1);
    if (index < 0 || index >= current.columns.length) return;
    return moveColumn(colId, index);
  });
}

// Below its anchor, or above when there is no room; always inside the window.
function positionPopover() {
  if (!popover) return;
  const anchor = popoverAnchor(popover);
  if (!anchor) return;
  const el = $("#popover");
  const a = anchor.getBoundingClientRect();
  const gap = parseFloat(getComputedStyle(document.documentElement).fontSize) / 2;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const left = Math.max(gap, Math.min(a.left, innerWidth - w - gap));
  let top = a.bottom + gap / 2;
  if (top + h > innerHeight - gap && a.top - h - gap / 2 >= gap) top = a.top - h - gap / 2;
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

// Opened from the keyboard (focus: true), the drawer takes focus, and Esc
// gives it back to what opened it: the card, the archive row or the column's +.
let drawerOpener: string | null = null;

async function openDrawer(target: { card: Card } | { column: string }, opts: { focus?: boolean } = {}) {
  await flushDrawer();
  drawerOpener = focusedBoardControl();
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
  renderBoard(); // highlight the open card
  if (!isEdit || opts.focus) $<HTMLTextAreaElement>("#card-title").focus();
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
  // An archived card can't move until it is restored.
  (colEl as HTMLButtonElement).disabled = archived;
  colEl.title = archived ? "Restore the card to move it" : isEdit ? "Move to another column" : "Column for the new card";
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
    if (ids.length >= MAX_TAGS_PER_CARD) {
      showToast(`A card can have at most ${MAX_TAGS_PER_CARD} tags.`);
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

// The picker: every board tag, toggled on click. Archived tags show only
// when the card has them or the search names them, so their names stay
// findable (a new tag can't reuse one).
function renderTagChips() {
  if (!drawer || !current) return;
  const query = $<HTMLInputElement>("#tag-search").value.trim().toLowerCase();
  const box = $("#tag-chips");
  box.innerHTML = "";
  const tags = current.tags.filter((t) =>
    query ? t.name.toLowerCase().includes(query) : !t.archived || drawer!.tagIds.includes(t.id),
  );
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
    sw.title = COLOR_NAMES.get(color) ?? color;
    sw.setAttribute("aria-label", sw.title);
    sw.setAttribute("aria-pressed", String(drawer.newTagColor === color));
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
  if (!r.ok) {
    showToast(r.status === 409 ? `Tag "${name}" already exists on this board.` : `Could not create the tag: ${await r.text()}`);
    return;
  }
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
    showToast(`Could not save the entry: ${e instanceof Error ? e.message : e}`);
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
    showToast(`Could not add the entry: ${e instanceof Error ? e.message : e}`);
    return;
  }
  if (drawer?.cardId !== cardId) return;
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
    if (drawer?.cardId === ev.card_id) await loadLog();
  });
}

async function closeDrawer(opts: { refocus?: boolean } = {}) {
  if (!drawer) return;
  if (popover?.kind === "move") closePopover({ cancel: true });
  await flushDrawer();
  drawer = null;
  const hadFocus = $("#drawer").contains(document.activeElement);
  hide($("#drawer"));
  if (opts.refocus && hadFocus && drawerOpener) document.querySelector<HTMLElement>(drawerOpener)?.focus();
  // Only the open card's highlight changes. No full redraw: it would drop
  // inline editing started by the same click (renaming the board).
  for (const el of document.querySelectorAll(".card.open, .archive-row.open")) el.classList.remove("open");
}

// Close without saving: the card is gone (deleted, split, or another board).
function dropDrawer() {
  if (popover?.kind === "move") closePopover({ cancel: true });
  if (notesTimer) clearTimeout(notesTimer);
  notesTimer = null;
  drawer = null;
  hide($("#drawer"));
}

async function deleteFromDrawer() {
  if (!drawer || drawer.mode !== "edit" || !current) return;
  const card = findCard(drawer.cardId!);
  if (!card) return;
  await deleteCard(card);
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
  $<HTMLInputElement>("#split-delete").checked = false;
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

// The one window left besides split: confirming a board's deletion, the one
// delete whose Undo goes when the toast does (the board leaves the screen). Both
// share the layout: a title, a line of text, then Cancel and the action.
function confirmDialog(title: string, message: string, confirmLabel = "Delete"): Promise<boolean> {
  return new Promise((resolve) => {
    dialogResolve = resolve;
    dialogReturnFocus = document.activeElement as HTMLElement | null;
    $("#dialog-title").textContent = title;
    $("#dialog-message").textContent = message;
    const actions = $("#dialog-actions");
    actions.innerHTML = "";
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    const cancel = popoverButton("Cancel", () => closeDialog(false));
    const confirm = popoverButton(confirmLabel, () => closeDialog(true), "danger");
    actions.append(spacer, cancel, confirm);
    show($("#dialog"));
    cancel.focus(); // the safe choice is the default
  });
}

function closeDialog(value: boolean) {
  hide($("#dialog"));
  const focus = dialogReturnFocus;
  dialogReturnFocus = null;
  if (focus?.isConnected) focus.focus();
  if (dialogResolve) {
    const r = dialogResolve;
    dialogResolve = null;
    r(value);
  }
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
    const card = current?.cards.find((c) => c.id === drawer?.cardId);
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
  $("#drawer-column").addEventListener("click", () => {
    if (drawer) togglePopover({ kind: "move", id: drawer.cardId ?? 0 });
  });
  $("#theme-toggle").addEventListener("click", cycleTheme);
  systemLight.addEventListener("change", applyTheme);
  // A choice made in another tab applies here too.
  window.addEventListener("storage", (e) => {
    if (e.key === PREF_THEME || e.key === null) applyTheme();
  });

  $("#sidebar-toggle").addEventListener("click", () => {
    setSidebarOpen($("#sidebar").classList.contains("collapsed"));
  });
  $("#settings-toggle").addEventListener("click", () => {
    if (popover?.kind !== "settings") settingsError = null; // a fresh start
    togglePopover({ kind: "settings", id: 0 });
  });

  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!overlaySidebarOpen() || (e.target as Element).closest("#sidebar, #sidebar-toggle, #popover")) return;
      closeOverlaySidebar();
      swallowNextClick();
    },
    true,
  );

  $("#board-title").addEventListener("click", () => {
    if (current) editBoardTitle(current.board);
  });

  const form = $("#new-board-form");
  $<HTMLInputElement>("#new-board-name").addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    const input = e.target as HTMLInputElement;
    input.value = "";
    input.blur();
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
    await refreshBoards();
    renderSidebar();
    await loadBoard(board.id);
  });

  wireDrawer();

  $("#tag-search").addEventListener("input", () => renderTagChips());

  $("#split-cancel").addEventListener("click", closeSplit);
  $("#split-confirm").addEventListener("click", () => void confirmSplit());
  // Enter splits; in the task list, where Enter starts a new task, Ctrl+Enter.
  $("#split-modal").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    const t = e.target as HTMLElement;
    if (t.tagName === "BUTTON" || t.tagName === "SELECT") return; // they act on Enter themselves
    if (t.tagName === "TEXTAREA" && !e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    void confirmSplit();
  });

  $("#archive-toggle").addEventListener("click", () => void toggleArchiveView());
  $("#history-toggle").addEventListener("click", () => void toggleHistoryView());
  $("#toast-undo").addEventListener("click", async () => {
    const undo = toastUndo;
    hideToast();
    if (!undo) return;
    try {
      await undo();
    } catch (e) {
      showToast(`Undo failed: ${e instanceof Error ? e.message : e}`);
      if (current) await loadBoard(current.board.id);
    }
  });
  $("#split-modal").addEventListener("click", (e) => {
    if (e.target === $("#split-modal")) closeSplit();
  });
  // The popover closes on a press outside it (its own button toggles it), and
  // follows its anchor when the board scrolls or the window resizes.
  document.addEventListener(
    "pointerdown",
    (e) => {
      const target = e.target as Element;
      pressClosedPopover = false;
      if (!popover || target.closest("#popover, .modal")) return;
      const anchor = popoverAnchor(popover);
      if (anchor && anchor.contains(target)) return;
      closePopover();
      pressClosedPopover = true;
    },
    true,
  );
  // Tabbing out of the popover closes it, saving a typed name.
  $("#popover").addEventListener("focusout", () => {
    // Checked once focus has settled: a rebuild puts it back inside, and
    // tabbing past the last control leaves it on the page (no relatedTarget).
    setTimeout(() => {
      if (!popover) return;
      const now = document.activeElement;
      if (now?.closest("#popover") || popoverAnchor(popover)?.contains(now)) return;
      closePopover();
    });
  });
  document.addEventListener("scroll", () => positionPopover(), true);
  window.addEventListener("resize", () => positionPopover());
  $("#dialog").addEventListener("click", (e) => {
    if (e.target === $("#dialog")) closeDialog(false);
  });

  const searchInput = $<HTMLInputElement>("#board-search");
  // Redraw once typing pauses: a full redraw per keystroke is slow on big boards.
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  searchInput.addEventListener("input", () => {
    search = searchInput.value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      renderBoard();
    }, SEARCH_DEBOUNCE_MS);
  });
  // Escape clears the search first, then leaves the box; it never reaches the
  // drawer or a modal while the box has focus.
  searchInput.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    if (searchInput.value) {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = null;
      setSearch("");
      renderBoard();
    } else {
      searchInput.blur();
    }
  });
  document.addEventListener("keydown", (e) => {
    const action = undoKey(e);
    if (!action || !current) return;
    const el = document.activeElement as HTMLElement | null;
    if (el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))) return;
    if (document.querySelector(".modal:not(.hidden)")) return;
    e.preventDefault();
    void undoRedo(action);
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
    if (!drawer || !pressedOutside || pressClosedPopover || e.detail === 0) return;
    // The path, not the target's ancestors: the click may have removed its
    // target (a popover rebuilt or closed by its own button).
    const keep = "#drawer, .card, .archive-table, [data-add], .modal, #popover, #toast, #board-search-box, #sidebar";
    if (e.composedPath().some((n) => n instanceof Element && n.matches(keep))) return;
    // The click opened a window or a popover: it sits above the drawer, which stays.
    if (document.querySelector(".modal:not(.hidden)") || popover) return;
    if (drawer.mode === "create" && $<HTMLTextAreaElement>("#card-title").value.trim()) return;
    void closeDrawer();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    // The settings popover sits above the phone's sidebar it opened from.
    if (popover?.kind === "settings") closePopover({ focusAnchor: true, cancel: true });
    else if (overlaySidebarOpen()) closeOverlaySidebar();
    else if (!$("#dialog").classList.contains("hidden")) closeDialog(false);
    else if (splitCard) closeSplit();
    else if (popover) closePopover({ focusAnchor: true, cancel: true });
    else if (drawer) void closeDrawer({ refocus: true });
  });
}

// A request that failed and nobody caught: show the server's reason and redraw
// from the server, so the screen doesn't keep a change that never happened.
window.addEventListener("unhandledrejection", (e) => {
  e.preventDefault();
  const reason = e.reason;
  console.error(reason);
  if (reason instanceof ServerError && reason.message) showToast(reason.message);
  else if (reason instanceof TypeError) showToast("Can't reach the server.");
  else showToast("Something went wrong; the board was reloaded.");
  if (current) void loadBoard(current.board.id).catch(() => {});
});

async function showAppVersion() {
  try {
    const { version } = await api<{ version: string }>("/api/version");
    $("#sidebar-version").textContent = `Evelane ${version}`;
  } catch {
    // the line is decoration: leave it empty
  }
}

async function init() {
  wire();
  void showAppVersion();
  void loadSettings().catch(() => {});
  applyTheme();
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
