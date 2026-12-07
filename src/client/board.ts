import { MAX_CHANGESETS_PER_BOARD } from "../limits";
import { ServerError, api, send, undoChange, write } from "./api";
import { archiveColumnCards, archiveFromCard, renderArchive } from "./archive";
import { deleteColumn, renameColumnInPlace, startNewColumn } from "./columns";
import { columnPosition, dropIndex, endDrag, moveCard, moveGhost, wireColumnDrag } from "./dnd";
import { $, esc, hide, makeRenameInput, safeColor, show } from "./dom";
import { dropDrawer, flushDrawer, openDrawer, syncDrawer } from "./drawer/drawer";
import { applyFilters, createdBySelect, matchesSearch, resetFilters, saveFilters, searchTerms, setSearch, tagChip, toggleFilter } from "./filters";
import { renderHistory } from "./history";
import { keyMoveCard, keyMoveColumn } from "./keyboard";
import { LIVE_RETRY_MS, liveBusy, scheduleLiveRefresh } from "./live";
import { closePopover, openPopover, syncPopover, togglePopover } from "./popover";
import { PREF_BOARD, setPref } from "./prefs";
import { refreshBoards, renderSidebar } from "./sidebar";
import { state } from "./state";
import { showToast } from "./toast";
import type { Board, BoardData, Card, Changeset, Column, Snapshot, SnapshotAttempt, Tag } from "./types";

export function renderBoard() {
  const main = $("#board-content");
  const archiveToggle = $("#archive-toggle");
  const historyToggle = $("#history-toggle");
  const searchBox = $("#board-search-box");
  if (!state.current) {
    $("#board-title").textContent = "";
    hide(archiveToggle);
    hide(historyToggle);
    hide(searchBox);
    main.innerHTML = `<div class="empty">Select a board or create one.</div>`;
    syncPopover();
    return;
  }
  const { board, cards, tags } = state.current;
  if (!document.querySelector("#board-title .rename-input")) renderBoardTitle(board.name);
  show(archiveToggle);
  show(historyToggle);
  archiveToggle.textContent = state.view === "archive" ? "← Back to board" : `Archive (${state.current.archived_count})`;
  historyToggle.textContent = state.view === "history" ? "← Back to board" : "History";
  if (state.view === "history") {
    hide(searchBox); // the search narrows cards; history lists none
    renderHistory();
    syncPopover();
    return;
  }
  show(searchBox);
  if (state.view === "archive") {
    renderArchive();
    syncPopover(); // closes a column popover; a tag popover follows its archived-tag chip
    return;
  }
  const terms = searchTerms();
  const visible = cards.filter((c) => cardShown(c, terms));
  // Redraws also come from changes made elsewhere: keep the horizontal scroll,
  // and the focus on a tag's or a column's control.
  const scrollLeft = main.querySelector(".columns")?.scrollLeft ?? 0;
  const refocus = focusedBoardControl();
  main.innerHTML = `
    ${tagStripHtml()}
    <div class="columns">
      ${state.current.columns.map((col) => renderColumn(col, visible)).join("")}
      <button class="add-column" data-add-column title="Add column" aria-label="Add column">+</button>
    </div>
  `;
  main.querySelector(".columns")!.scrollLeft = scrollLeft;

  wireTagStrip();

  for (const col of state.current.columns) {
    const zone = document.querySelector<HTMLElement>(`[data-dropzone="${CSS.escape(col.id)}"]`)!;
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (state.draggingId === null) return;
      const idx = dropIndex(zone, e.clientY, state.draggingId);
      moveGhost(zone, idx);
    });
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      if (state.draggingId === null) return;
      const card = cards.find((c) => c.id === state.draggingId);
      const idx = dropIndex(zone, e.clientY, state.draggingId);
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
    const addBtn = document.querySelector<HTMLButtonElement>(`[data-add="${CSS.escape(col.id)}"]`)!;
    addBtn.addEventListener("click", () => void openDrawer({ column: col.id }));
    const titleEl = document.querySelector<HTMLElement>(`[data-col-title="${CSS.escape(col.id)}"]`)!;
    titleEl.closest<HTMLElement>(".column-header")!.addEventListener("keydown", (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !(e.target as Element).matches("button")) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      keyMoveColumn(col.id, e.key);
    });
    titleEl.addEventListener("click", () => renameColumnInPlace(col, titleEl));
    document
      .querySelector<HTMLButtonElement>(`[data-col-color="${CSS.escape(col.id)}"]`)!
      .addEventListener("click", () => togglePopover({ kind: "column", id: col.id }));
    document
      .querySelector<HTMLButtonElement>(`[data-col-archive="${CSS.escape(col.id)}"]`)
      ?.addEventListener("click", () => void archiveColumnCards(col.id));
    const delBtn = document.querySelector<HTMLButtonElement>(`[data-col-delete="${CSS.escape(col.id)}"]`);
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

  for (const el of main.querySelectorAll<HTMLElement>("[data-card]")) wireCard(el, Number(el.dataset.card));
}

// A selector for the focused control, if it is one a redraw rebuilds.
export function focusedBoardControl(): string | null {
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
  return chip ? `[data-filter="${CSS.escape(chip.dataset.filter!)}"] .tag-filter` : null;
}

function renderColumn(col: Column, cards: Card[]): string {
  const inColumn = cards.filter((c) => c.column_id === col.id);
  return `
    <div class="column" data-col="${esc(col.id)}" style="--col-color:${safeColor(col.color)}">
      <div class="column-header" draggable="true" data-col-drag="${esc(col.id)}" title="Drag to move column, or Alt+←/→ on its buttons">
        <h3>
          <button type="button" class="column-color" data-col-color="${esc(col.id)}" title="Color and position" aria-label="Color and position of ${esc(col.title)}" aria-haspopup="dialog" aria-expanded="false"></button>
          <button type="button" class="column-title" data-col-title="${esc(col.id)}" title="Rename column" aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight">${esc(col.title)}</button>
          <span class="count">${inColumn.length}</span>
          <button type="button" class="add-card" data-add="${esc(col.id)}" title="Add card" aria-label="Add card to ${esc(col.title)}">+</button>
        </h3>
        <div class="column-actions">
          ${
            state.current!.cards.some((c) => c.column_id === col.id)
              ? `<button type="button" class="column-archive" data-col-archive="${esc(col.id)}" title="Archive all cards in this column" aria-label="Archive all cards in ${esc(col.title)}">${ARCHIVE_ICON}</button>`
              : ""
          }
          <button type="button" class="column-delete" data-col-delete="${esc(col.id)}" title="Delete column" aria-label="Delete column ${esc(col.title)}">×</button>
        </div>
      </div>
      <div class="dropzone" data-dropzone="${esc(col.id)}">
        ${inColumn.map(renderCard).join("")}
      </div>
    </div>
  `;
}

// A box with a lid: the archive action on cards.
const ARCHIVE_ICON = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="1.75" y="2.75" width="12.5" height="3.5" rx="0.75"/><path d="M3 6.25v6.25c0 .41.34.75.75.75h8.5c.41 0 .75-.34.75-.75V6.25M6.25 9h3.5"/></svg>`;

export function cardChips(card: Card): string {
  return card.tag_ids
    .map((id) => state.current?.tags.find((t) => t.id === id))
    .filter((t): t is Tag => Boolean(t))
    .map((tag) => `<span class="card-tag" style="--chip-color:${safeColor(tag.color)}">${esc(tag.name)}</span>`)
    .join("");
}

function renderCard(card: Card): string {
  const chips = cardChips(card);
  const notes = card.notes ? `<p class="card-notes">${esc(card.notes)}</p>` : "";
  return `
    <div class="card${state.drawer?.cardId === card.id ? " open" : ""}" draggable="true" data-card="${card.id}" tabindex="0" role="group" aria-label="Card #${card.number}: ${esc(card.title)}" aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown">
      <button class="card-archive" data-archive="${card.id}" title="Archive card" aria-label="Archive card">${ARCHIVE_ICON}</button>
      <button class="card-delete" data-delete="${card.id}" title="Delete card" aria-label="Delete card">×</button>
      <div class="card-title">${esc(card.title)}</div>
      ${chips}
      ${notes}
      <div class="card-id">#${card.number}</div>
    </div>
  `;
}

// Returns whether the board was redrawn (an `ifChanged` load may skip it).
export async function loadBoard(id: number, opts: { ifChanged?: boolean } = {}): Promise<boolean> {
  if (state.drawer && state.current && state.current.board.id !== id) {
    await flushDrawer();
    dropDrawer();
  }
  if (state.current?.board.id !== id) {
    closePopover({ cancel: true }); // column ids repeat across boards
    state.view = "board";
    state.archiveSort = { key: "archived", dir: -1 };
    setSearch("");
  }
  await state.filterSave; // a pending filter save must land before we read it back
  // A newer load that started meanwhile wins. A live refresh never counts as
  // newer: it gives way to the user's loads (a board switch, a reload after a
  // write) and never cancels them.
  const seq = opts.ifChanged ? state.loadSeq : ++state.loadSeq;
  const data = await api<BoardData>(`/api/boards/${id}`);
  const createdBy = data.filters.created_by;
  const createdIds = createdBy
    ? (await api<{ id: number }[]>(`/api/boards/${id}/cards?created_by=${encodeURIComponent(createdBy)}`)).map((c) => c.id)
    : null;
  const archived = state.view === "archive" ? await api<Card[]>(`/api/boards/${id}/archived`) : [];
  const listed =
    state.view === "history"
      ? await api<{ snapshots: Snapshot[]; last_attempt: SnapshotAttempt | null }>("/api/snapshots")
      : { snapshots: [], last_attempt: null };
  const history = listed.snapshots.filter((s) => s.boards.some((b) => b.id === id));
  const failure = listed.last_attempt?.error ? listed.last_attempt : null;
  if (state.view === "history" && state.serverInfo === null) {
    const [info, { version }] = await Promise.all([
      api<{ data_dir: string | null; backup_dir: string | null }>("/api/info"),
      api<{ version: string }>("/api/version"),
    ]);
    state.serverInfo = { ...info, version };
  }
  const changes =
    state.view === "history"
      ? (await api<{ changesets: Changeset[] }>(`/api/boards/${id}/changesets?limit=${MAX_CHANGESETS_PER_BOARD}`)).changesets
      : [];
  if (seq !== state.loadSeq) return false;
  const snapshot = JSON.stringify([state.view, data, createdIds, archived, history, failure, changes]);
  if (opts.ifChanged) {
    // A refresh for a change made elsewhere: skip it if this board didn't change,
    // and wait if the user started dragging or renaming in the meantime.
    if (state.current?.board.id !== id || snapshot === state.lastSnapshot) return false;
    if (liveBusy()) {
      scheduleLiveRefresh(LIVE_RETRY_MS);
      return false;
    }
  }
  state.lastSnapshot = snapshot;
  state.archivedCards = archived;
  state.snapshots = history;
  state.snapshotFailure = failure;
  state.changesets = changes;
  state.current = data;
  applyFilters(data, createdIds);
  setPref(PREF_BOARD, String(id));
  syncDrawer();
  renderSidebar();
  renderBoard();
  return true;
}

// A card on the board, or in the archive list when it is shown.
export function findCard(id: number): Card | undefined {
  return state.current?.cards.find((c) => c.id === id) ?? state.archivedCards.find((c) => c.id === id);
}

export async function renameBoard(id: number, name: string) {
  await api(`/api/boards/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  await refreshBoards();
  if (state.current?.board.id === id) state.current.board.name = name;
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

export function editBoardTitle(board: Board) {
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
  input.setAttribute("aria-label", "Board name");
  titleEl.textContent = "";
  titleEl.appendChild(input);
  input.focus();
  input.select();
}

// No confirm: the toast offers Undo, which brings the card back with its log.
export async function deleteCard(card: Card) {
  const changeset = await write(`/api/cards/${card.id}`, { method: "DELETE" });
  if (state.drawer?.cardId === card.id) dropDrawer();
  await loadBoard(card.board_id);
  showToast(`Card #${card.number} deleted`, undoChange(changeset, card.board_id));
}

// Whether the card passes the tag filters, "Created by" and the search.
function cardShown(c: Card, terms: string[]): boolean {
  if (state.filterWith.size > 0 && !c.tag_ids.some((t) => state.filterWith.has(t))) return false;
  for (const t of state.filterWithout) if (c.tag_ids.includes(t)) return false;
  if (state.creatorIds && !state.creatorIds.has(c.id)) return false;
  return matchesSearch(c, terms);
}

// The filter bar: "Created by" and the tag chips.
function tagStripHtml(): string {
  const terms = searchTerms();
  // A tag being filtered on stays visible even when the search or the
  // archive hides it, so a saved filter is never invisible.
  const shownTags = state.current!.tags.filter(
    (t) =>
      state.filterWith.has(t.id) ||
      state.filterWithout.has(t.id) ||
      (!t.archived && terms.every((term) => t.name.toLowerCase().includes(term))),
  );
  const filtering = state.filterWith.size > 0 || state.filterWithout.size > 0 || state.filterCreatedBy !== null || terms.length > 0;
  // Always shown: "Created by" filters every board, tags or not.
  return `<div class="tag-strip">
      <span class="tag-strip-label">Filter</span>
      ${createdBySelect()}
      ${shownTags.map(tagChip).join("")}
      ${filtering ? `<button class="tag-reset" data-filter-reset title="Clear all filters">Reset</button>` : ""}
    </div>`;
}

function wireTagStrip() {
  const main = $("#board-content");
  // A chip holds two buttons: its name toggles the filter, ⋯ edits the tag.
  // A right-click (or the context-menu key) anywhere on it edits it too.
  for (const chipEl of main.querySelectorAll<HTMLElement>(".tag-strip [data-filter]")) {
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
    state.filterCreatedBy = (e.target as HTMLSelectElement).value || null;
    saveFilters();
    if (state.current) void loadBoard(state.current.board.id); // reads the matching cards
  });

  main.querySelector<HTMLButtonElement>("[data-filter-reset]")?.addEventListener("click", () => {
    resetFilters();
    saveFilters();
    setSearch("");
    renderBoard();
  });
}

// Wires one card element. The handlers look the card up when they run, so an
// element stays right after the card's data is replaced.
function wireCard(elCard: HTMLElement, id: number) {
  const card = () => state.current?.cards.find((c) => c.id === id);
  elCard.addEventListener("dragstart", (e) => {
    state.draggingId = id;
    state.draggingEl = elCard;
    e.dataTransfer!.effectAllowed = "move";
    elCard.classList.add("ghost");
  });
  elCard.addEventListener("dragend", () => {
    const cancelled = state.draggingId !== null;
    endDrag();
    if (cancelled && state.current) void loadBoard(state.current.board.id);
  });
  elCard.addEventListener("click", () => {
    const c = card();
    if (c) void openDrawer({ card: c });
  });
  elCard.addEventListener("keydown", (e) => {
    if (e.target !== elCard) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.startsWith("Arrow")) {
      // Also keeps Alt+left from going back in the browser's history.
      e.preventDefault();
      keyMoveCard(id, e.key);
      return;
    }
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    const c = card();
    if (c) void openDrawer({ card: c }, { focus: true });
  });
  elCard.querySelector<HTMLButtonElement>("[data-archive]")!.addEventListener("click", (e) => {
    e.stopPropagation();
    const c = card();
    if (c) void archiveFromCard(c);
  });
  elCard.querySelector<HTMLButtonElement>("[data-delete]")!.addEventListener("click", (e) => {
    e.stopPropagation();
    const c = card();
    if (c) void deleteCard(c);
  });
}

// Live refresh of a few cards (the change feed names them): re-reads those
// cards and the board's tags and counts, and updates their elements in place,
// without rebuilding the board. False when that isn't enough (columns, filters
// or a column's emptiness changed, or the board isn't shown as columns): the
// caller then reloads the board.
export async function refreshCards(ids: number[]): Promise<boolean> {
  const before = state.current;
  if (!before || state.view !== "board" || state.filterCreatedBy !== null) return false;
  const boardId = before.board.id;
  const seq = state.loadSeq;
  const [lean, ...read] = await Promise.all([
    api<Omit<BoardData, "cards">>(`/api/boards/${boardId}?cards=0`),
    ...ids.map(async (id) => {
      const r = await send(`/api/cards/${id}`);
      if (r.status === 404) return null;
      if (!r.ok) throw new ServerError(await r.text());
      return (await r.json()) as Card & { archived_at: string | null };
    }),
  ]);
  // Anything that moved meanwhile (a board switch, a user's reload) wins.
  if (state.current !== before || state.loadSeq !== seq || liveBusy()) return false;
  if (JSON.stringify(lean.columns) !== JSON.stringify(before.columns) || JSON.stringify(lean.filters) !== JSON.stringify(before.filters)) {
    return false;
  }
  const main = $("#board-content");
  const hadCards = new Set(before.cards.map((c) => c.column_id));
  const refocus = focusedBoardControl();
  const changed: Card[] = [];
  const gone: number[] = [];
  for (const [i, id] of ids.entries()) {
    const fresh = read[i];
    const at = before.cards.findIndex((c) => c.id === id);
    if (!fresh || fresh.board_id !== boardId || fresh.archived_at) {
      if (at >= 0) {
        before.cards.splice(at, 1);
        gone.push(id);
      }
      continue;
    }
    const { archived_at: _archived, ...card } = fresh;
    const old = at >= 0 ? before.cards[at] : null;
    if (old && JSON.stringify(old) === JSON.stringify(card)) continue;
    if (old) before.cards.splice(at, 1);
    // Within its column the cards are in position order.
    let to = before.cards.length;
    for (const [j, c] of before.cards.entries()) {
      if (c.column_id === card.column_id && c.position > card.position) {
        to = j;
        break;
      }
    }
    before.cards.splice(to, 0, card);
    changed.push(card);
  }
  const tagsChanged = JSON.stringify(lean.tags) !== JSON.stringify(before.tags);
  before.tags = lean.tags;
  before.archived_count = lean.archived_count;
  state.lastSnapshot = ""; // the next full refresh redraws, whatever it last drew
  // A column that gets its first card or loses its last one shows or hides
  // its archive button: that's the board's job. This returns false after the
  // state was changed on purpose: the full reload that follows replaces it
  // with the server's data, so nothing half-updated stays on screen.
  const hasCards = new Set(before.cards.map((c) => c.column_id));
  if (before.columns.some((col) => hasCards.has(col.id) !== hadCards.has(col.id))) return false;

  $("#archive-toggle").textContent = `Archive (${before.archived_count})`;
  if (tagsChanged) {
    const strip = main.querySelector(".tag-strip");
    if (strip) {
      strip.outerHTML = tagStripHtml();
      wireTagStrip();
    }
  }
  for (const id of gone) main.querySelector(`[data-card="${id}"]`)?.remove();
  const terms = searchTerms();
  for (const card of changed) {
    main.querySelector(`[data-card="${card.id}"]`)?.remove();
    const zone = main.querySelector<HTMLElement>(`[data-dropzone="${CSS.escape(card.column_id)}"]`);
    if (!zone || !cardShown(card, terms)) continue;
    const holder = document.createElement("div");
    holder.innerHTML = renderCard(card).trim();
    const el = holder.firstElementChild as HTMLElement;
    wireCard(el, card.id);
    // Before the next card of its column that is on screen.
    const index = before.cards.findIndex((c) => c.id === card.id);
    let next: Element | null = null;
    for (const c of before.cards.slice(index + 1)) {
      if (c.column_id !== card.column_id) continue;
      next = zone.querySelector(`[data-card="${c.id}"]`);
      if (next) break;
    }
    zone.insertBefore(el, next);
  }
  for (const col of before.columns) {
    const zone = main.querySelector<HTMLElement>(`[data-dropzone="${CSS.escape(col.id)}"]`);
    const count = zone?.closest(".column")?.querySelector(".count");
    if (zone && count) count.textContent = String(zone.querySelectorAll(":scope > [data-card]").length);
  }
  if (refocus) main.querySelector<HTMLElement>(refocus)?.focus();
  syncDrawer();
  syncPopover();
  return true;
}
