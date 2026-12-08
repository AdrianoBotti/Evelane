// Realistic boards for the screenshots, created through the API. Seeding is
// idempotent: every project (screen size, theme) shares one server, and only
// the first one creates the data.

import type { APIRequestContext } from "@playwright/test";
import { PALETTE } from "../../src/palette";

interface Column {
  id: string;
  title: string;
}

interface Card {
  id: number;
  number: number;
  title: string;
  column_id: string;
}

interface BoardData {
  board: { id: number; name: string };
  columns: Column[];
  cards: Card[];
  tags: { id: number; name: string }[];
}

interface CardSpec {
  title: string;
  column: string;
  notes?: string;
  tags?: string[];
  archived?: boolean;
  log?: { text: string; by: "user" | "agent" | "agent-for-user" }[];
}

interface BoardSpec {
  name: string;
  columns: string[];
  tags: { name: string; color: string }[];
  cards: CardSpec[];
}

export const MAIN = "Product roadmap";
export const SECOND = "Website relaunch";
export const EMPTY = "Empty board";
export const WIDE = "Many columns";
export const EDGE = "Edge cases";

/** The card opened in the drawer: notes, several tags, a log. */
export const FEATURED = "Redesign the onboarding flow";
/** Archived and restored again by the toast shot; last in its column. */
export const TOAST_CARD = "Update the dependency list";

const tags = {
  bug: { name: "bug", color: PALETTE.red },
  enhancement: { name: "enhancement", color: PALETTE.blue },
  design: { name: "design", color: PALETTE.purple },
  api: { name: "API", color: PALETTE.blue },
  docs: { name: "docs", color: PALETTE.neutral },
  phase: { name: "Phase 2 — Quick wins and groundwork", color: PALETTE.green },
};

const boards: BoardSpec[] = [
  {
    name: MAIN,
    columns: ["Backlog", "To Do", "In Progress", "Review", "Done"],
    tags: Object.values(tags),
    cards: [
      {
        title: "Export a board as CSV",
        column: "Backlog",
        notes: "Users want to share the board with people who don't run Evelane.",
        tags: ["enhancement"],
      },
      { title: "Keyboard shortcut to create a card", column: "Backlog", tags: ["enhancement", "design"] },
      { title: "Dark mode logo has too little contrast", column: "Backlog", tags: ["bug", "design"] },
      {
        title: "Webhooks when a card changes column",
        column: "Backlog",
        notes:
          "Post a JSON payload to a configured URL whenever a card moves. Needs retries with backoff, a secret for signing the payload, and a log of failed deliveries the user can inspect.\n\nOpen questions: one URL per board or per column? Should archiving count as a move?\n\nOut of scope for now: filtering by tag.",
        tags: ["enhancement", tags.api.name],
      },
      { title: "Document the stats endpoints", column: "To Do", tags: ["docs", tags.api.name] },
      {
        title: "Card count is wrong after a bulk archive",
        column: "To Do",
        notes: "Steps: filter by a tag, archive the column, the header still shows the old count until reload.",
        tags: ["bug", tags.phase.name],
      },
      { title: "Drag cards between boards", column: "To Do", tags: ["enhancement"] },
      {
        title: FEATURED,
        column: "In Progress",
        notes:
          "New users land on an empty board and don't know where to start.\n\n1. Show a short checklist on the first board.\n2. Explain columns and tags in one sentence each.\n3. Offer to create a sample board.",
        tags: ["enhancement", "design", tags.phase.name],
        log: [
          { text: "Started with the empty-board state; checklist next.", by: "agent" },
          { text: "Keep it to three steps, no video.", by: "user" },
          { text: "Moved the sample board option to the end, as agreed.", by: "agent-for-user" },
        ],
      },
      { title: "Search ignores card numbers with a #", column: "In Progress", tags: ["bug"] },
      { title: "Request stats summary by day", column: "Review", tags: ["enhancement", tags.api.name] },
      { title: TOAST_CARD, column: "Review", tags: ["docs"] },
      { title: "Archive table", column: "Done", tags: ["enhancement"] },
      { title: "Close the drawer on a click outside it", column: "Done", tags: ["enhancement", "design"] },
      { title: "Wrap long tag names", column: "Done", tags: ["bug"] },
      { title: "Old onboarding spike", column: "Backlog", tags: ["design"], archived: true },
      { title: "Email digest of changes", column: "Backlog", tags: ["enhancement"], archived: true },
      { title: "Crash when a column name has an emoji", column: "Done", tags: ["bug"], archived: true },
      {
        title: "Move the board settings into a separate page with its own navigation",
        column: "To Do",
        tags: ["enhancement", tags.phase.name],
        archived: true,
      },
    ],
  },
  {
    name: SECOND,
    columns: ["Ideas", "Writing", "Published"],
    tags: [
      { name: "copy", color: PALETTE.amber },
      { name: "SEO", color: PALETTE.blue },
    ],
    cards: [
      { title: "New pricing page", column: "Writing", tags: ["copy"] },
      { title: "Meta descriptions", column: "Ideas", tags: ["SEO"] },
      { title: "About us", column: "Published", tags: ["copy"] },
    ],
  },
  { name: EMPTY, columns: ["To Do", "Doing", "Done"], tags: [], cards: [] },
  {
    name: WIDE,
    columns: ["Inbox", "Triage", "Ready", "Design", "Build", "Test", "Staging", "Released", "Follow-up"],
    tags: [{ name: "ops", color: PALETTE.neutral }],
    cards: [
      { title: "Rotate the API keys", column: "Inbox", tags: ["ops"] },
      { title: "Status page", column: "Design" },
      { title: "Load test the change feed", column: "Test", tags: ["ops"] },
      { title: "Release notes for 0.2", column: "Released" },
    ],
  },
  {
    name: EDGE,
    columns: ["Short", "A column with a rather long name that has to wrap somewhere", "Done"],
    tags: [
      { name: "a", color: PALETTE.red },
      { name: "An unusually long tag name for a tag", color: PALETTE.green },
      { name: "Phase 3 — Polishing the rough edges", color: PALETTE.purple },
      { name: "needs-follow-up-with-the-team", color: PALETTE.neutral },
    ],
    cards: [
      {
        title:
          "A card title that goes on and on because someone pasted a whole sentence into it instead of writing a short summary",
        column: "Short",
        tags: ["a", "An unusually long tag name for a tag", "Phase 3 — Polishing the rough edges", "needs-follow-up-with-the-team"],
      },
      { title: "Supercalifragilisticexpialidocious_identifier_without_spaces_anywhere", column: "Short" },
      {
        title: "Long notes",
        column: "A column with a rather long name that has to wrap somewhere",
        notes: Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of the notes, long enough to wrap on a narrow card.`).join("\n"),
        tags: ["a"],
      },
      { title: "x", column: "Done" },
    ],
  },
];

async function json<T>(res: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
  if (!res.ok()) throw new Error(`${res.url()}: ${res.status()} ${await res.text()}`);
  return (await res.json()) as T;
}

export async function boardData(api: APIRequestContext, id: number): Promise<BoardData> {
  return json<BoardData>(await api.get(`/api/boards/${id}`));
}

async function createBoard(api: APIRequestContext, spec: BoardSpec): Promise<void> {
  const board = await json<{ id: number }>(await api.post("/api/boards", { data: { name: spec.name } }));
  // The starter columns become the spec's columns: rename them in order, add
  // what's missing, delete the rest (all empty on a new board).
  const starter = (await boardData(api, board.id)).columns;
  // Temporary names first, so a new title never clashes with a starter one.
  for (const col of starter) {
    await json(await api.patch(`/api/boards/${board.id}/columns/${col.id}`, { data: { title: `tmp ${col.id}` } }));
  }
  const columns: Record<string, string> = {};
  for (const [i, title] of spec.columns.entries()) {
    const existing = starter[i];
    if (existing) {
      await json(await api.patch(`/api/boards/${board.id}/columns/${existing.id}`, { data: { title } }));
      columns[title] = existing.id;
    } else {
      const col = await json<Column>(await api.post(`/api/boards/${board.id}/columns`, { data: { title } }));
      columns[title] = col.id;
    }
  }
  for (const extra of starter.slice(spec.columns.length)) {
    await json(await api.delete(`/api/boards/${board.id}/columns/${extra.id}`));
  }
  const tagIds: Record<string, number> = {};
  for (const t of spec.tags) {
    tagIds[t.name] = (await json<{ id: number }>(await api.post(`/api/boards/${board.id}/tags`, { data: t }))).id;
  }
  for (const c of spec.cards) {
    const card = await json<Card>(
      await api.post(`/api/boards/${board.id}/cards`, {
        data: {
          title: c.title,
          notes: c.notes ?? "",
          column_id: columns[c.column],
          tag_ids: (c.tags ?? []).map((t) => {
            const id = tagIds[t];
            if (id === undefined) throw new Error(`${spec.name}: unknown tag "${t}" on "${c.title}"`);
            return id;
          }),
        },
      }),
    );
    for (const entry of c.log ?? []) {
      const headers: Record<string, string> = {};
      if (entry.by === "user") headers["X-Evelane-Client"] = "web";
      if (entry.by === "agent-for-user") headers["X-Evelane-On-Behalf"] = "user";
      if (entry.by !== "user") headers["X-Evelane-Agent"] = "opencode/some-model"; // a realistic name length
      await json(await api.post(`/api/cards/${card.id}/events`, { data: { text: entry.text }, headers }));
    }
    if (c.archived) await json(await api.patch(`/api/cards/${card.id}`, { data: { archived: true } }));
  }
}

/** Creates the boards once; returns their ids by name. */
export async function seed(api: APIRequestContext): Promise<Record<string, number>> {
  const ids: Record<string, number> = {};
  for (const spec of boards) {
    let found = await json<{ id: number }[]>(await api.get(`/api/boards?name=${encodeURIComponent(spec.name)}`));
    if (found.length === 0) {
      await createBoard(api, spec);
      found = await json<{ id: number }[]>(await api.get(`/api/boards?name=${encodeURIComponent(spec.name)}`));
    }
    ids[spec.name] = found[0]!.id;
  }
  return ids;
}
