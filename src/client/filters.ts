import { resetArchiveWindow } from "./archive";
import { foldText } from "../text";
import { api } from "./api";
import { loadBoard } from "./board";
import { $, chipInk, esc, plural, safeColor } from "./dom";
import { state } from "./state";
import type { BoardData, Card, Tag } from "./types";

const CREATED_BY_OPTIONS: [string, string][] = [
  ["", "Anyone"],
  ["human", "A person"],
  ["agent", "An agent"],
  ["agent-own", "An agent, on its own"],
  ["agent-for", "An agent, for a person"],
];

export const SEARCH_DEBOUNCE_MS = 150;

export function resetFilters() {
  state.filterWith.clear();
  state.filterWithout.clear();
  state.filterCreatedBy = null;
  state.creatorIds = null;
}

// "Created by" in the filter bar: its row, labeled, shown when Settings say
// so or while it filters (a saved filter is never invisible). A value set over
// the API that the list doesn't have (a named agent or person) is shown as it is.
export function createdByRow(): string {
  if (!state.filterCreatedBy && !state.settings?.show_created_by) return "";
  const options = [...CREATED_BY_OPTIONS];
  if (state.filterCreatedBy && !options.some(([v]) => v === state.filterCreatedBy)) options.push([state.filterCreatedBy, state.filterCreatedBy]);
  const selected = state.filterCreatedBy ?? "";
  return `<div class="filter-row creator-filter${state.filterCreatedBy ? " active" : ""}">
      <label class="tag-strip-label" for="created-by-filter">Created by</label>
      <div class="filter-items">
        <select id="created-by-filter" data-created-by="">${options
          .map(([v, label]) => `<option value="${esc(v)}"${v === selected ? " selected" : ""}>${esc(label)}</option>`)
          .join("")}</select>
      </div>
    </div>`;
}

// Every term must match: the card's title, notes or tag names (case ignored),
// or its number: "12" matches card #12 as well as text, "#12" only the number.
export function searchTerms(): string[] {
  return foldText(state.search.trim()).split(/\s+/).filter(Boolean);
}

export function matchesSearch(card: Card, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const tagNames = card.tag_ids.map((id) => state.current?.tags.find((t) => t.id === id)?.name ?? "");
  const text = foldText([card.title, card.notes, ...tagNames].join("\n"));
  return terms.every((term) => {
    const num = /^(#?)(\d+)$/.exec(term);
    if (num && card.number === Number(num[2])) return true;
    if (num?.[1]) return false;
    return text.includes(term);
  });
}

export function setSearch(value: string) {
  state.search = value;
  resetArchiveWindow();
  const input = $<HTMLInputElement>("#board-search");
  if (input.value !== value) input.value = value;
}

export function toggleFilter(id: number) {
  if (state.filterWith.has(id)) {
    state.filterWith.delete(id);
    state.filterWithout.add(id);
  } else if (state.filterWithout.has(id)) {
    state.filterWithout.delete(id);
  } else {
    state.filterWith.add(id);
  }
  saveFilters();
}

export function saveFilters() {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const body = JSON.stringify({ with: [...state.filterWith], without: [...state.filterWithout], created_by: state.filterCreatedBy });
  state.filterSave = state.filterSave
    .then(() =>
      api(`/api/boards/${boardId}/filters`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body,
      }),
    )
    .catch(() => {
      if (state.current?.board.id === boardId) void loadBoard(boardId);
    });
}

export function applyFilters(board: BoardData, createdIds: number[] | null) {
  resetFilters();
  for (const id of board.filters.with) state.filterWith.add(id);
  for (const id of board.filters.without) state.filterWithout.add(id);
  state.filterCreatedBy = board.filters.created_by;
  state.creatorIds = createdIds && new Set(createdIds);
}

// ⋯ for a tag's popover, holding its count: the count shows at rest, ⋯ on
// hover or focus (style.css). The count is read with the name, not here.
export function tagEdit(tag: Tag, count: number): string {
  return `<button type="button" class="tag-edit" data-tag-edit="${tag.id}" title="Edit tag" aria-label="Edit tag ${esc(tag.name)}" aria-haspopup="dialog" aria-expanded="false"><span class="tag-count" aria-hidden="true">${count}</span><span class="tag-dots" aria-hidden="true">⋯</span></button>`;
}

export function tagChip(tag: Tag): string {
  const chipState = state.filterWith.has(tag.id) ? "with" : state.filterWithout.has(tag.id) ? "without" : "";
  const next =
    chipState === "with"
      ? "Hide cards with this tag"
      : chipState === "without"
        ? "Stop filtering on this tag"
        : "Show only cards with this tag";
  return `<span class="tag-chip${chipState ? ` ${chipState}` : ""}${chipInk(tag.color)}" data-filter="${tag.id}" style="--chip-color:${safeColor(tag.color)}">
<button type="button" class="tag-filter" title="${next}"><span class="tag-name">${esc(tag.name)}</span><span class="visually-hidden">(${plural(tag.count)})</span></button>
${tagEdit(tag, tag.count)}
  </span>`;
}
