// The color swatches of the tag and column popovers and the drawer's new tag:
// the board's palette (src/palette.ts), one swatch per slot, then one more
// for a color of the item's own.
//
// - A click picks the slot's color for the item.
// - Right-click, a long press on touch, or Shift+Enter (and the context-menu
//   key) changes the slot itself, with the color picker (color-editor.ts),
//   drawn under the swatches: saved in the palette showing (the board's, or
//   under a Custom theme the theme's), for future picks; the tags and columns
//   already painted keep their color (the theme's palette recolors them only
//   on screen, see slotMapFor in theme.ts).
// - The last swatch picks any color for this one item, without touching the
//   palette. It shows the item's color when that isn't one of the palette's.
import { PALETTE, PaletteOverrides, PaletteSlot, slotColor } from "../palette";
import { send } from "./api";
import { openColorEditor, restoreColorEditor } from "./color-editor";
import { loadBoard } from "./board";
import { state } from "./state";
import { activeTheme, isCustomShown } from "./theme";
import { themeSlots, type Theme } from "../themes";
import { showToast } from "./toast";

// How long (ms) a touch must stay down to change a slot instead of picking it.
const LONG_PRESS_MS = 500;

const SLOT_NAMES = new Map(Object.keys(PALETTE).map((s) => [s, s[0].toUpperCase() + s.slice(1)]));

export function boardOverrides(): PaletteOverrides {
  return state.current?.board.palette ?? {};
}

// What a color is called: its slot's name for a default color, else its hex.
export function colorName(color: string): string {
  const slot = (Object.keys(PALETTE) as PaletteSlot[]).find((s) => PALETTE[s] === color.toLowerCase());
  return slot ? SLOT_NAMES.get(slot)! : color.toLowerCase();
}

export function colorSwatches(opts: {
  // Which item's swatches these are (one popover's or the drawer's), so an
  // open color picker is drawn again with them after a redraw.
  id: string;
  slots: PaletteSlot[];
  selected: string | null;
  label: string;
  // Picks a color for the item (a slot's, or its own from the last swatch).
  pick: (color: string) => void;
}): HTMLElement {
  const host = document.createElement("div");
  host.className = "swatches";
  const box = document.createElement("div");
  host.appendChild(box);
  box.className = "popover-swatches";
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", opts.label);
  const overrides = boardOverrides();
  // Under a Custom theme the swatches show its palette, but a pick stores the
  // board's color for the slot: the item then shows the theme's color while
  // the theme does, and the board's otherwise.
  const theme = isCustomShown() ? activeTheme() : null;
  const selected = opts.selected?.toLowerCase() ?? null;
  const offered = opts.slots.map((slot) => slotColor(overrides, slot).toLowerCase());
  for (const [i, slot] of opts.slots.entries()) {
    const color = offered[i];
    const shown = theme ? slotColor(themeSlots(theme), slot).toLowerCase() : color;
    const own = theme ? theme.palette[slot] !== undefined : overrides[slot] !== undefined;
    const sw = swatch(shown, selected === color);
    sw.dataset.swatch = slot;
    const name = `${SLOT_NAMES.get(slot)}${own ? ` (${theme ? `theme “${theme.name}”` : "this board"}'s: ${shown})` : ""}`;
    sw.title = `${name}. Right-click, long-press or Shift+Enter to change it`;
    sw.setAttribute("aria-label", name);
    sw.setAttribute("aria-keyshortcuts", "Shift+Enter");
    sw.addEventListener("click", (e) => {
      if (sw.dataset.longPressed) {
        delete sw.dataset.longPressed;
        e.preventDefault();
        return;
      }
      opts.pick(color);
    });
    const change = () =>
      theme
        ? openColorEditor(host, opts.id, slot, `Change ${SLOT_NAMES.get(slot)} for theme “${theme.name}”`, shown, (next) => void setThemeSlot(theme, slot, next))
        : openColorEditor(host, opts.id, slot, `Change ${SLOT_NAMES.get(slot)} for this board`, color, (next) => void setSlot(slot, next));
    sw.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!sw.dataset.touch) {
        change();
        return;
      }
      // A long press, where the browser marks it with a context menu (Android):
      // open from here, as the touch may end in a pointercancel, not a release.
      sw.dataset.longPressed = "1";
      sw.dataset.opened = "1";
      change();
    });
    sw.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.shiftKey) {
        e.preventDefault();
        change();
      }
    });
    onLongPress(sw, change);
    box.appendChild(sw);
  }
  // The item's own color: shown when the palette doesn't offer it.
  const mine = selected !== null && !offered.includes(selected) ? selected : null;
  const other = swatch(mine ?? "", mine !== null);
  other.classList.add("swatch-other");
  other.dataset.swatch = "other";
  other.textContent = mine ? "" : "+";
  const otherName = mine ? `Own color ${mine}` : "Another color";
  other.title = `${otherName}: pick any color for this one only`;
  other.setAttribute("aria-label", other.title);
  other.addEventListener("click", () =>
    openColorEditor(host, opts.id, "other", "A color for this one only", mine ?? selected ?? offered[0], (next) => opts.pick(next)),
  );
  box.appendChild(other);
  restoreColorEditor(host, opts.id);
  return host;
}

function swatch(color: string, isSelected: boolean): HTMLButtonElement {
  const sw = document.createElement("button");
  sw.type = "button";
  sw.className = "swatch" + (isSelected ? " selected" : "");
  if (color) sw.style.background = color;
  sw.setAttribute("aria-pressed", String(isSelected));
  return sw;
}

// A touch held still on the swatch: `run` on release, unless the context
// menu that some browsers send for a long press already opened the picker;
// the click that follows does nothing.
function onLongPress(el: HTMLElement, run: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  el.addEventListener("pointerdown", (e) => {
    delete el.dataset.longPressed;
    delete el.dataset.opened;
    if (e.pointerType === "mouse") return;
    el.dataset.touch = "1";
    timer = setTimeout(() => (el.dataset.longPressed = "1"), LONG_PRESS_MS);
  });
  const stop = () => {
    clearTimeout(timer);
    delete el.dataset.touch;
  };
  el.addEventListener("pointercancel", () => {
    stop();
    // No click follows a cancel: nothing left to swallow.
    delete el.dataset.longPressed;
    delete el.dataset.opened;
  });
  el.addEventListener("pointerleave", stop);
  el.addEventListener("pointerup", () => {
    stop();
    if (el.dataset.longPressed && !el.dataset.opened) run();
    delete el.dataset.opened;
  });
}

async function saveBoardPalette(palette: PaletteOverrides) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const r = await send(`/api/boards/${boardId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ palette }),
  });
  if (!r.ok) showToast(`Could not change the palette: ${await r.text()}`);
  await loadBoard(boardId);
}

export function setSlot(slot: PaletteSlot, color: string) {
  return saveBoardPalette({ ...boardOverrides(), [slot]: color });
}

async function setThemeSlot(theme: Theme, slot: PaletteSlot, color: string) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const r = await send(`/api/themes/${theme.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ palette: { ...theme.palette, [slot]: color } }),
  });
  if (!r.ok) showToast(`Could not change the palette: ${await r.text()}`);
  await loadBoard(boardId);
}
