import { ActorKind } from "../journal";

export interface BoardRow {
  id: number;
  name: string;
}
export interface ColumnRow {
  id: string;
  board_id: number;
  title: string;
  position: number;
  color: string;
  // The column's share of the row, as a weight (1 by default).
  width: number;
  // 1 when the column's cards show minified by default.
  minified: number;
}
export interface CardRow {
  id: number;
  board_id: number;
  // The card's number on its board (#1, #2...), shown to people. Never reused.
  number: number;
  column_id: string;
  position: number;
  title: string;
  notes: string;
  // UTC ISO 8601 when the card was archived; null while it is on the board.
  archived_at: string | null;
  // How the card shows: "auto" follows its column, "full" or "minified".
  display: CardDisplay;
}

export const CARD_DISPLAYS = ["auto", "full", "minified"] as const;
export type CardDisplay = (typeof CARD_DISPLAYS)[number];

// A card's log: manual entries (kind "note") written by people or agents, and
// automatic events recorded by the server when a card changes.
export type EventKind =
  | "note"
  | "created"
  | "moved"
  | "title"
  | "notes"
  | "tags"
  | "split"
  | "archived"
  | "restored"
  | "snapshot_restored"
  | "undone"
  | "redone";
export interface EventRow {
  id: number;
  card_id: number;
  kind: EventKind;
  text: string;
  // Who: a person or an agent, by name (null for an agent that didn't name
  // itself), the agent's session, and the person an agent acted for.
  author_kind: ActorKind;
  author: string | null;
  session: string | null;
  on_behalf_of: string | null;
  created_at: string;
  // When and by whom a manual entry's text was last changed; null if never
  // edited (edited_by_kind is null for edits made before it was recorded).
  edited_at: string | null;
  edited_by_kind: ActorKind | null;
  edited_by: string | null;
  edited_session: string | null;
  edited_on_behalf_of: string | null;
}

export const EVENT_COLUMNS =
  "id, card_id, kind, text, author_kind, author, session, on_behalf_of, created_at, " +
  "edited_at, edited_by_kind, edited_by, edited_session, edited_on_behalf_of";
export const NOW_ISO = "strftime('%Y-%m-%dT%H:%M:%SZ', 'now')";
