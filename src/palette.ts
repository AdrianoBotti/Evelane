// The default colors offered for columns and tags. A color is data: the server
// stores the hex value on the column or tag, and the client paints it as it is,
// in both themes. So every color here must read in both themes:
// src/design.test.ts checks it against the stylesheet's tokens.
//
// A board can replace any slot with a color of its own (its palette, stored
// on the board as the slots it changed): the swatches then offer that color,
// and new tags pick from it. Tags and columns keep the hex they were given.

export const PALETTE = {
  neutral: "#768097",
  blue: "#427ced",
  green: "#34915d",
  amber: "#b07321",
  purple: "#a163da",
  pink: "#d347b2",
  red: "#dd4f4f",
  teal: "#308d8a",
};

export type PaletteSlot = keyof typeof PALETTE;
export const PALETTE_SLOTS = Object.keys(PALETTE) as PaletteSlot[];

// A board's palette: the slots it changed, each to a hex value like #a1b2c3.
export type PaletteOverrides = Partial<Record<PaletteSlot, string>>;

// Tags get the colored ones; the order is part of how a new tag picks its color.
export const TAG_SLOTS: PaletteSlot[] = ["blue", "green", "amber", "purple", "pink", "red", "teal"];
// Columns also get the neutral one, first, for columns like a backlog.
export const COLUMN_SLOTS: PaletteSlot[] = ["neutral", ...TAG_SLOTS];

export const TAG_PALETTE = TAG_SLOTS.map((s) => PALETTE[s]);
export const COLUMN_PALETTE = COLUMN_SLOTS.map((s) => PALETTE[s]);

// The color a board offers in a slot: its own, else the default.
export function slotColor(overrides: PaletteOverrides | undefined, slot: PaletteSlot): string {
  return overrides?.[slot] ?? PALETTE[slot];
}

const DEFAULT_COLORS = new Set(Object.values(PALETTE));

// The tint behind a tag chip (--tint-bg-chip) is light enough that the main
// text color reads on it whatever the color, but not always the muted one,
// which counts on chips use: too light a color in the dark theme, or too dark
// a one in the light theme. Whether muted text still reads on the tint of
// `hex` in each theme; when it doesn't, the chip shows its count in the main
// text color. The defaults are checked as they are (src/design.test.ts, which
// also checks this rule on a spread of colors); the bounds are relative
// luminances, found from that check, with some margin.
export function mutedTextReads(hex: string): { dark: boolean; light: boolean } {
  if (DEFAULT_COLORS.has(hex.toLowerCase())) return { dark: true, light: true };
  const l = luminance(hex);
  return { dark: l < 0.25, light: l > 0.24 };
}

// WCAG relative luminance of a #rrggbb color.
export function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = ch.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
