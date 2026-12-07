import { $ } from "./dom";
import { getPref, removePref, setPref } from "./prefs";
import type { ThemeChoice } from "./types";

// Theme: follow the system (nothing saved), or a saved "light" or "dark".
// The page's head script applies it before the first paint; this keeps
// <html data-theme> and the toolbar button in step after that.
export const PREF_THEME = "evelane.theme";

const THEME_ORDER: ThemeChoice[] = ["system", "light", "dark"];

const THEME_LABEL: Record<ThemeChoice, string> = { system: "System", light: "Light", dark: "Dark" };

const THEME_ICON: Record<ThemeChoice, string> = {
  system: '<rect width="20" height="14" x="2" y="3" rx="2" /><path d="M8 21h8M12 17v4" />',
  light:
    '<circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />',
  dark: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />',
};

export const systemLight = matchMedia("(prefers-color-scheme: light)");

function themeChoice(): ThemeChoice {
  const saved = getPref(PREF_THEME);
  return saved === "light" || saved === "dark" ? saved : "system";
}

export function applyTheme() {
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

export function cycleTheme() {
  const next = THEME_ORDER[(THEME_ORDER.indexOf(themeChoice()) + 1) % THEME_ORDER.length]!;
  if (next === "system") removePref(PREF_THEME);
  else setPref(PREF_THEME, next);
  applyTheme();
}
