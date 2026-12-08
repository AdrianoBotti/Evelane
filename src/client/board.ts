import { MAX_CHANGESETS_PER_BOARD } from "../limits";
import { ServerError, api, searchIds, send, undoChange, write } from "./api";
import { archiveColumnCards, archiveFromCard, renderArchive } from "./archive";
import { deleteColumn, renameColumnInPlace, startNewColumn } from "./columns";
import { moveColumn, wireCardDrag, wireColumnDrag } from "./dnd";
import { $, esc, hide, makeRenameInput, safeColor, show } from "./dom";
import { dropDrawer, flushDrawer, openDrawer, syncDrawer } from "./drawer/drawer";
import { applyFilters, createdByRow, matchesSearch, resetFilters, saveFilters, searchTerms, setSearch, tagChip, toggleFilter } from "./filters";
import { renderHistory } from "./history";
import { keyMoveCard, keyMoveColumn } from "./keyboard";
import { columnShare, isMinified, toggleCardMinified, toggleColumnMinified, widthsEven, wireColumnResize } from "./layout";
import { LIVE_RETRY_MS, liveBusy, scheduleLiveRefresh } from "./live";
import { closePopover, openPopover, syncPopover, togglePopover } from "./popover";
import { PREF_BOARD, setPref } from "./prefs";
import { refreshBoards, renderSidebar } from "./sidebar";
import { state } from "./state";
import { activeTheme, applyTheme } from "./theme";
import { renderThemes } from "./themes";
import { showToast } from "./toast";
import type { Board, BoardData, Card, Changeset, Column, Snapshot, SnapshotAttempt, Tag } from "./types";

export function renderBoard() {
  const main = $("#board-content");
  const archiveToggle = $("#archive-toggle");
  const historyToggle = $("#history-toggle");
  const themesBack = $("#themes-back");
  const themeToggle = $("#theme-toggle");
  const evenWidths = $<HTMLButtonElement>("#even-widths");
  const searchBox = $("#board-search-box");
  hide(evenWidths); // shown again below, on the board itself
  hide(themesBack);
  show(themeToggle);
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
  if (state.view === "themes") {
    // Themes are opened from Settings; the board's own views come back after.
    hide(archiveToggle);
    hide(historyToggle);
    hide(searchBox);
    hide(themeToggle); // the theme is chosen in this view
    show(themesBack);
    renderThemes();
    syncPopover();
    return;
  }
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
  if (!widthsEven()) show(evenWidths); // only when there is something to even out
  const terms = searchTerms();
  const visible = cards.filter((c) => cardShown(c, terms));
  // Redraws also come from changes made elsewhere: keep the horizontal scroll,
  // and the focus on a tag's or a column's control.
  const scrollLeft = main.querySelector(".columns")?.scrollLeft ?? 0;
  const refocus = focusedBoardControl();
  main.innerHTML = `
    ${tagStripHtml()}
    <div class="columns" style="--col-count:${state.current.columns.length}">
      ${state.current.columns.map((col, i, all) => renderColumn(col, visible, all[i + 1])).join("")}
      <button class="add-column" data-add-column title="Add column" aria-label="Add column">+</button>
    </div>
  `;
  main.querySelector(".columns")!.scrollLeft = scrollLeft;

  wireTagStrip();

  for (const col of state.current.columns) {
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
    const at = state.current.columns.indexOf(col);
    document
      .querySelector<HTMLButtonElement>(`[data-col-left="${CSS.escape(col.id)}"]`)
      ?.addEventListener("click", () => void moveColumn(col.id, at - 1));
    document
      .querySelector<HTMLButtonElement>(`[data-col-right="${CSS.escape(col.id)}"]`)
      ?.addEventListener("click", () => void moveColumn(col.id, at + 1));
    document
      .querySelector<HTMLButtonElement>(`[data-col-more="${CSS.escape(col.id)}"]`)
      ?.addEventListener("click", () => togglePopover({ kind: "column-menu", id: col.id }));
    document
      .querySelector<HTMLButtonElement>(`[data-col-archive="${CSS.escape(col.id)}"]`)
      ?.addEventListener("click", () => void archiveColumnCards(col.id));
    document
      .querySelector<HTMLButtonElement>(`[data-col-minify="${CSS.escape(col.id)}"]`)
      ?.addEventListener("click", () => void toggleColumnMinified(col));
    const handle = document.querySelector<HTMLElement>(`[data-col-resize="${CSS.escape(col.id)}"]`);
    const next = state.current.columns[state.current.columns.indexOf(col) + 1];
    if (handle && next) wireColumnResize(handle, col, next);
    const delBtn = document.querySelector<HTMLButtonElement>(`[data-col-delete="${CSS.escape(col.id)}"]`);
    delBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      void deleteColumn(col);
    });
  }
  const addColumnBtn = document.querySelector<HTMLButtonElement>("[data-add-column]");
  addColumnBtn?.addEventListener("click", () => startNewColumn());
  wireColumnDrag();
  if (refocus) refocusIn(main, refocus);
  syncPopover();

  for (const el of main.querySelectorAll<HTMLElement>("[data-card]")) wireCard(el, Number(el.dataset.card));
}

// Focus back on the control a redraw rebuilt. A column moved to an edge has
// lost the arrow it was moved with: the other arrow takes the focus.
function refocusIn(main: HTMLElement, selector: string) {
  const el = main.querySelector<HTMLElement>(selector);
  if (el) return el.focus();
  const other = selector.replace(/^\[data-col-(left|right)=/, (_, side) => `[data-col-${side === "left" ? "right" : "left"}=`);
  if (other !== selector) main.querySelector<HTMLElement>(other)?.focus();
}

// A selector for the focused control, if it is one a redraw rebuilds.
export function focusedBoardControl(): string | null {
  const el = document.activeElement as HTMLElement | null;
  if (!el || !$("#board-content").contains(el)) return null;
  for (const attr of [
    "data-card", "data-archive", "data-delete", "data-archived-card", "data-restore", "data-sort",
    "data-tag-edit", "data-col-color", "data-col-title", "data-col-archive", "data-col-delete", "data-add", "data-add-column",
    "data-col-minify", "data-col-resize", "data-minify", "data-col-left", "data-col-right", "data-col-more",
    "data-created-by",
  ]) {
    const v = el.getAttribute(attr);
    if (v !== null) return `[${attr}="${CSS.escape(v)}"]`;
  }
  const chip = el.closest<HTMLElement>(".tag-filter") && el.closest<HTMLElement>("[data-filter]");
  return chip ? `[data-filter="${CSS.escape(chip.dataset.filter!)}"] .tag-filter` : null;
}

// `next`: the column to the right, if any; the divider between the two sits
// on this one's right edge.
function renderColumn(col: Column, cards: Card[], next?: Column): string {
  const inColumn = cards.filter((c) => c.column_id === col.id);
  const index = state.current!.columns.indexOf(col);
  return `
    <div class="column${col.minified ? " minified" : ""}" data-col="${esc(col.id)}" style="--col-color:${safeColor(col.color)};--col-share:${columnShare(col)}">
      <div class="column-header" draggable="true" data-col-drag="${esc(col.id)}" title="Drag to move column, or Alt+←/→ on its buttons">
        <h3>
          <button type="button" class="column-color" data-col-color="${esc(col.id)}" title="Color" aria-label="Color of ${esc(col.title)}" aria-haspopup="dialog" aria-expanded="false"></button>
          <button type="button" class="column-title" data-col-title="${esc(col.id)}" title="Rename column" aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight">${esc(col.title)}</button>
          <span class="count">${inColumn.length}</span>
          <button type="button" class="add-card" data-add="${esc(col.id)}" title="Add card" aria-label="Add card to ${esc(col.title)}">+</button>
        </h3>
        <div class="column-actions">
          ${
            index > 0
              ? `<button type="button" class="column-move" data-col-left="${esc(col.id)}" title="Move column left (Alt+←)" aria-label="Move ${esc(col.title)} left">${LEFT_ICON}</button>`
              : ""
          }
          ${
            next
              ? `<button type="button" class="column-move" data-col-right="${esc(col.id)}" title="Move column right (Alt+→)" aria-label="Move ${esc(col.title)} right">${RIGHT_ICON}</button>`
              : ""
          }
          ${
            state.current!.cards.some((c) => c.column_id === col.id)
              ? `<button type="button" class="column-minify" data-col-minify="${esc(col.id)}" title="${col.minified ? "Show cards in full" : "Minify cards: title only"}" aria-label="Minify cards in ${esc(col.title)}" aria-pressed="${col.minified}">${MINIFY_ICON}</button>
                 <button type="button" class="column-archive" data-col-archive="${esc(col.id)}" title="Archive all cards in this column" aria-label="Archive all cards in ${esc(col.title)}">${ARCHIVE_ICON}</button>`
              : ""
          }
          <button type="button" class="column-delete" data-col-delete="${esc(col.id)}" title="Delete column" aria-label="Delete column ${esc(col.title)}">×</button>
          <button type="button" class="column-more" data-col-more="${esc(col.id)}" title="Column actions" aria-label="Actions for ${esc(col.title)}" aria-haspopup="dialog" aria-expanded="false">⋯</button>
        </div>
      </div>
      <div class="dropzone" data-dropzone="${esc(col.id)}">
        ${inColumn.map(renderCard).join("")}
      </div>
      ${
        next
          ? `<div class="column-resize" data-col-resize="${esc(col.id)}" role="separator" aria-orientation="vertical" tabindex="0"
        aria-label="Divider between ${esc(col.title)} and ${esc(next.title)}" aria-valuenow="${Math.round((100 * (Number(col.width) || 1)) / ((Number(col.width) || 1) + (Number(next.width) || 1)))}" aria-valuemin="0" aria-valuemax="100"
        title="Drag to move width between these two columns; double-click to even them out. Keyboard: ←/→, Home"></div>`
          : ""
      }
    </div>
  `;
}

// Two lines pressed together: minify (title only) on cards and columns.
const MINIFY_ICON = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.75 6.5h10.5M2.75 9.5h10.5M8 1.75v2.75M6.5 3.25 8 4.5l1.5-1.25M8 14.25V11.5M6.5 12.75 8 11.5l1.5 1.25"/></svg>`;

// Chevrons: move a column left or right.
const LEFT_ICON = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg>`;
const RIGHT_ICON = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5 10.5 8 6 12.5"/></svg>`;

// A box with a lid: the archive action on cards.
const ARCHIVE_ICON = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="1.75" y="2.75" width="12.5" height="3.5" rx="0.75"/><path d="M3 6.25v6.25c0 .41.34.75.75.75h8.5c.41 0 .75-.34.75-.75V6.25M6.25 9h3.5"/></svg>`;

export function cardChips(card: Card): string {
  return card.tag_ids
    .map((id) => state.current?.tags.find((t) => t.id === id))
    .filter((t): t is Tag => Boolean(t))
    .map((tag) => `<span class="card-tag" style="--chip-color:${safeColor(tag.color)}">${esc(tag.name)}</span>`)
    .join("");
}

// A minified card's tags: a colored dot each, named on hover and to screen readers.
function cardDots(card: Card): string {
  const tags = card.tag_ids
    .map((id) => state.current?.tags.find((t) => t.id === id))
    .filter((t): t is Tag => Boolean(t));
  if (tags.length === 0) return "";
  const names = tags.map((t) => t.name).join(", ");
  return `<div class="card-dots" role="img" aria-label="Tags: ${esc(names)}" title="${esc(names)}">${tags
    .map((t) => `<span class="card-dot" style="--chip-color:${safeColor(t.color)}"></span>`)
    .join("")}</div>`;
}

function renderCard(card: Card): string {
  const mini = isMinified(card);
  const body = mini
    ? cardDots(card)
    : `${cardChips(card)}${card.notes ? `<p class="card-notes">${esc(card.notes)}</p>` : ""}<div class="card-id">#${card.number}</div>`;
  return `
    <div class="card${mini ? " minified" : ""}${state.drawer?.cardId === card.id ? " open" : ""}" data-card="${card.id}" tabindex="0" role="group" aria-label="Card #${card.number}: ${esc(card.title)}" aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown M">
      <button class="card-minify" data-minify="${card.id}" title="${mini ? "Show in full (M)" : "Minify: title only (M)"}" aria-label="Minify card" aria-pressed="${mini}">${MINIFY_ICON}</button>
      <button class="card-archive" data-archive="${card.id}" title="Archive card" aria-label="Archive card">${ARCHIVE_ICON}</button>
      <button class="card-delete" data-delete="${card.id}" title="Delete card" aria-label="Delete card">×</button>
      <div class="card-title">${esc(card.title)}</div>
      ${body}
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
    if (state.view !== "themes") state.view = "board"; // themes: picking a board shows its themes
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
  const createdIds = createdBy ? await searchIds(id, `created_by=${encodeURIComponent(createdBy)}`) : null;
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
  if (state.draggingId !== null && state.current?.board.id === id) {
    state.loadAfterDrag = id;
    return false;
  }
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
  // Another board picked in the Themes view: the app shows its theme as it
  // is now, and keeps it while the view stays open.
  if (state.view === "themes" && state.current?.board.id !== id) state.themesFrozen = activeTheme(data);
  state.current = data;
  applyTheme(); // the board's own theme, and its palette's colors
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

// The filter bar: a "Tags" row with every tag chip and Reset, then the
// "Created by" row when it's shown (filters.ts). The bar is always there, if
// empty, so a redraw of the tags (refreshInPlace) has it to replace.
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
  const reset = filtering ? `<button class="tag-reset" data-filter-reset title="Clear all filters and the search">Reset</button>` : "";
  // A board without tags (or a search no tag matches) has no Tags row; Reset
  // then sits alone at its end.
  const tagsRow =
    shownTags.length > 0 || filtering
      ? `<div class="filter-row filter-tags" role="group" aria-labelledby="filter-tags-label">
      <span id="filter-tags-label" class="tag-strip-label" title="Click a tag: only cards with it, then only cards without it, then off">Tags</span>
      <div class="filter-items">${shownTags.map(tagChip).join("")}</div>
      ${reset}
    </div>`
      : "";
  return `<div class="tag-strip filter-bar">${tagsRow}${createdByRow()}</div>`;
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
  wireCardDrag(elCard, id);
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
    if ((e.key === "m" || e.key === "M") && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const c = card();
      if (c) void toggleCardMinified(c);
      return;
    }
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    const c = card();
    if (c) void openDrawer({ card: c }, { focus: true });
  });
  elCard.querySelector<HTMLButtonElement>("[data-minify]")!.addEventListener("click", (e) => {
    e.stopPropagation();
    const c = card();
    if (c) void toggleCardMinified(c);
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
