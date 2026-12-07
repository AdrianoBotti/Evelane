// Limits shared by the server, which enforces them, and the client, which
// tells the user before a request would be refused.

export const MAX_TAGS_PER_CARD = 10;

// The change journal keeps a board's newest changesets up to this many (and
// none older than 30 days); the History panel lists them all.
export const MAX_CHANGESETS_PER_BOARD = 100;

// Card search (GET /api/boards/:id/cards) returns at most `limit` rows:
// DEFAULT_SEARCH_LIMIT when not given, at most MAX_SEARCH_LIMIT (about 150 KB
// of compact rows, and a bound on the per-card log reads created_by does).
// When more rows match, the response carries NEXT_OFFSET_HEADER with the
// offset of the next page; the body stays a plain array.
export const DEFAULT_SEARCH_LIMIT = 100;
export const MAX_SEARCH_LIMIT = 1000;
export const NEXT_OFFSET_HEADER = "X-Evelane-Next-Offset";

// A column's width is a weight, its share of the row (3 and 1 make 75% and
// 25%), so the layout holds on any screen; 1 by default. The client also keeps
// every column at a minimum width, whatever its weight.
// The range is wide so that the UI, which sets weights proportional to the
// widths it shows, never meets it before a column's minimum width; 3 decimals
// keep a weight within a fraction of a pixel.
export const COLUMN_WIDTH_DEFAULT = 1;
export const COLUMN_WIDTH_MIN = 0.02;
export const COLUMN_WIDTH_MAX = 50;
export function roundColumnWidth(w: number): number {
  return Math.round(w * 1000) / 1000;
}
