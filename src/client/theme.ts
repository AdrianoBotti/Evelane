import { PALETTE, PALETTE_SLOTS, PaletteOverrides, slotColor } from "../palette";
import { themeMode, themeSlots, themeTokens, type Theme } from "../themes";
import { $ } from "./dom";
import { getPref, removePref, setPref } from "./prefs";
import { state } from "./state";
import type { BoardData, ThemeChoice } from "./types";

// Theme: follow the system (nothing saved), a saved "light" or "dark", or
// "custom": the open board's active theme (src/themes.ts), skipped by the
// button on a board without one. A custom theme is its tokens set on <html>'s
// own style (the page's CSP allows style attributes, not <style> elements).
// The page's head script applies the choice before the first paint, a custom
// theme from the copy saved under PREF_CUSTOM when it was last applied; this
// keeps <html>, and the toolbar button, in step after that.
export const PREF_THEME = "evelane.theme";
export const PREF_CUSTOM = "evelane.customTheme";

const THEME_ORDER: ThemeChoice[] = ["system", "light", "dark", "custom"];

const THEME_LABEL: Record<ThemeChoice, string> = { system: "System", light: "Light", dark: "Dark", custom: "Custom" };

const THEME_ICON: Record<ThemeChoice, string> = {
  system: '<rect width="20" height="14" x="2" y="3" rx="2" /><path d="M8 21h8M12 17v4" />',
  light:
    '<circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />',
  dark: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />',
  custom:
    '<path d="M12 22a10 10 0 1 1 10-10c0 2.5-2 4-4.5 4H15a2 2 0 0 0-1.5 3.3A1.6 1.6 0 0 1 12 22Z" /><circle cx="7.5" cy="11.5" r="1" /><circle cx="10.5" cy="7.5" r="1" /><circle cx="15.5" cy="7.5" r="1" />',
};

export const systemLight = matchMedia("(prefers-color-scheme: light)");

function themeChoice(): ThemeChoice {
  const saved = getPref(PREF_THEME);
  return saved === "light" || saved === "dark" || saved === "custom" ? saved : "system";
}

// The open board's active theme, if it has one.
export function activeTheme(data: BoardData | null = state.current): Theme | null {
  const id = data?.board.theme_id ?? null;
  return id === null ? null : (data?.themes.find((t) => t.id === id) ?? null);
}

// Light or dark for the built-in colors: the saved choice, else the system's.
export function builtInMode(): "light" | "dark" {
  const choice = themeChoice();
  if (choice === "light" || choice === "dark") return choice;
  return systemLight.matches ? "light" : "dark";
}

// How the board shows a theme's palette: each slot's color as the board has
// it (its own palette, or the standard one) becomes the theme's color for the
// slot. Colors picked by hand map to nothing and stay as they are.
export function slotMapFor(boardPalette: PaletteOverrides | undefined, themePalette: PaletteOverrides): Map<string, string> {
  const map = new Map<string, string>();
  for (const slot of PALETTE_SLOTS) {
    const to = slotColor(themePalette, slot).toLowerCase();
    for (const from of [PALETTE[slot], slotColor(boardPalette, slot)]) {
      if (from.toLowerCase() !== to) map.set(from.toLowerCase(), to);
    }
  }
  return map;
}

// The theme the app is painted with on Custom: the open board's active one,
// except in the Themes view, where the app keeps the one it had when the view
// opened (or the one set active there since) and only the preview shows
// edits; leaving the view applies them.
function appTheme(): Theme | null {
  return state.view === "themes" ? state.themesFrozen : activeTheme();
}

// Whether the button's next press goes to `choice`: Custom only on a board
// with a theme.
function offered(choice: ThemeChoice): boolean {
  return choice !== "custom" || appTheme() !== null;
}

export function applyTheme() {
  const choice = themeChoice();
  const custom = choice === "custom" ? appTheme() : null;
  const root = document.documentElement;
  // The tokens set last time, to take away what the new theme doesn't set.
  for (const name of [...root.style].filter((n) => n.startsWith("--") || n === "color-scheme")) root.style.removeProperty(name);
  if (custom) {
    const tokens = themeTokens(custom.colors);
    const mode = themeMode(custom.colors);
    for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
    root.dataset.theme = mode;
    root.dataset.customTheme = "";
    setPref(PREF_CUSTOM, JSON.stringify({ mode, tokens }));
    state.slotMap = slotMapFor(state.current?.board.palette, themeSlots(custom));
  } else {
    delete root.dataset.customTheme;
    root.dataset.theme = builtInMode();
    // Custom on a board without a theme follows the system: the next page
    // load must not paint another board's theme first.
    if (choice === "custom") removePref(PREF_CUSTOM);
    state.slotMap = new Map();
  }
  let next = choice;
  do next = THEME_ORDER[(THEME_ORDER.indexOf(next) + 1) % THEME_ORDER.length]!;
  while (!offered(next));
  const button = $("#theme-toggle");
  const now =
    choice === "custom" ? (custom ? `Custom (${custom.name})` : "Custom (this board has none: following the system)") : THEME_LABEL[choice];
  const label = `Theme: ${now}. Switch to ${THEME_LABEL[next]}`;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.dataset.theme = choice;
  button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${THEME_ICON[choice]}</svg>`;
}

function choose(choice: ThemeChoice) {
  if (choice === "system") removePref(PREF_THEME);
  else setPref(PREF_THEME, choice);
}

export function cycleTheme() {
  let next = themeChoice();
  do next = THEME_ORDER[(THEME_ORDER.indexOf(next) + 1) % THEME_ORDER.length]!;
  while (!offered(next));
  choose(next);
  applyTheme();
  redrawColors();
}

// Shows the board's active theme now: the button goes to Custom.
export function showCustom() {
  choose("custom");
  applyTheme();
  redrawColors();
}

export function isCustomShown(): boolean {
  return themeChoice() === "custom" && appTheme() !== null;
}

// The theme button is on Custom (whether or not the board has a theme).
export function isCustomChosen(): boolean {
  return themeChoice() === "custom";
}

// Column and tag colors follow the theme's palette: draw them again. Set by
// main.ts, which knows the screens (this module stays a leaf).
let redraw: () => void = () => {};
export function onThemeColorsChange(fn: () => void) {
  redraw = fn;
}
function redrawColors() {
  redraw();
}
