import type { Theme } from "../themes";
import type { ArchiveSortKey, Board, BoardData, Card, CardEvent, Changeset, DrawerState, PopoverTarget, Settings, Snapshot, SnapshotAttempt, UpdateState } from "./types";

export const state = {
  settings: null as Settings | null,
  boards: [] as Board[],
  current: null as BoardData | null,
  filterWith: new Set<number>(),
  filterWithout: new Set<number>(),
  // Who created the cards to show (a card search created_by value), saved with
  // the tag filter, and the cards it matches, read with the board.
  filterCreatedBy: null as string | null,
  creatorIds: null as Set<number> | null,
  // The search box: narrows the cards (board and archive) and the tag chips.
  // A view setting kept in the page only, cleared when another board opens.
  search: "",
  // The board shows its columns, its archive (a list of archived cards), its
  // history (the snapshots that hold it, to restore it from) or its themes
  // (opened from Settings; picking another board keeps this view).
  view: "board" as "board" | "archive" | "history" | "themes",
  // The theme open in the Themes view, per board: a theme id, or "default".
  themeOpen: new Map<number, number | "default">(),
  // The board's active theme when the Themes view opened: what the app keeps
  // showing on Custom until the view closes (only the preview shows edits).
  themesFrozen: null as Theme | null,
  // The Themes view's "New theme" entry is open, on this board.
  themeNew: false,
  // Other boards' themes, to copy from, read when the Themes view opens.
  otherThemes: [] as { board: string; themes: Theme[] }[],
  // What the board paints a stored color with: under a Custom theme, each
  // palette slot's color on the board maps to the theme's color for the slot.
  slotMap: new Map<string, string>(),
  archivedCards: [] as Card[],
  snapshots: [] as Snapshot[], // those holding the open board, newest first
  snapshotFailure: null as SnapshotAttempt | null, // the latest attempt, when it failed
  changesets: [] as Changeset[], // the open board's recent changes, newest first
  // Where the server keeps its data (GET /api/info) and its version (GET
  // /api/version), read once when History opens.
  serverInfo: null as { data_dir: string | null; backup_dir: string | null; version: string } | null,
  archiveSort: { key: "archived", dir: -1 } as { key: ArchiveSortKey; dir: 1 | -1 },
  archiveShown: 100, // rows of the archive table shown so far (archive.ts)
  toastTimer: null as ReturnType<typeof setTimeout> | null,
  toastUndo: null as (() => Promise<void>) | null,
  draggingId: null as number | null,
  draggingEl: null as HTMLElement | null,
  draggingColId: null as string | null,
  draggingColEl: null as HTMLElement | null,
  // A column being resized by its edge: its id, while the pointer is down.
  resizingColId: null as string | null,
  // A board load that arrived while a card was being dragged: redrawing then
  // would pull the board from under the pointer, so it waits for the drop.
  loadAfterDrag: null as number | null,
  drawer: null as DrawerState | null,
  // The open card's log; automatic events are shown only with "details" on.
  logEvents: [] as CardEvent[],
  logDetails: false,
  logRequest: 0,
  editingEntry: null as number | null, // id of the manual entry being edited
  notesTimer: null as ReturnType<typeof setTimeout> | null,
  pendingSaves: 0,
  creating: false,
  splitCard: null as Card | null,
  dialogResolve: null as ((v: boolean) => void) | null,
  dialogReturnFocus: null as HTMLElement | null,
  // The tag filter is saved per board on the server. Saves are chained so rapid
  // toggles reach the server in order; on failure the board is reloaded from it.
  filterSave: Promise.resolve() as Promise<unknown>,
  undoing: false, // Ctrl+Z / Ctrl+Shift+Z in progress (keyboard.ts)
  liveTimer: null as ReturnType<typeof setTimeout> | null,
  lastSnapshot: "", // the board data last rendered
  loadSeq: 0,
  popover: null as PopoverTarget | null,
  // Saves the tag name typed in the popover, if it changed; set while it is open.
  popoverCommit: null as (() => void) | null,
  // The press that closed the popover only closes it (see the drawer's click-outside).
  pressClosedPopover: false,
  // The app's settings, saved as they are entered: Enter or leaving a field
  // saves it, Escape drops what was typed. A refused value stays in its field
  // with the server's reason under it.
  settingsError: null as string | null,
  // Set after a save: the next render shows the saved values, not what was typed.
  settingsSaved: false,
  // The running version (GET /api/version, read at start) and the self-update
  // in Settings (update.ts): nothing is checked until the person asks.
  appVersion: null as string | null,
  update: { phase: "idle" } as UpdateState,
  // Keyboard moves run one after another, each from the board as the previous
  // one left it, so quick presses all count. A held key can't run far ahead.
  keyMoves: Promise.resolve() as Promise<void>,
  keyMovesPending: 0,
  // Opened from the keyboard (focus: true), the drawer takes focus, and Esc
  // gives it back to what opened it: the card, the archive row or the column's +.
  drawerOpener: null as string | null,
};
