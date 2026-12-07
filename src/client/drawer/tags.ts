import { MAX_TAGS_PER_CARD } from "../../limits";
import { TAG_PALETTE } from "../../palette";
import { send } from "../api";
import { loadBoard } from "../board";
import { $, esc, safeColor } from "../dom";
import { saveCard } from "./drawer";
import { COLOR_NAMES } from "../popover";
import { state } from "../state";
import { showToast } from "../toast";
import type { Tag } from "../types";

async function toggleCardTag(tagId: number) {
  if (!state.drawer) return;
  const ids = state.drawer.tagIds;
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
export function renderCardTags() {
  if (!state.drawer || !state.current) return;
  const box = $("#card-tags");
  box.innerHTML = "";
  for (const id of state.drawer.tagIds) {
    const tag = state.current.tags.find((t) => t.id === id);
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
export function renderTagChips() {
  if (!state.drawer || !state.current) return;
  const query = $<HTMLInputElement>("#tag-search").value.trim().toLowerCase();
  const box = $("#tag-chips");
  box.innerHTML = "";
  const tags = state.current.tags.filter((t) =>
    query ? t.name.toLowerCase().includes(query) : !t.archived || state.drawer!.tagIds.includes(t.id),
  );
  for (const tag of tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    const selected = state.drawer.tagIds.includes(tag.id);
    chip.className = "tag-chip" + (selected ? " active" : "");
    chip.style.setProperty("--chip-color", safeColor(tag.color));
    chip.innerHTML = esc(tag.name);
    chip.title = selected ? "Remove from card" : "Add to card";
    chip.addEventListener("click", () => void toggleCardTag(tag.id));
    box.appendChild(chip);
  }
}

export function renderPalette() {
  if (!state.drawer) return;
  const box = $("#color-palette");
  box.innerHTML = "";
  for (const color of TAG_PALETTE) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "swatch" + (state.drawer.newTagColor === color ? " selected" : "");
    sw.style.background = color;
    sw.title = COLOR_NAMES.get(color) ?? color;
    sw.setAttribute("aria-label", sw.title);
    sw.setAttribute("aria-pressed", String(state.drawer.newTagColor === color));
    sw.addEventListener("click", () => {
      state.drawer!.newTagColor = color;
      renderPalette();
    });
    box.appendChild(sw);
  }
}

export async function createTagFromDrawer() {
  if (!state.drawer || !state.current) return;
  const name = $<HTMLInputElement>("#new-tag-name").value.trim();
  if (!name) return;
  const r = await send(`/api/boards/${state.current.board.id}/tags`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, color: state.drawer.newTagColor }),
  });
  if (!r.ok) {
    showToast(r.status === 409 ? `Tag "${name}" already exists on this board.` : `Could not create the tag: ${await r.text()}`);
    return;
  }
  const tag = (await r.json()) as Tag;
  $<HTMLInputElement>("#new-tag-name").value = "";
  await loadBoard(state.current.board.id);
  await toggleCardTag(tag.id);
}
