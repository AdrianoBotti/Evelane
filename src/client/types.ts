import type { PaletteOverrides } from "../palette";
import type { Theme } from "../themes";

export interface Board {
  id: number;
  name: string;
  // The palette slots this board changed (src/palette.ts); {} for the defaults.
  palette?: PaletteOverrides;
  // The board's active theme (Custom on the theme button), null for Default.
  theme_id?: number | null;
}

export interface Card {
  id: number;
  board_id: number;
  number: number; // per board, what people see as #n
  column_id: string;
  position: number;
  title: string;
  notes: string;
  tag_ids: number[];
  archived_at?: string | null; // set only on cards from the archive list
  // How the card shows: "auto" follows its column, else its own choice.
  display: CardDisplay;
}

export type CardDisplay = "auto" | "full" | "minified";

export interface Column {
  id: string;
  title: string;
  color: string;
  // The column's share of the row, a weight (1 by default).
  width: number;
  // Its cards show minified unless a card says otherwise.
  minified: boolean;
}

export interface Tag {
  id: number;
  name: string;
  color: string;
  count: number;
  // Has cards and all of them are archived: shown in the archive, not on the board.
  archived: boolean;
}

export interface CardEvent {
  id: number;
  card_id: number;
  kind: string;
  text: string;
  // Who: a person (the web UI) or an agent, by name; null for an agent that
  // didn't name itself. on_behalf_of names the person an agent acted for.
  author_kind: ActorKind;
  author: string | null;
  session: string | null;
  on_behalf_of: string | null;
  created_at: string;
  edited_at: string | null;
  edited_by_kind: ActorKind | null; // null for edits made before it was recorded
  edited_by: string | null;
  edited_session: string | null;
  edited_on_behalf_of: string | null;
}

export type ActorKind = "human" | "agent";

// GET /api/update: the latest release on GitHub.
export interface UpdateCheck {
  current: string;
  latest: string;
  available: boolean;
  notes_url: string | null;
}
export type UpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "checked"; check: UpdateCheck }
  | { phase: "installing"; version: string }
  | { phase: "restarting"; version: string }
  | { phase: "failed"; message: string };

// App-wide settings (GET /api/settings), read at start.
export interface Settings {
  person_name: string;
  backup_dir: string | null; // where each day's latest snapshot is also copied
  controls_always: boolean; // column and card controls shown without hovering
  show_created_by: boolean; // the filter bar's "Created by" row shown
}

// A copy of the whole database (see src/snapshots.ts).
export interface Snapshot {
  id: string;
  created_at: string;
  reason: string;
  size: number;
  boards: { id: number; name: string; cards: number }[];
}

// The server's latest attempt to take a snapshot (GET /api/snapshots).
export interface SnapshotAttempt {
  at: string;
  reason: string;
  id: string | null;
  error: string | null;
}

// One journaled write (see src/journal.ts), as the History panel lists it.
export interface Changeset {
  id: number;
  at: string;
  author_kind: ActorKind;
  author: string | null;
  session: string | null;
  on_behalf_of: string | null;
  kind: "change" | "undo" | "redo";
  summary: string;
  reverts: number | null;
  reverted_by: number | null;
}

export interface BoardData {
  board: Board;
  columns: Column[];
  cards: Card[];
  tags: Tag[];
  filters: { with: number[]; without: number[]; created_by: string | null };
  themes: Theme[];
  archived_count: number;
}

// Archive table sort: a header click sorts by it, a second click reverses.
export type ArchiveSortKey = "number" | "title" | "column" | "archived";

// The card drawer. In "create" mode the card doesn't exist yet: it is created
// when a title is entered. In "edit" mode every change is saved as it happens.
export interface DrawerState {
  mode: "edit" | "create";
  cardId: number | null;
  cardNumber: number | null; // per-board number shown as #n
  archived: boolean;
  column: string;
  tagIds: number[];
  newTagColor: string;
  // Last values known to be saved, to skip no-op saves.
  savedTitle: string;
  savedNotes: string;
  saveFailed: boolean;
}

export type ThemeChoice = "system" | "light" | "dark" | "custom";

// ---------- Popover ----------
// A small panel anchored to the control that opened it: a column's color, or
// a tag's name, color and actions. Not a window: no backdrop, a
// press outside or Escape closes it, and the board stays as it is.

// "move" is the drawer's column picker: id is the open card's id, 0 for a new card.
// "settings" is the app's settings, from the cog in the sidebar header (id is always 0).
export type PopoverTarget =
  | { kind: "tag"; id: number }
  | { kind: "column"; id: string }
  | { kind: "column-menu"; id: string }
  | { kind: "move"; id: number }
  | { kind: "settings"; id: 0 };
