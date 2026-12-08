import { COLUMN_SLOTS, TAG_SLOTS } from "../palette";
import { archiveByTag, archiveColumnCards } from "./archive";
import { deleteColumn, setColumnColor } from "./columns";
import { moveColumn } from "./dnd";
import { toggleColumnMinified } from "./layout";
import { $, hide, plural, safeColor, show } from "./dom";
import { moveDrawerCard, pickDrawerColumn } from "./drawer/drawer";
import { renderSettingsPopover } from "./settings";
import { closeColorEditor } from "./color-editor";
import { colorSwatches } from "./swatches";
import { state } from "./state";
import { deleteTag, renameTag, setTagColor } from "./tags";
import type { Column, DrawerState, PopoverTarget } from "./types";

function samePopover(a: PopoverTarget | null, b: PopoverTarget): boolean {
  return a !== null && a.kind === b.kind && a.id === b.id;
}

export function popoverAnchor(t: PopoverTarget): HTMLElement | null {
  if (t.kind === "move") return state.drawer && (state.drawer.cardId ?? 0) === t.id ? $("#drawer-column") : null;
  if (t.kind === "settings") return $("#settings-toggle");
  if (t.kind === "column-menu") return document.querySelector<HTMLElement>(`[data-col-more="${CSS.escape(t.id)}"]`);
  const sel = t.kind === "tag" ? `[data-tag-edit="${t.id}"]` : `[data-col-color="${CSS.escape(t.id)}"]`;
  return document.querySelector<HTMLElement>(sel);
}

export function togglePopover(t: PopoverTarget) {
  if (samePopover(state.popover, t)) closePopover();
  else openPopover(t);
}

export function openPopover(t: PopoverTarget) {
  closePopover();
  state.popover = t;
  if (!renderPopover()) return;
  show($("#popover"));
  positionPopover();
  popoverAnchor(t)?.setAttribute("aria-expanded", "true");
  const el = $("#popover");
  (el.querySelector<HTMLElement>("input") ?? el.querySelector<HTMLElement>(".selected") ?? el.querySelector<HTMLElement>("button"))?.focus();
}

// `focusAnchor` puts the focus back where the popover came from (Escape).
export function closePopover(opts: { focusAnchor?: boolean; cancel?: boolean } = {}) {
  if (!state.popover) return;
  closeColorEditor();
  const anchor = popoverAnchor(state.popover);
  const commit = state.popoverCommit;
  state.popover = null;
  state.popoverCommit = null;
  if (!opts.cancel) commit?.();
  const el = $("#popover");
  hide(el);
  el.innerHTML = "";
  anchor?.setAttribute("aria-expanded", "false");
  if (opts.focusAnchor) anchor?.focus();
}

// After a redraw: follow the new anchor, or close if it is gone.
export function syncPopover() {
  if (!state.popover) return;
  if (!popoverAnchor(state.popover)) return closePopover({ cancel: true });
  popoverAnchor(state.popover)!.setAttribute("aria-expanded", "true");
  if (renderPopover()) positionPopover();
}

export function popoverButton(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  if (cls) b.className = cls;
  b.addEventListener("click", onClick);
  return b;
}

// Builds the popover's content from the current data; false if its tag or
// column is gone. A tag name being typed survives the rebuild.
export function renderPopover(): boolean {
  const t = state.popover;
  if (t?.kind === "settings") {
    renderSettingsPopover($("#popover"));
    return true;
  }
  if (!t || !state.current) return false;
  const el = $("#popover");
  const oldInput = el.querySelector<HTMLInputElement>(".popover-name");
  const nameFocused = oldInput !== null && document.activeElement === oldInput;
  const draft = oldInput && t.kind === "tag" && oldInput.dataset.tag === String(t.id) ? oldInput.value : null;
  const active = document.activeElement as HTMLElement | null;
  const focusedColor = active?.closest("#popover .swatch") ? (active.dataset.swatch ?? null) : null;
  // Any other button keeps focus across the rebuild too (Move left twice).
  const focusedButton = active?.closest("#popover") && active.matches("button:not(.swatch)") ? active.textContent : null;
  el.innerHTML = "";
  if (t.kind === "tag") {
    const tag = state.current.tags.find((x) => x.id === t.id);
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
      const saved = state.current?.tags.find((x) => x.id === tagId)?.name;
      if (saving || !value || value === saved) return;
      saving = true;
      void renameTag(tagId, value).finally(() => (saving = false));
    };
    state.popoverCommit = commit;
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
    el.appendChild(colorSwatches({ id: `tag:${tagId}`, slots: TAG_SLOTS, selected: tag.color, label: "Tag color", pick: (color) => void setTagColor(tagId, color) }));
    const actions = document.createElement("div");
    actions.className = "popover-actions";
    if (tag.count > 0) actions.appendChild(popoverButton(`Archive ${plural(tag.count)}`, () => void archiveByTag(tagId)));
    actions.appendChild(popoverButton("Delete tag", () => void deleteTag(tagId), "danger"));
    el.appendChild(actions);
    if (nameFocused) name.focus();
  } else if (t.kind === "column") {
    const col = state.current.columns.find((x) => x.id === t.id);
    if (!col) {
      closePopover({ cancel: true });
      return false;
    }
    state.popoverCommit = null;
    el.setAttribute("aria-label", `Column ${col.title}`);
    const colId = col.id;
    el.appendChild(
      colorSwatches({ id: `column:${colId}`, slots: COLUMN_SLOTS, selected: col.color, label: "Column color", pick: (color) => void setColumnColor(colId, color) }),
    );
  } else if (t.kind === "column-menu") {
    const col = state.current.columns.find((x) => x.id === t.id);
    if (!col) {
      closePopover({ cancel: true });
      return false;
    }
    state.popoverCommit = null;
    renderColumnMenu(el, col);
  } else {
    if (!state.drawer) {
      closePopover({ cancel: true });
      return false;
    }
    state.popoverCommit = null;
    renderMovePopover(el, state.drawer);
  }
  if (focusedColor) el.querySelector<HTMLElement>(`.swatch[data-swatch="${CSS.escape(focusedColor)}"]`)?.focus();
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

// A narrow column's ⋯: the header's controls, which have no room there.
function renderColumnMenu(el: HTMLElement, col: Column) {
  el.setAttribute("aria-label", `Actions for ${col.title}`);
  const columns = state.current!.columns;
  const index = columns.indexOf(col);
  const hasCards = state.current!.cards.some((c) => c.column_id === col.id);
  const menu = document.createElement("div");
  menu.className = "popover-menu";
  const item = (label: string, run: () => void, cls = "") => menu.appendChild(popoverButton(label, run, cls));
  if (index > 0) item("‹ Move left", () => void moveColumn(col.id, index - 1));
  if (index < columns.length - 1) item("Move right ›", () => void moveColumn(col.id, index + 1));
  if (hasCards) {
    item(col.minified ? "Show cards in full" : "Minify cards", () => void toggleColumnMinified(col));
    item("Archive all cards", () => void archiveColumnCards(col.id));
  }
  item("Delete column", () => void deleteColumn(col), "danger");
  el.appendChild(menu);
}

// The drawer's column picker: pick a column to move the card there (to its
// end), or move it to the top or bottom of its column. For a new card it
// picks the column the card will be created in.
function renderMovePopover(el: HTMLElement, ds: DrawerState) {
  const isEdit = ds.mode === "edit";
  el.setAttribute("aria-label", isEdit ? "Move card" : "Column for the new card");
  const list = document.createElement("div");
  list.className = "popover-columns";
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "Columns");
  for (const col of state.current!.columns) {
    const here = col.id === ds.column;
    const b = popoverButton(col.title, () => void pickDrawerColumn(col.id), "popover-column");
    b.style.setProperty("--col-color", safeColor(col.color));
    b.setAttribute("aria-pressed", String(here));
    if (here) b.classList.add("selected");
    list.appendChild(b);
  }
  el.appendChild(list);
  if (isEdit) {
    const inColumn = state.current!.cards.filter((c) => c.column_id === ds.column);
    const at = inColumn.findIndex((c) => c.id === ds.cardId);
    const actions = document.createElement("div");
    actions.className = "popover-actions";
    const top = popoverButton("Move to top", () => void moveDrawerCard(ds.column, 0));
    top.disabled = at <= 0;
    const bottom = popoverButton("Move to bottom", () => void moveDrawerCard(ds.column));
    bottom.disabled = at === inColumn.length - 1;
    actions.append(top, bottom);
    el.appendChild(actions);
  }
}

// Below its anchor, or above when there is no room; always inside the window.
export function positionPopover() {
  if (!state.popover) return;
  const anchor = popoverAnchor(state.popover);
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
