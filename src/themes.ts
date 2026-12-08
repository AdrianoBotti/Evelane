// A board's themes (the Custom choice of the theme button): the colors a
// person picks, and every other color token of public/style.css derived from
// them. Shared by the server (defaults, validation) and the client (applying a
// theme, the editor's preview and contrast warnings).
//
// A theme stores 7 colors and a palette in two layers: its standard (`base`,
// the slot colors it started with or made standard since) and the slots
// changed from that standard (`palette`). Both hold only the slots that differ
// from src/palette.ts. Whether a theme is light or dark follows from its page
// background, so nothing else needs saving.
import { PALETTE_SLOTS, PaletteOverrides, PaletteSlot, luminance, slotColor } from "./palette";

export const THEME_COLOR_KEYS = ["bg-app", "bg-column", "bg-card", "fg", "fg-muted", "accent", "line"] as const;
export type ThemeColorKey = (typeof THEME_COLOR_KEYS)[number];
export type ThemeColors = Record<ThemeColorKey, string>;

export const THEME_COLOR_LABELS: Record<ThemeColorKey, string> = {
  "bg-app": "Page background",
  "bg-column": "Column",
  "bg-card": "Card",
  fg: "Text",
  "fg-muted": "Muted text",
  accent: "Accent",
  line: "Lines",
};

// The built-in themes' values of the same tokens, as public/style.css has
// them (src/design.test.ts checks that they match): where a new theme starts.
export const BUILT_IN_COLORS: Record<"light" | "dark", ThemeColors> = {
  dark: {
    "bg-app": "#141417",
    "bg-column": "#1b1b20",
    "bg-card": "#25252c",
    fg: "#ececf1",
    "fg-muted": "#a3a3ae",
    accent: "#7080f2",
    line: "#303038",
  },
  light: {
    "bg-app": "#f6f6f3",
    "bg-column": "#ebebe7",
    "bg-card": "#ffffff",
    fg: "#1c1c22",
    "fg-muted": "#54545f",
    accent: "#5563e0",
    line: "#dcdcd6",
  },
};

export const THEME_NAME_MAX = 100;

export interface Theme {
  id: number;
  name: string;
  colors: ThemeColors;
  base: PaletteOverrides;
  palette: PaletteOverrides;
}

// The colors a theme paints each slot with: its changes over its standard.
export function themeSlots(theme: Pick<Theme, "base" | "palette">): PaletteOverrides {
  return { ...theme.base, ...theme.palette };
}

// `palette` without the slots that are the same as in `base`: what a theme
// stores as its changes.
export function changesFrom(palette: PaletteOverrides, base: PaletteOverrides): PaletteOverrides {
  const out: PaletteOverrides = {};
  for (const slot of PALETTE_SLOTS) {
    const c = palette[slot];
    if (c !== undefined && c !== slotColor(base, slot)) out[slot] = c;
  }
  return out;
}

// ---------- Color math (#rrggbb) ----------

type Rgb = [number, number, number];

function rgb(hex: string): Rgb {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

function hexOf([r, g, b]: Rgb): string {
  return "#" + [r, g, b].map((x) => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, "0")).join("");
}

// `a` with `wa` of it over `b` (0..1), like color-mix(in srgb, a wa, b).
export function mixHex(a: string, b: string, wa: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return hexOf([0, 1, 2].map((i) => x[i]! * wa + y[i]! * (1 - wa)) as Rgb);
}

export function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// Light or dark: which of black or white text reads better on the page.
export function themeMode(colors: ThemeColors): "light" | "dark" {
  return luminance(colors["bg-app"]) > 0.179 ? "light" : "dark";
}

// `color` moved toward `toward` in small steps until it reaches `ratio`
// against every one of `against`; `toward` itself if nothing short of it does.
function readable(color: string, toward: string, against: string[], ratio: number): string {
  for (let step = 0; step <= 20; step++) {
    const c = mixHex(toward, color, step / 20);
    if (against.every((b) => contrast(c, b) >= ratio)) return c;
  }
  return toward;
}

// ---------- Tokens ----------

const MODE_TOKENS = {
  dark: { danger: "#e25d5d", ok: "#6fcf8f", overlay: "rgba(6, 6, 10, 0.6)", shadow: "rgba(0, 0, 0, 0.35)" },
  light: { danger: "#cc4444", ok: "#22693b", overlay: "rgba(20, 20, 28, 0.35)", shadow: "rgba(20, 20, 28, 0.1)" },
};

// How much of a column's or tag's color tints a card and a chip, as the
// --tint-bg-card and --tint-bg-chip tokens say (src/design.test.ts checks it).
export const TINT_CARD = 0.05;
export const TINT_CHIP = 0.2;

export const TEXT_RATIO = 4.5; // WCAG AA, normal text
export const GRAPHIC_RATIO = 3; // UI parts and graphics

// The backgrounds of a theme, picked and derived.
function backgrounds(colors: ThemeColors, mode: "light" | "dark") {
  return {
    "bg-app": colors["bg-app"],
    "bg-surface": mode === "dark" ? colors["bg-column"] : colors["bg-card"],
    "bg-column": colors["bg-column"],
    "bg-card": colors["bg-card"],
    "bg-raised": mode === "dark" ? colors["bg-card"] : mixHex(colors["bg-app"], colors["bg-column"], 0.5),
  };
}

// Every color token of the stylesheet for this theme, by custom property
// name, plus color-scheme. Derived colors are nudged until they read.
export function themeTokens(colors: ThemeColors): Record<string, string> {
  const mode = themeMode(colors);
  const bgs = backgrounds(colors, mode);
  const allBgs = Object.values(bgs);
  const { danger, ok, overlay, shadow } = MODE_TOKENS[mode];
  const white = "#ffffff";
  const black = "#000000";
  // Filled buttons carry white text, on the accent darkened as far as that
  // needs; a light accent (yellow, say) would darken past recognition, so it
  // keeps its color and gets black text.
  const darkened = readable(colors.accent, black, [white], TEXT_RATIO);
  const onFill = contrast(darkened, colors.accent) <= 2 ? white : black;
  const away = onFill === white ? black : white;
  const fill = onFill === white ? darkened : readable(colors.accent, white, [black], TEXT_RATIO);
  const tokens: Record<string, string> = {
    "color-scheme": mode,
    ...Object.fromEntries(Object.entries(bgs).map(([k, v]) => [`--${k}`, v])),
    "--fg": colors.fg,
    "--fg-muted": colors["fg-muted"],
    "--fg-accent": readable(colors.accent, colors.fg, allBgs, TEXT_RATIO),
    "--fg-danger": readable(danger, colors.fg, allBgs, TEXT_RATIO),
    "--fg-ok": readable(ok, colors.fg, allBgs, TEXT_RATIO),
    "--fill-accent": fill,
    "--fill-accent-hover": mixHex(away, fill, 0.12),
    "--on-fill": onFill,
    "--line": colors.line,
    "--line-subtle": mixHex(colors.line, colors["bg-column"], 0.6),
    "--line-hover": mixHex(colors.accent, colors.line, 0.5),
    "--accent": colors.accent,
    "--danger": danger,
    "--overlay": overlay,
    "--shadow": shadow,
  };
  return tokens;
}

// ---------- Contrast warnings ----------

// What a fix changes: one of the theme's colors, or a palette slot.
export type FixTarget = { kind: "color"; key: ThemeColorKey } | { kind: "slot"; slot: PaletteSlot };

export interface ContrastIssue {
  what: string; // "Muted text on Column and Card"
  ratio: number; // the worst of the pairs
  needs: number;
  fix: string; // how to fix it, in words
  target?: FixTarget; // the color the suggestion changes, when the theme has it
  suggestion?: string; // a color for it that reads, #rrggbb
}

// A color the board paints with: a palette slot, a column's or a tag's own.
export interface PaintedColor {
  label: string; // "Blue", "tag “bug”"
  color: string;
  slot?: PaletteSlot; // when it is the palette's
}

// The palette a theme offers, slot by slot, as painted colors.
export function paletteColors(palette: PaletteOverrides): PaintedColor[] {
  return PALETTE_SLOTS.map((slot: PaletteSlot) => ({
    label: slot[0]!.toUpperCase() + slot.slice(1),
    color: slotColor(palette, slot),
    slot,
  }));
}

// "A", "A and B", "A, B and C"
function joinNames(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// Black or white, whichever stands out more on these backgrounds: where a
// color has to move to read on them.
function awayFrom(bgs: string[]): "#000000" | "#ffffff" {
  const worst = (c: string) => Math.min(...bgs.map((b) => contrast(c, b)));
  return worst("#000000") >= worst("#ffffff") ? "#000000" : "#ffffff";
}

// The pairs below WCAG AA, one issue per color that fails (naming every
// background it fails on), each with a fix: text on the picked backgrounds,
// text on filled buttons, and each painted color (the palette, the board's
// columns and tags) against the backgrounds and as a tint behind text, the
// way the board uses it (TINT_CARD on a card, TINT_CHIP on a chip).
export function contrastIssues(colors: ThemeColors, painted: PaintedColor[]): ContrastIssue[] {
  const tokens = themeTokens(colors);
  const issues: ContrastIssue[] = [];
  type Bg = [name: string, color: string];
  // `color` against each of `bgs`: an issue naming those it fails on, with a
  // suggestion moved as little as it takes to read on all of them.
  const check = (name: string, color: string, bgs: Bg[], needs: number, fix: (dir: string, suggestion: string) => string, target?: FixTarget) => {
    const failing = bgs.filter(([, bg]) => contrast(color, bg) < needs);
    if (!failing.length) return false;
    const all = bgs.map(([, bg]) => bg);
    const toward = awayFrom(all);
    const suggestion = readable(color, toward, all, needs);
    const dir = toward === "#000000" ? "darker" : "lighter";
    issues.push({
      what: `${name} on ${joinNames(failing.map(([n]) => n))}`,
      ratio: Math.min(...failing.map(([, bg]) => contrast(color, bg))),
      needs,
      fix: fix(dir, suggestion),
      target,
      suggestion,
    });
    return true;
  };
  const plain: Bg[] = [
    ["Page background", colors["bg-app"]],
    ["Column", colors["bg-column"]],
    ["Card", colors["bg-card"]],
  ];
  const fgFails = check("Text", colors.fg, plain, TEXT_RATIO, (dir, c) => `Make Text ${dir}, ${c} for one, or change the backgrounds.`, { kind: "color", key: "fg" });
  const mutedFails = check(
    "Muted text",
    colors["fg-muted"],
    plain,
    TEXT_RATIO,
    (dir, c) => `Make Muted text ${dir}, ${c} for one: it marks notes and hints, so it can stay softer than Text, just not this soft.`,
    { kind: "color", key: "fg-muted" },
  );
  const onFill = tokens["--on-fill"]!;
  if (contrast(onFill, tokens["--fill-accent"]!) < TEXT_RATIO) {
    issues.push({
      what: "Button text on Accent",
      ratio: contrast(onFill, tokens["--fill-accent"]!),
      needs: TEXT_RATIO,
      fix: "Make Accent clearly darker or lighter: filled buttons carry white or black text on it.",
    });
  }
  // A text color that already fails on a plain background fails on its tints
  // too: listing each tint again would only bury the other warnings.
  for (const p of painted) {
    const own = p.slot ? `in the palette` : `(${p.label.startsWith("tag") ? "the tag's" : "the column's"} color, on the board)`;
    check(
      p.label,
      p.color,
      plain.slice(1),
      GRAPHIC_RATIO,
      (dir, c) => `Make ${p.label} ${dir} ${own}, ${c} for one: column dots and tag edges in it hardly show.`,
      p.slot ? { kind: "slot", slot: p.slot } : undefined,
    );
    const tints: Bg[] = [
      [`a card tinted ${p.label}`, mixHex(p.color, colors["bg-column"], TINT_CARD)],
      [`a chip tinted ${p.label}`, mixHex(p.color, colors["bg-card"], TINT_CHIP)],
    ];
    if (!fgFails) {
      check("Text", colors.fg, tints, TEXT_RATIO, (dir, c) => `Make Text ${dir}, ${c} for one, or make ${p.label} ${dir === "darker" ? "lighter" : "darker"} ${own}.`, {
        kind: "color",
        key: "fg",
      });
    }
    if (!mutedFails) {
      check("Muted text", colors["fg-muted"], tints.slice(0, 1), TEXT_RATIO, (dir, c) => `Make Muted text ${dir}, ${c} for one, or make ${p.label} ${dir === "darker" ? "lighter" : "darker"} ${own}.`, {
        kind: "color",
        key: "fg-muted",
      });
    }
  }
  return issues;
}

// ---------- Theme files ----------
// A theme saved to a file, to load into another board or another Evelane:
// its name, colors and palette (both layers), marked as an Evelane theme.

export const THEME_FILE_FORMAT = "evelane-theme";
export const THEME_FILE_VERSION = 1;

export interface ThemeFile {
  format: typeof THEME_FILE_FORMAT;
  version: typeof THEME_FILE_VERSION;
  name: string;
  colors: ThemeColors;
  base: PaletteOverrides;
  palette: PaletteOverrides;
}

export function themeFile(theme: Pick<Theme, "name" | "colors" | "base" | "palette">): ThemeFile {
  return { format: THEME_FILE_FORMAT, version: THEME_FILE_VERSION, name: theme.name, colors: theme.colors, base: theme.base, palette: theme.palette };
}

// A file name for the theme: its name without characters file systems refuse.
export function themeFileName(name: string): string {
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return `${safe || "theme"}.evelane-theme.json`;
}

const HEX = /^#[0-9a-f]{6}$/i;

function readPalette(v: unknown, field: string): PaletteOverrides {
  if (v === undefined) return {};
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${field} must be an object`);
  const out: PaletteOverrides = {};
  for (const [slot, color] of Object.entries(v)) {
    if (!(PALETTE_SLOTS as string[]).includes(slot)) throw new Error(`${field} has an unknown color "${slot}"`);
    if (typeof color !== "string" || !HEX.test(color)) throw new Error(`${field}.${slot} must be a color like #a1b2c3`);
    out[slot as PaletteSlot] = color.toLowerCase();
  }
  return out;
}

// The theme in a file's text, or an Error saying what is wrong with it.
export function parseThemeFile(text: string): Omit<ThemeFile, "format" | "version"> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("It isn't an Evelane theme file");
  }
  if (typeof data !== "object" || data === null || (data as { format?: unknown }).format !== THEME_FILE_FORMAT) {
    throw new Error("It isn't an Evelane theme file");
  }
  const d = data as Record<string, unknown>;
  if (d.version !== THEME_FILE_VERSION) throw new Error("It is a theme file from a newer Evelane");
  const name = typeof d.name === "string" ? d.name.trim().slice(0, THEME_NAME_MAX) : "";
  if (!name) throw new Error("The theme has no name");
  if (typeof d.colors !== "object" || d.colors === null || Array.isArray(d.colors)) throw new Error("The theme has no colors");
  const src = d.colors as Record<string, unknown>;
  const colors = {} as ThemeColors;
  for (const k of THEME_COLOR_KEYS) {
    const c = src[k];
    if (typeof c !== "string" || !HEX.test(c)) throw new Error(`colors.${k} must be a color like #a1b2c3`);
    colors[k] = c.toLowerCase();
  }
  return { name, colors, base: readPalette(d.base, "base"), palette: readPalette(d.palette, "palette") };
}
