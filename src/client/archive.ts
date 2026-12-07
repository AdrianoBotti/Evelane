import { ServerError, api, send, undoChange, write } from "./api";
import { cardChips, loadBoard, renderBoard } from "./board";
import { $, chipInk, esc, plural, safeColor } from "./dom";
import { closeDrawer, dropDrawer, flushDrawer, openDrawer } from "./drawer/drawer";
import { formatTime } from "./drawer/log";
import { matchesSearch, searchTerms } from "./filters";
import { closePopover, openPopover, togglePopover } from "./popover";
import { state } from "./state";
import { showToast } from "./toast";
import type { ArchiveSortKey, Card, Tag } from "./types";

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
  const colIndex = new Map(state.current!.columns.map((c, i) => [c.id, i]));
  const { key, dir } = state.archiveSort;
  const value = (c: Card): number | string =>
    key === "number"
      ? c.number
      : key === "title"
        ? c.title.toLowerCase()
        : key === "column"
          ? (colIndex.get(c.column_id) ?? 0)
          : (c.archived_at ?? "");
  return [...state.archivedCards].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    const cmp = va < vb ? -1 : va > vb ? 1 : 0;
    // archived_at has one-second precision: same-second ties follow the id in
    // the sort direction. Other ties: most recently archived first.
    if (key === "archived") return (cmp || a.id - b.id) * dir;
    return cmp * dir || (b.archived_at ?? "").localeCompare(a.archived_at ?? "") || b.id - a.id;
  });
}

// The table shows a window of the list, ARCHIVE_PAGE rows at first and that
// many more each time its end scrolls into view (or "Show more" is pressed),
// so a long archive doesn't build thousands of rows.
const ARCHIVE_PAGE = 100;

export function resetArchiveWindow() {
  state.archiveShown = ARCHIVE_PAGE;
}

function archiveMoreHtml(total: number): string {
  const shown = Math.min(state.archiveShown, total);
  return shown >= total
    ? ""
    : `<div class="archive-more"><button type="button" data-archive-more>Show more (${shown} of ${total})</button></div>`;
}

// Click, Enter and the Restore button of archive rows.
function wireArchivedRows(root: ParentNode, cards: Card[]) {
  for (const card of cards) {
    const row = root.querySelector<HTMLElement>(`[data-archived-card="${card.id}"]`)!;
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

let moreObserver: IntersectionObserver | null = null;

// The next window of rows, appended to the table.
function showMoreArchived(shown: Card[]) {
  const main = $("#board-content");
  const tbody = main.querySelector("tbody");
  if (!tbody) return;
  const from = Math.min(state.archiveShown, shown.length);
  state.archiveShown += ARCHIVE_PAGE;
  const next = shown.slice(from, state.archiveShown);
  tbody.insertAdjacentHTML("beforeend", next.map(renderArchivedRow).join(""));
  wireArchivedRows(tbody, next);
  watchArchiveEnd(shown);
}

// Puts the "Show more" control (or removes it when everything is shown) and
// watches it, so scrolling to it loads the next window.
function watchArchiveEnd(shown: Card[]) {
  moreObserver?.disconnect();
  moreObserver = null;
  const main = $("#board-content");
  main.querySelector(".archive-more")?.remove();
  const html = archiveMoreHtml(shown.length);
  if (!html) return;
  main.querySelector(".archive-table")!.insertAdjacentHTML("afterend", html);
  const button = main.querySelector<HTMLButtonElement>("[data-archive-more]")!;
  button.addEventListener("click", () => showMoreArchived(shown));
  if (typeof IntersectionObserver === "undefined") return;
  moreObserver = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) showMoreArchived(shown);
  });
  moreObserver.observe(button);
}

export function renderArchive() {
  if (!state.current) return;
  const main = $("#board-content");
  const head = ARCHIVE_HEADERS.map((h) => {
    if (!h.key) return `<th class="${h.cls}" scope="col">${h.label}</th>`;
    const active = state.archiveSort.key === h.key;
    const sort = active ? (state.archiveSort.dir === 1 ? "ascending" : "descending") : "none";
    const arrow = active ? (state.archiveSort.dir === 1 ? "▲" : "▼") : "";
    return `<th class="${h.cls}" scope="col" aria-sort="${sort}"><button type="button" class="sort-header${active ? " active" : ""}" data-sort="${h.key}">${h.label}<span class="sort-arrow">${arrow}</span></button></th>`;
  }).join("");
  const terms = searchTerms();
  const shown = sortedArchive().filter((c) => matchesSearch(c, terms));
  const count = terms.length > 0 ? `${shown.length} of ${state.archivedCards.length}` : `${state.archivedCards.length}`;
  const archivedTags = state.current.tags.filter(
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
        state.archivedCards.length === 0
          ? `<div class="empty">No archived cards.</div>`
          : shown.length === 0
            ? `<div class="empty">No archived cards match the search.</div>`
            : `<table class="archive-table"><thead><tr>${head}</tr></thead><tbody>${shown.slice(0, state.archiveShown).map(renderArchivedRow).join("")}</tbody></table>`
      }
    </div>
  `;
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-sort]")) {
    b.addEventListener("click", () => {
      const key = b.dataset.sort as ArchiveSortKey;
      // Dates start newest first; text and numbers start ascending.
      state.archiveSort =
        state.archiveSort.key === key
          ? { key, dir: state.archiveSort.dir === 1 ? -1 : 1 }
          : { key, dir: key === "archived" ? -1 : 1 };
      resetArchiveWindow();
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
  wireArchivedRows(main, shown.slice(0, state.archiveShown));
  moreObserver?.disconnect();
  moreObserver = null;
  if (main.querySelector(".archive-table")) watchArchiveEnd(shown);
}

// A tag only archived cards use: its name, how many archived cards have it,
// and ⋯ for its popover (rename, color, delete).
function archivedTagChip(tag: Tag): string {
  const n = state.archivedCards.filter((c) => c.tag_ids.includes(tag.id)).length;
  return `<span class="tag-chip${chipInk(tag.color)}" data-archived-tag="${tag.id}" style="--chip-color:${safeColor(tag.color)}">
<span class="tag-label"><span class="tag-name">${esc(tag.name)}</span> <span class="tag-count">${n}</span></span>
<button type="button" class="tag-edit" data-tag-edit="${tag.id}" title="Edit tag" aria-label="Edit tag ${esc(tag.name)}" aria-haspopup="dialog" aria-expanded="false">⋯</button>
  </span>`;
}

function renderArchivedRow(card: Card): string {
  const col = state.current?.columns.find((c) => c.id === card.column_id);
  return `
    <tr class="archive-row${state.drawer?.cardId === card.id ? " open" : ""}" data-archived-card="${card.id}" tabindex="0" style="--col-color:${safeColor(col?.color ?? "")}">
      <td class="col-number">#${card.number}</td>
      <td class="col-title" title="${esc(card.title)}">${esc(card.title)}</td>
      <td class="col-tags"><div class="archive-tags">${cardChips(card)}</div></td>
      <td class="col-column"><span class="dot"></span>${esc(col?.title ?? "")}</td>
      <td class="col-date">${card.archived_at ? formatTime(card.archived_at) : ""}</td>
      <td class="col-actions"><button type="button" data-restore="${card.id}">Restore</button></td>
    </tr>
  `;
}

export async function toggleArchiveView() {
  if (!state.current) return;
  if (state.view === "archive") {
    // The open card may be archived, and archived cards aren't on the board.
    if (state.drawer?.archived) await closeDrawer();
    state.view = "board";
  } else {
    state.view = "archive";
    resetArchiveWindow();
  }
  await loadBoard(state.current.board.id);
}

async function restoreArchived(card: Card) {
  await api(`/api/cards/${card.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archived: false }),
  });
  await loadBoard(card.board_id);
}

// The card's own archive button. No confirm: the toast offers Undo.
export async function archiveFromCard(card: Card) {
  if (state.drawer?.cardId === card.id) {
    await flushDrawer();
    dropDrawer();
  }
  await archiveWithUndo(card.id, card.number, card.board_id);
}

export async function archiveWithUndo(cardId: number, number: number, boardId: number) {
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
  if (!state.current) return;
  await flushDrawer();
  const boardId = state.current.board.id;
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
export async function archiveByTag(tagId: number) {
  closePopover({ focusAnchor: true });
  await bulkArchive({ tag_id: tagId });
}

export async function archiveColumnCards(colId: string) {
  closePopover();
  await bulkArchive({ column_id: colId });
  // The archive button is gone with the cards: keep the keyboard in the column.
  if (document.activeElement === document.body) {
    document.querySelector<HTMLElement>(`[data-add="${CSS.escape(colId)}"]`)?.focus();
  }
}
