import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { LOG_KEEP, LOG_MAX_BYTES, STATS_RETENTION_DAYS, createApp, createDb, createLogger, pruneRequestStats } from "./server";
import {
  fileSchemaVersion,
  newestSnapshotUpTo,
  pruneSnapshots,
  restoreDatabase,
  takeSnapshot,
  unchangedSinceLatest,
  type SnapshotInfo,
} from "./snapshots";
import { MIGRATIONS, NewerDatabaseError, SCHEMA_VERSION, migrate, type Migration } from "./db/migrations";
import { journaledColumns, unjournaledColumns } from "./journal";
import { isLoopbackHost } from "./http/guard";
import { MAX_CHANGESETS_PER_BOARD } from "./limits";
import { PALETTE, TAG_SLOTS } from "./palette";
import { BUILT_IN_COLORS } from "./themes";
import { createUpdater } from "./update";
import { fakeGithub, fakeInstall, keyPair } from "./update-fakes";

// ---------- Helpers ----------

interface Board {
  id: number;
  name: string;
}
interface Card {
  id: number;
  board_id: number;
  number: number;
  column_id: string;
  position: number;
  title: string;
  notes: string;
  tag_ids: number[];
}
interface Tag {
  id: number;
  name: string;
  color: string;
  count: number;
  archived: boolean;
}
interface BoardData {
  board: Board;
  columns: { id: string; title: string }[];
  cards: Card[];
  tags: Tag[];
}

function fresh() {
  const db = createDb(":memory:");
  const app = createApp(db, { seed: false });
  return { db, app };
}

type Fresh = ReturnType<typeof fresh>;

// A database file at an older schema version, as that Evelane created it: for
// tests of the migrations after it.
function createDbAt(file: string, version: number): Database {
  const db = new Database(file, { create: true });
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db, MIGRATIONS.slice(0, version));
  return db;
}

async function req(
  app: Fresh["app"],
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return app.request(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function createBoard(app: Fresh["app"], name = "Test Board"): Promise<Board> {
  const r = await req(app, "POST", "/api/boards", { name });
  expect(r.status).toBe(201);
  return r.json();
}

async function createCard(
  app: Fresh["app"],
  boardId: number,
  body: { title?: string; notes?: string; column_id?: string; tag_ids?: number[] } = {},
): Promise<Card> {
  const r = await req(app, "POST", `/api/boards/${boardId}/cards`, body);
  expect(r.status).toBe(201);
  return r.json();
}

async function createTag(
  app: Fresh["app"],
  boardId: number,
  body: { name?: string; color?: string } = {},
): Promise<Tag> {
  const r = await req(app, "POST", `/api/boards/${boardId}/tags`, body);
  expect(r.status).toBe(201);
  return r.json();
}

// ---------- Boards ----------

describe("boards", () => {
  test("finds boards by name, case-insensitively", async () => {
    const { app } = fresh();
    const a = await createBoard(app, "Evelane");
    await createBoard(app, "Other");
    const r = await req(app, "GET", "/api/boards?name=evelane");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual([{ id: a.id, name: "Evelane" }]);
  });

  test("name filter returns every match and an empty array for none", async () => {
    const { app } = fresh();
    const a = await createBoard(app, "Dup");
    const b = await createBoard(app, "dup");
    const all = (await (await req(app, "GET", "/api/boards?name=DUP")).json()) as Board[];
    expect(all.map((x) => x.id)).toEqual([a.id, b.id]);
    expect(await (await req(app, "GET", "/api/boards?name=missing")).json()).toEqual([]);
  });

  test("name filter does not match partial names", async () => {
    const { app } = fresh();
    await createBoard(app, "Evelane");
    expect(await (await req(app, "GET", "/api/boards?name=Eve")).json()).toEqual([]);
  });

  test("lists all boards without a name filter", async () => {
    const { app } = fresh();
    await createBoard(app, "A");
    await createBoard(app, "B");
    const all = (await (await req(app, "GET", "/api/boards")).json()) as Board[];
    expect(all.map((x) => x.name)).toEqual(["A", "B"]);
  });

  test("creates a board and trims its name", async () => {
    const { app } = fresh();
    const board = await createBoard(app, "  Test Board  ");
    expect(board.name).toBe("Test Board");
  });

  test("rejects an empty or whitespace name", async () => {
    const { app } = fresh();
    for (const name of ["", "   "]) {
      const r = await req(app, "POST", "/api/boards", { name });
      expect(r.status).toBe(400);
    }
  });

  test("lists boards in creation order", async () => {
    const { app } = fresh();
    const a = await createBoard(app, "Alpha");
    const b = await createBoard(app, "Beta");
    const r = await req(app, "GET", "/api/boards");
    expect(r.status).toBe(200);
    const boards = (await r.json()) as Board[];
    expect(boards.map((x) => x.name)).toEqual(["Alpha", "Beta"]);
    expect(boards.map((x) => x.id)).toEqual([a.id, b.id]);
  });

  test("returns a board with its columns and cards", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    await createCard(app, board.id, { title: "A card" });
    const r = await req(app, "GET", `/api/boards/${board.id}`);
    expect(r.status).toBe(200);
    const data = (await r.json()) as BoardData;
    expect(data.board.id).toBe(board.id);
    expect(data.columns.map((c) => c.id)).toEqual(["backlog", "todo", "doing", "done"]);
    expect(data.cards).toHaveLength(1);
    expect(data.cards[0].title).toBe("A card");
  });

  test("returns 404 for an unknown board", async () => {
    const { app } = fresh();
    const r = await req(app, "GET", "/api/boards/999");
    expect(r.status).toBe(404);
  });

  test("deletes a board and cascades its cards", async () => {
    const { db, app } = fresh();
    const board = await createBoard(app);
    await createCard(app, board.id, { title: "Doomed" });
    const r = await req(app, "DELETE", `/api/boards/${board.id}`);
    expect(r.status).toBe(200);

    const gone = await req(app, "GET", `/api/boards/${board.id}`);
    expect(gone.status).toBe(404);

    const orphaned = db
      .query("SELECT COUNT(*) AS n FROM cards WHERE board_id = ?")
      .get(board.id) as { n: number };
    expect(orphaned.n).toBe(0);
  });

  test("returns 404 deleting an unknown board", async () => {
    const { app } = fresh();
    expect((await req(app, "DELETE", "/api/boards/999")).status).toBe(404);
  });

  test("renames a board and trims the name", async () => {
    const { app } = fresh();
    const board = await createBoard(app, "Old name");
    const r = await req(app, "PATCH", `/api/boards/${board.id}`, { name: "  New name  " });
    expect(r.status).toBe(200);
    const updated = (await r.json()) as Board;
    expect(updated.name).toBe("New name");

    const list = (await (await req(app, "GET", "/api/boards")).json()) as Board[];
    expect(list.find((b) => b.id === board.id)!.name).toBe("New name");
  });

  test("rejects an empty name on board rename", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    expect((await req(app, "PATCH", `/api/boards/${board.id}`, { name: " " })).status).toBe(400);
  });

  test("returns 404 renaming an unknown board", async () => {
    const { app } = fresh();
    expect((await req(app, "PATCH", "/api/boards/999", { name: "X" })).status).toBe(404);
  });
});

// ---------- Cards ----------

describe("cards", () => {
  test("creates a card in backlog by default", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const card = await createCard(app, board.id, { title: "  First  ", notes: "note" });
    expect(card.column_id).toBe("backlog");
    expect(card.position).toBe(0);
    expect(card.title).toBe("First");
    expect(card.notes).toBe("note");
  });

  test("creates a card in a chosen column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const card = await createCard(app, board.id, { title: "Doing it", column_id: "doing" });
    expect(card.column_id).toBe("doing");
  });

  test("goes to the first column without a column_id, and refuses an unknown one", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    expect((await createCard(app, board.id, { title: "Wherever" })).column_id).toBe("backlog");
    const r = await req(app, "POST", `/api/boards/${board.id}/cards`, { title: "Lost", column_id: "nope" });
    expect(r.status).toBe(400);
    expect(await r.text()).toBe("Column not found");
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards.map((c) => c.title)).toEqual(["Wherever"]);
  });

  test("appends positions within a column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const c1 = await createCard(app, board.id, { title: "One" });
    const c2 = await createCard(app, board.id, { title: "Two" });
    expect([c1.position, c2.position]).toEqual([0, 1]);
  });

  test("rejects a card with an empty title", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const r = await req(app, "POST", `/api/boards/${board.id}/cards`, { title: "  " });
    expect(r.status).toBe(400);
  });

  test("rejects a card on an unknown board", async () => {
    const { app } = fresh();
    const r = await req(app, "POST", "/api/boards/999/cards", { title: "Nowhere" });
    expect(r.status).toBe(404);
  });

  test("updates title and notes in place", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const card = await createCard(app, board.id, { title: "Before" });
    const r = await req(app, "PATCH", `/api/cards/${card.id}`, {
      title: "After",
      notes: "edited",
    });
    expect(r.status).toBe(200);
    const updated = (await r.json()) as Card;
    expect(updated.title).toBe("After");
    expect(updated.notes).toBe("edited");
    expect(updated.column_id).toBe(card.column_id);
    expect(updated.position).toBe(card.position);
  });

  test("moves a card to the end of the target column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const c1 = await createCard(app, board.id, { title: "One" });
    await createCard(app, board.id, { title: "Two" });
    const existing = await createCard(app, board.id, { title: "Already there", column_id: "done" });

    const r = await req(app, "PATCH", `/api/cards/${c1.id}`, { column_id: "done" });
    expect(r.status).toBe(200);
    const moved = (await r.json()) as Card;
    expect(moved.column_id).toBe("done");
    expect(moved.position).toBe(existing.position + 1);
  });

  test("keeps position when patched without a column move", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const c1 = await createCard(app, board.id, { title: "One" });
    await createCard(app, board.id, { title: "Two" });
    const r = await req(app, "PATCH", `/api/cards/${c1.id}`, { title: "Renamed" });
    const updated = (await r.json()) as Card;
    expect(updated.position).toBe(0);
  });

  test("rejects an empty title on patch", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const card = await createCard(app, board.id, { title: "Keep me" });
    const r = await req(app, "PATCH", `/api/cards/${card.id}`, { title: " " });
    expect(r.status).toBe(400);
    const intact = (await req(app, "GET", `/api/boards/${board.id}`)).json() as Promise<BoardData>;
    expect((await intact).cards[0].title).toBe("Keep me");
  });

  test("returns 404 for unknown card on patch and delete", async () => {
    const { app } = fresh();
    expect((await req(app, "PATCH", "/api/cards/999", { title: "x" })).status).toBe(404);
    expect((await req(app, "DELETE", "/api/cards/999")).status).toBe(404);
  });

  test("deletes a card", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const card = await createCard(app, board.id, { title: "Bye" });
    expect((await req(app, "DELETE", `/api/cards/${card.id}`)).status).toBe(200);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards).toHaveLength(0);
  });

  test("lists cards ordered by column then position", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createCard(app, board.id, { title: "A", column_id: "done" });
    const b = await createCard(app, board.id, { title: "B", column_id: "backlog" });
    const c = await createCard(app, board.id, { title: "C", column_id: "backlog" });
    const d = await createCard(app, board.id, { title: "D", column_id: "done" });

    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards.map((x) => x.title)).toEqual(["B", "C", "A", "D"]);
    expect(data.cards.map((x) => x.id)).toEqual([b.id, c.id, a.id, d.id]);
  });
});

// ---------- Tags ----------

describe("tags", () => {
  test("creates a tag with an auto-assigned color", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "Phase 1" });
    expect(tag.name).toBe("Phase 1");
    expect(tag.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  test("creates a tag with a chosen color and trims the name", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "  Urgent  ", color: "#ff0000" });
    expect(tag.name).toBe("Urgent");
    expect(tag.color).toBe("#ff0000");
  });

  test("rejects an empty name", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    expect((await req(app, "POST", `/api/boards/${board.id}/tags`, { name: " " })).status).toBe(400);
  });

  test("rejects duplicate names case-insensitively per board", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    await createTag(app, board.id, { name: "Phase 1" });
    expect((await req(app, "POST", `/api/boards/${board.id}/tags`, { name: "phase 1" })).status).toBe(409);
  });

  test("allows the same tag name on different boards", async () => {
    const { app } = fresh();
    const a = await createBoard(app, "A");
    const b = await createBoard(app, "B");
    await createTag(app, a.id, { name: "Shared" });
    const tag = await createTag(app, b.id, { name: "Shared" });
    expect(tag.id).toBeGreaterThan(0);
  });

  test("board detail includes tags with counts", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "Phase 1" });
    await createCard(app, board.id, { title: "T1", tag_ids: [tag.id] });
    await createCard(app, board.id, { title: "T2", tag_ids: [tag.id] });
    await createCard(app, board.id, { title: "Untagged" });
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.tags).toHaveLength(1);
    expect(data.tags[0].count).toBe(2);
  });

  test("card create accepts a tag and rejects a foreign tag", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const other = await createBoard(app, "Other");
    const tag = await createTag(app, board.id, { name: "Phase 1" });
    const foreign = await createTag(app, other.id, { name: "Foreign" });

    const card = await createCard(app, board.id, { title: "Tagged", tag_ids: [tag.id] });
    expect(card.tag_ids).toEqual([tag.id]);

    const r = await req(app, "POST", `/api/boards/${board.id}/cards`, {
      title: "Nope",
      tag_ids: [foreign.id],
    });
    expect(r.status).toBe(400);
  });

  test("patch sets and clears the tag", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "Phase 1" });
    const card = await createCard(app, board.id, { title: "Task" });

    const set = (await (await req(app, "PATCH", `/api/cards/${card.id}`, { tag_ids: [tag.id] })).json()) as Card;
    expect(set.tag_ids).toEqual([tag.id]);
    const cleared = (await (await req(app, "PATCH", `/api/cards/${card.id}`, { tag_ids: [] })).json()) as Card;
    expect(cleared.tag_ids).toEqual([]);
  });

  test("deleting a tag removes it from its cards", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "Phase 1" });
    const card = await createCard(app, board.id, { title: "Task", tag_ids: [tag.id] });

    expect((await req(app, "DELETE", `/api/tags/${tag.id}`)).status).toBe(200);
    expect((await req(app, "DELETE", `/api/tags/${tag.id}`)).status).toBe(404);

    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.tags).toHaveLength(0);
    expect(data.cards.find((c) => c.id === card.id)!.tag_ids).toEqual([]);
  });

  test("supports multiple tags on a card", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createTag(app, board.id, { name: "A" });
    const b = await createTag(app, board.id, { name: "B" });
    const card = await createCard(app, board.id, { title: "Multi", tag_ids: [a.id, b.id] });
    expect(card.tag_ids).toEqual([a.id, b.id]);

    const moved = (await (await req(app, "PATCH", `/api/cards/${card.id}`, { tag_ids: [b.id] })).json()) as Card;
    expect(moved.tag_ids).toEqual([b.id]);
  });

  test("accepts up to 10 tags on a card and rejects more, on create and on edit", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const ids = [];
    for (let i = 0; i < 11; i++) ids.push((await createTag(app, board.id, { name: `T${i}` })).id);
    const tooMany = await req(app, "POST", `/api/boards/${board.id}/cards`, { title: "Too many", tag_ids: ids });
    expect(tooMany.status).toBe(400);
    expect(await tooMany.text()).toBe("A card can have at most 10 tags");
    const r = await req(app, "POST", `/api/boards/${board.id}/cards`, { title: "Ten", tag_ids: ids.slice(0, 10) });
    expect(r.status).toBe(201);
    const card = (await r.json()) as { id: number; tag_ids: number[] };
    expect(card.tag_ids).toHaveLength(10);
    const edit = await req(app, "PATCH", `/api/cards/${card.id}`, { tag_ids: ids });
    expect(edit.status).toBe(400);
    expect(await edit.text()).toBe("A card can have at most 10 tags");
  });

  test("edits a tag's name and color", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "Phase 1", color: "#111111" });
    const r = await req(app, "PATCH", `/api/tags/${tag.id}`, { name: "  Phase One  ", color: "#222222" });
    expect(r.status).toBe(200);
    const updated = (await r.json()) as Tag;
    expect(updated.name).toBe("Phase One");
    expect(updated.color).toBe("#222222");
  });

  test("rejects a duplicate name on tag edit", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    await createTag(app, board.id, { name: "Phase 1" });
    const other = await createTag(app, board.id, { name: "Phase 2" });
    const r = await req(app, "PATCH", `/api/tags/${other.id}`, { name: "phase 1" });
    expect(r.status).toBe(409);
  });

  test("rejects an empty name on tag edit", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "Phase 1" });
    expect((await req(app, "PATCH", `/api/tags/${tag.id}`, { name: " " })).status).toBe(400);
  });

  test("returns 404 for an unknown tag on edit", async () => {
    const { app } = fresh();
    expect((await req(app, "PATCH", "/api/tags/999", { name: "X" })).status).toBe(404);
  });

  test("rejects an invalid color on tag create", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    for (const color of ["#12345", "red", `red" onmouseover="alert(1)`]) {
      const r = await req(app, "POST", `/api/boards/${board.id}/tags`, { name: "X", color });
      expect(r.status).toBe(400);
    }
  });

  test("rejects an invalid color on tag edit", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "Phase 1" });
    expect((await req(app, "PATCH", `/api/tags/${tag.id}`, { color: "not-a-color" })).status).toBe(400);
  });

  test("patch rejects a foreign tag", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const other = await createBoard(app, "Other");
    const foreign = await createTag(app, other.id, { name: "Foreign" });
    const card = await createCard(app, board.id, { title: "Task" });
    expect((await req(app, "PATCH", `/api/cards/${card.id}`, { tag_ids: [foreign.id] })).status).toBe(400);
  });

  test("counts a card once per tag", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createTag(app, board.id, { name: "A" });
    const b = await createTag(app, board.id, { name: "B" });
    await createCard(app, board.id, { title: "Both", tag_ids: [a.id, b.id] });
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.tags.map((t) => t.count).sort()).toEqual([1, 1]);
  });
});

// ---------- Split ----------

describe("split", () => {
  test("creates tasks tagged with the epic's title and deletes the epic when asked", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const epic = await createCard(app, board.id, { title: "Phase 2 — Voice in" });

    const r = await req(app, "POST", `/api/cards/${epic.id}/split`, {
      tasks: ["Mic capture", "Level meter", "Vosk grammar"],
      column_id: "todo",
      delete_epic: true,
    });
    expect(r.status).toBe(201);
    const result = (await r.json()) as { tags: Tag[]; tasks: { id: number; title: string }[] };
    expect(result.tags[0].name).toBe("Phase 2 — Voice in");
    expect(result.tasks.map((t) => t.title)).toEqual(["Mic capture", "Level meter", "Vosk grammar"]);

    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards.find((c) => c.id === epic.id)).toBeUndefined();
    expect(data.cards).toHaveLength(3);
    for (const c of data.cards) {
      expect(c.tag_ids).toEqual([result.tags[0].id]);
      expect(c.column_id).toBe("todo");
    }
    expect(data.cards.map((c) => c.position)).toEqual([0, 1, 2]);
  });

  test("keeps the epic by default and when delete_epic is false", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    for (const body of [{ tasks: ["Task"] }, { tasks: ["Task"], delete_epic: false }]) {
      const epic = await createCard(app, board.id, { title: "Epic" });
      expect((await req(app, "POST", `/api/cards/${epic.id}/split`, body)).status).toBe(201);
      expect((await req(app, "GET", `/api/cards/${epic.id}`)).status).toBe(200);
    }
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards).toHaveLength(4);
  });

  test("the epic's new tag takes its color from the board's palette", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const mine = Object.fromEntries(TAG_SLOTS.map((slot) => [slot, "#0a0b0c"]));
    await req(app, "PATCH", `/api/boards/${board.id}`, { palette: mine });
    const epic = await createCard(app, board.id, { title: "Painted epic" });
    const r = await req(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["Task"] });
    expect(((await r.json()) as { tags: Tag[] }).tags[0].color).toBe("#0a0b0c");
  });

  test("reuses an existing tag with the epic's title", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "Epic Name", color: "#111111" });
    const epic = await createCard(app, board.id, { title: "Epic Name" });

    const r = await req(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["Task"] });
    const result = (await r.json()) as { tags: Tag[] };
    expect(result.tags[0].id).toBe(tag.id);

    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.tags).toHaveLength(1);
  });

  test("splits an already-tagged card without creating a tag", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "Existing" });
    const epic = await createCard(app, board.id, { title: "Different title", tag_ids: [tag.id] });

    await req(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["Task"] });
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.tags).toHaveLength(1);
    expect(data.cards[0].tag_ids).toEqual([tag.id]);
  });

  test("puts tasks in the epic's column by default, and refuses an unknown column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const epic = await createCard(app, board.id, { title: "Epic", column_id: "doing" });
    const bad = await req(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["Task"], column_id: "nope" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toBe("Column not found");
    expect((await req(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["Task"] })).status).toBe(201);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards.map((c) => [c.title, c.column_id])).toEqual([
      ["Epic", "doing"],
      ["Task", "doing"],
    ]);
  });

  test("rejects empty tasks and unknown cards", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const epic = await createCard(app, board.id, { title: "Epic" });
    expect((await req(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["  "] })).status).toBe(400);
    expect((await req(app, "POST", `/api/cards/999/split`, { tasks: ["Task"] })).status).toBe(404);
  });
});

// ---------- Columns ----------

describe("columns", () => {
  test("seeds the four default columns on a new board", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.columns.map((c) => c.id)).toEqual(["backlog", "todo", "doing", "done"]);
  });

  test("creates a column appended to the end", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const r = await req(app, "POST", `/api/boards/${board.id}/columns`, { title: "Review" });
    expect(r.status).toBe(201);
    const col = (await r.json()) as { id: string; title: string; position: number; color: string };
    expect(col.title).toBe("Review");
    expect(col.position).toBe(4);
    expect(col.color).toMatch(/^#[0-9a-f]{6}$/);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.columns.map((c) => c.title)).toEqual([
      "Backlog",
      "To Do",
      "In Progress",
      "Done",
      "Review",
    ]);
  });

  test("creates a column at a given position", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const r = await req(app, "POST", `/api/boards/${board.id}/columns`, {
      title: "Review",
      position: 2,
    });
    expect(r.status).toBe(201);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.columns.map((c) => c.title)).toEqual([
      "Backlog",
      "To Do",
      "Review",
      "In Progress",
      "Done",
    ]);
  });

  test("rejects a duplicate column title", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    expect(
      (await req(app, "POST", `/api/boards/${board.id}/columns`, { title: "backlog" })).status,
    ).toBe(409);
  });

  test("rejects an empty column title", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    expect(
      (await req(app, "POST", `/api/boards/${board.id}/columns`, { title: " " })).status,
    ).toBe(400);
  });

  test("renames a column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const r = await req(app, "PATCH", `/api/boards/${board.id}/columns/todo`, {
      title: "Working",
    });
    expect(r.status).toBe(200);
    const updated = (await r.json()) as { id: string; title: string };
    expect(updated.id).toBe("todo");
    expect(updated.title).toBe("Working");
  });

  test("creates a column with a chosen color", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const r = await req(app, "POST", `/api/boards/${board.id}/columns`, {
      title: "Review",
      color: "#123456",
    });
    expect(r.status).toBe(201);
    const col = (await r.json()) as { color: string };
    expect(col.color).toBe("#123456");
  });

  test("edits a column's color", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const r = await req(app, "PATCH", `/api/boards/${board.id}/columns/todo`, {
      color: "#ff0000",
    });
    expect(r.status).toBe(200);
    const updated = (await r.json()) as { id: string; title: string; color: string };
    expect(updated.color).toBe("#ff0000");
    expect(updated.title).toBe("To Do");
  });

  test("rejects an invalid color on column create and edit", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    expect(
      (await req(app, "POST", `/api/boards/${board.id}/columns`, { title: "X", color: "red" }))
        .status,
    ).toBe(400);
    expect(
      (await req(app, "PATCH", `/api/boards/${board.id}/columns/todo`, { color: "nope" })).status,
    ).toBe(400);
  });

  test("rejects a duplicate title on rename", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    expect(
      (await req(app, "PATCH", `/api/boards/${board.id}/columns/todo`, { title: "backlog" }))
        .status,
    ).toBe(409);
  });

  test("deletes an empty column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const col = (await (
      await req(app, "POST", `/api/boards/${board.id}/columns`, { title: "Review" })
    ).json()) as { id: string };
    expect((await req(app, "DELETE", `/api/boards/${board.id}/columns/${col.id}`)).status).toBe(
      200,
    );
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.columns.map((c) => c.title)).toEqual(["Backlog", "To Do", "In Progress", "Done"]);
  });

  test("refuses to delete a non-empty column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    await createCard(app, board.id, { title: "In backlog" });
    expect((await req(app, "DELETE", `/api/boards/${board.id}/columns/backlog`)).status).toBe(409);
  });

  test("reorders columns via position", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const r = await req(app, "PATCH", `/api/boards/${board.id}/columns/done`, { position: 0 });
    expect(r.status).toBe(200);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.columns.map((c) => c.id)).toEqual(["done", "backlog", "todo", "doing"]);
  });

  test("returns 404 for column endpoints on an unknown board", async () => {
    const { app } = fresh();
    expect(
      (await req(app, "POST", "/api/boards/999/columns", { title: "X" })).status,
    ).toBe(404);
    expect(
      (await req(app, "PATCH", "/api/boards/999/columns/backlog", { title: "X" })).status,
    ).toBe(404);
    expect((await req(app, "DELETE", "/api/boards/999/columns/backlog")).status).toBe(404);
  });

  test("returns 404 for an unknown column on a real board", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    expect(
      (await req(app, "PATCH", `/api/boards/${board.id}/columns/nope`, { title: "X" })).status,
    ).toBe(404);
    expect((await req(app, "DELETE", `/api/boards/${board.id}/columns/nope`)).status).toBe(404);
  });

  test("refuses to delete the last column of a board", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    for (const id of ["backlog", "todo", "doing"]) {
      expect((await req(app, "DELETE", `/api/boards/${board.id}/columns/${id}`)).status).toBe(200);
    }
    const r = await req(app, "DELETE", `/api/boards/${board.id}/columns/done`);
    expect(r.status).toBe(409);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.columns.map((c) => c.id)).toEqual(["done"]);
  });

  test("renumbers positions after a delete", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    await req(app, "DELETE", `/api/boards/${board.id}/columns/todo`);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as {
      columns: { id: string; position: number }[];
    };
    expect(data.columns.map((c) => [c.id, c.position])).toEqual([
      ["backlog", 0],
      ["doing", 1],
      ["done", 2],
    ]);
  });

  test("new cards default to the first column after reordering", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    await req(app, "PATCH", `/api/boards/${board.id}/columns/done`, { position: 0 });
    const card = await createCard(app, board.id, { title: "X" });
    expect(card.column_id).toBe("done");
  });

  test("creates, moves and splits cards into a custom column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const col = (await (
      await req(app, "POST", `/api/boards/${board.id}/columns`, { title: "Review" })
    ).json()) as { id: string };

    const created = await createCard(app, board.id, { title: "A", column_id: col.id });
    expect(created.column_id).toBe(col.id);

    const other = await createCard(app, board.id, { title: "B" });
    const moved = (await (
      await req(app, "PATCH", `/api/cards/${other.id}`, { column_id: col.id })
    ).json()) as Card;
    expect(moved.column_id).toBe(col.id);

    const epic = await createCard(app, board.id, { title: "Epic" });
    const split = await req(app, "POST", `/api/cards/${epic.id}/split`, {
      tasks: ["T1"],
      column_id: col.id,
    });
    expect(split.status).toBe(201);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards.find((c) => c.title === "T1")?.column_id).toBe(col.id);
  });

  test("columns are scoped to their board", async () => {
    const { app } = fresh();
    const a = await createBoard(app, "A");
    const b = await createBoard(app, "B");
    const col = (await (
      await req(app, "POST", `/api/boards/${a.id}/columns`, { title: "Only on A" })
    ).json()) as { id: string };
    const r = await req(app, "POST", `/api/boards/${b.id}/cards`, { title: "X", column_id: col.id });
    expect(r.status).toBe(400);
    const data = (await (await req(app, "GET", `/api/boards/${b.id}`)).json()) as BoardData;
    expect(data.columns.map((c) => c.title)).not.toContain("Only on A");
  });

  test("deleting a board removes its columns", async () => {
    const { app, db } = fresh();
    const board = await createBoard(app);
    await req(app, "DELETE", `/api/boards/${board.id}`);
    const { n } = db
      .query("SELECT COUNT(*) AS n FROM columns WHERE board_id = ?")
      .get(board.id) as { n: number };
    expect(n).toBe(0);
  });
});

// ---------- Card reorder ----------

describe("reorder", () => {
  test("moves a card within a column by position", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createCard(app, board.id, { title: "A" });
    const b = await createCard(app, board.id, { title: "B" });
    const c = await createCard(app, board.id, { title: "C" });
    const r = await req(app, "PATCH", `/api/cards/${a.id}`, { position: 2 });
    expect(r.status).toBe(200);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    const backlog = data.cards.filter((x) => x.column_id === "backlog");
    expect(backlog.map((x) => x.title)).toEqual(["B", "C", "A"]);
    // Positions are an order, not indexes: strictly increasing.
    const positions = backlog.map((x) => x.position);
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
    expect(new Set(positions).size).toBe(3);
  });

  test("moves a card to the top of a column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createCard(app, board.id, { title: "A" });
    const b = await createCard(app, board.id, { title: "B" });
    const c = await createCard(app, board.id, { title: "C" });
    await req(app, "PATCH", `/api/cards/${c.id}`, { position: 0 });
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards.map((x) => x.title)).toEqual(["C", "A", "B"]);
  });

  test("moves a card across columns at a position", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createCard(app, board.id, { title: "A" });
    await createCard(app, board.id, { title: "D1", column_id: "done" });
    await createCard(app, board.id, { title: "D2", column_id: "done" });
    const r = await req(app, "PATCH", `/api/cards/${a.id}`, { column_id: "done", position: 1 });
    expect(r.status).toBe(200);
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    const done = data.cards.filter((x) => x.column_id === "done");
    expect(done.map((x) => x.title)).toEqual(["D1", "A", "D2"]);
  });

  test("clamps an out-of-range position to the end", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createCard(app, board.id, { title: "A" });
    const b = await createCard(app, board.id, { title: "B" });
    await req(app, "PATCH", `/api/cards/${a.id}`, { position: 99 });
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards.map((x) => x.title)).toEqual(["B", "A"]);
  });

  test("reorders cards inside a custom column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const col = (await (
      await req(app, "POST", `/api/boards/${board.id}/columns`, { title: "Review" })
    ).json()) as { id: string };
    const a = await createCard(app, board.id, { title: "A", column_id: col.id });
    const b = await createCard(app, board.id, { title: "B", column_id: col.id });
    await req(app, "PATCH", `/api/cards/${b.id}`, { position: 0 });
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    const review = data.cards.filter((x) => x.column_id === col.id);
    expect(review.map((x) => x.title)).toEqual(["B", "A"]);
  });
});

// ---------- Persistence ----------

describe("persistence", () => {
  test("survives closing and reopening the database", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);

    const db1 = createDb(file);
    const app1 = createApp(db1, { seed: false });
    const board = await createBoard(app1, "Durable");
    const card = await createCard(app1, board.id, { title: "Still here", notes: "persisted" });
    await req(app1, "PATCH", `/api/cards/${card.id}`, { column_id: "done" });
    db1.close();

    const db2 = createDb(file);
    const app2 = createApp(db2, { seed: false });
    const data = (await (await req(app2, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.board.name).toBe("Durable");
    expect(data.cards).toHaveLength(1);
    expect(data.cards[0].title).toBe("Still here");
    expect(data.cards[0].notes).toBe("persisted");
    expect(data.cards[0].column_id).toBe("done");
    db2.close();

    unlinkSync(file);
  });

  test("seeds only once, when the database is empty", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);

    const db1 = createDb(file);
    createApp(db1, { seed: true });
    const count1 = (await (await req(
      createApp(db1, { seed: true }),
      "GET",
      "/api/boards",
    )).json()) as Board[];
    expect(count1).toHaveLength(1);
    expect(count1[0].name).toBe("Example Board");
    db1.close();

    const db2 = createDb(file);
    createApp(db2, { seed: true }); // seeding again on a populated file must be a no-op
    const count2 = (await (await req(
      createApp(db2, { seed: true }),
      "GET",
      "/api/boards",
    )).json()) as Board[];
    expect(count2).toHaveLength(1);
    db2.close();

    unlinkSync(file);
  });

  test("seed is skipped when disabled", async () => {
    const { app } = fresh();
    const boards = (await (await req(app, "GET", "/api/boards")).json()) as Board[];
    expect(boards).toHaveLength(0);
  });

  test("migrates a pre-tags database without losing cards", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const legacy = new Database(file, { create: true });
    legacy.exec(`
      CREATE TABLE boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        column_id TEXT NOT NULL,
        position REAL NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO boards (name) VALUES ('Legacy');
      INSERT INTO cards (board_id, column_id, position, title, notes) VALUES (1, 'backlog', 0, 'Old card', '');
    `);
    legacy.close();

    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const data = (await (await req(app, "GET", "/api/boards/1")).json()) as BoardData;
    expect(data.board.name).toBe("Legacy");
    expect(data.cards[0].tag_ids).toEqual([]);

    const tag = await createTag(app, 1, { name: "New tag" });
    const tagged = (await (
      await req(app, "PATCH", `/api/cards/${data.cards[0].id}`, { tag_ids: [tag.id] })
    ).json()) as Card;
    expect(tagged.tag_ids).toEqual([tag.id]);
    db.close();

    unlinkSync(file);
  });

  test("backfills default columns for boards created before columns existed", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const legacy = new Database(file, { create: true });
    legacy.exec(`
      CREATE TABLE boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        column_id TEXT NOT NULL,
        position REAL NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO boards (name) VALUES ('Legacy');
      INSERT INTO cards (board_id, column_id, position, title, notes) VALUES (1, 'doing', 0, 'Old card', '');
    `);
    legacy.close();

    const db1 = createDb(file);
    db1.close();
    // Reopening must not duplicate the backfilled columns.
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const data = (await (await req(app, "GET", "/api/boards/1")).json()) as BoardData;
    expect(data.columns.map((c) => c.id)).toEqual(["backlog", "todo", "doing", "done"]);
    expect(data.cards[0].column_id).toBe("doing");
    // board_filters did not exist either: empty filter, and saving one works.
    expect((data as unknown as { filters: unknown }).filters).toEqual({ with: [], without: [], created_by: null });
    const tag = await createTag(app, 1, { name: "t" });
    expect((await req(app, "PUT", "/api/boards/1/filters", { with: [tag.id] })).status).toBe(200);
    db.close();

    unlinkSync(file);
  });

  test("migrates single-tag cards into card_tags", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const legacy = new Database(file, { create: true });
    legacy.exec(`
      CREATE TABLE boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        UNIQUE(board_id, name)
      );
      CREATE TABLE cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        column_id TEXT NOT NULL,
        position REAL NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        tag_id INTEGER REFERENCES tags(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO boards (name) VALUES ('Legacy');
      INSERT INTO tags (board_id, name, color) VALUES (1, 'Old tag', '#111111');
      INSERT INTO cards (board_id, column_id, position, title, notes, tag_id) VALUES (1, 'backlog', 0, 'Old card', '', 1);
    `);
    legacy.close();

    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const data = (await (await req(app, "GET", "/api/boards/1")).json()) as BoardData;
    expect(data.tags).toHaveLength(1);
    expect(data.tags[0].name).toBe("Old tag");
    expect(data.tags[0].count).toBe(1);
    expect(data.cards[0].tag_ids).toEqual([data.tags[0].id]);
    db.close();

    unlinkSync(file);
  });
});

// ---------- Schema versions (src/db/migrations.ts) ----------

describe("schema versions", () => {
  const tempFile = () => join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
  const userVersion = (file: string) => {
    const d = new Database(file, { readonly: true });
    try {
      return (d.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    } finally {
      d.close();
    }
  };

  test("a new database starts at the newest version", () => {
    const file = tempFile();
    createDb(file).close();
    expect(SCHEMA_VERSION).toBe(MIGRATIONS.length);
    expect(userVersion(file)).toBe(SCHEMA_VERSION);
    unlinkSync(file);
  });

  test("a version-0 database in the shape versions began with is brought up to date, its data untouched", async () => {
    const file = tempFile();
    const old = createDbAt(file, 1); // the shape of every database when versions began
    old.exec("INSERT INTO boards (name) VALUES ('Kept')");
    old.exec("INSERT INTO cards (board_id, number, column_id, position, title) VALUES (1, 1, 'backlog', 0, 'card')");
    const board = { id: 1 };
    old.exec("PRAGMA user_version = 0"); // as every database was before versions
    const before = old.query("SELECT * FROM cards").all();
    old.close();
    const db = createDb(file);
    expect(userVersion(file)).toBe(SCHEMA_VERSION);
    // Unchanged, plus the columns later migrations add with their defaults.
    expect(db.query("SELECT * FROM cards").all()).toEqual(before.map((r) => ({ ...(r as object), display: "auto" })));
    const data = (await (await req(createApp(db, { seed: false }), "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.columns.map((c) => c.title)).toEqual(["Backlog", "To Do", "In Progress", "Done"]);
    db.close();
    unlinkSync(file);
  });

  test("migration 2 turns You and Agent into actors, keeping ids, counters and revertible changes", async () => {
    const file = tempFile();
    const old = createDbAt(file, 1);
    old.exec("INSERT INTO boards (id, name) VALUES (1, 'Old')");
    old.exec("INSERT INTO columns (id, board_id, title, position, color) VALUES ('backlog', 1, 'Backlog', 0, '#8b93a7')");
    old.exec("INSERT INTO cards (id, board_id, number, column_id, position, title) VALUES (1, 1, 1, 'backlog', 0, 'Card')");
    old.exec(`INSERT INTO card_events (id, card_id, kind, text, author, on_behalf_of, edited_at, edited_by, edited_on_behalf_of)
      VALUES (1, 1, 'created', 'Created in Backlog', 'You', NULL, NULL, NULL, NULL),
             (2, 1, 'note', 'by an agent', 'Agent', 'You', '2026-12-01T00:00:00Z', 'You', NULL)`);
    old.exec("UPDATE sqlite_sequence SET seq = 10 WHERE name = 'card_events'"); // later entries were deleted
    old.exec(`INSERT INTO changesets (id, board_id, author, on_behalf_of, session, summary, subject)
      VALUES (7, 1, 'Agent', 'You', 's1', 'Added a note to #1 "Card"', 'Added a note to #1 "Card"')`);
    const row = old.query("SELECT json_object('id', id, 'card_id', card_id, 'kind', kind, 'text', text, 'author', author, " +
      "'on_behalf_of', on_behalf_of, 'created_at', created_at, 'edited_at', edited_at, 'edited_by', edited_by, " +
      "'edited_on_behalf_of', edited_on_behalf_of) AS j FROM card_events WHERE id = 2").get() as { j: string };
    old.query("INSERT INTO changes (changeset_id, tbl, row_key, before, after) VALUES (7, 'card_events', '[2]', NULL, ?)").run(row.j);
    old.close();

    const db = createDb(file);
    expect(userVersion(file)).toBe(SCHEMA_VERSION);
    const app = createApp(db, { seed: false });
    const log = await events(app, 1);
    expect(log.map((e) => [e.id, ...authorOf(e), e.on_behalf_of, ...editorOf(e)])).toEqual([
      [1, "human", "You", null, null, null],
      [2, "agent", null, "You", "human", "You"],
    ]);
    const cs = db.query("SELECT author_kind, author, on_behalf_of, session FROM changesets WHERE id = 7").get();
    expect(cs).toEqual({ author_kind: "agent", author: null, on_behalf_of: "You", session: "s1" });
    expect((db.query("SELECT COUNT(*) AS n FROM changes").get() as { n: number }).n).toBe(1); // not cascaded away
    // The agent's session can still undo its change from before the migration.
    const undo = await agentReq(app, "POST", "/api/boards/1/undo", undefined, { "X-Evelane-Session": "s1" });
    expect(undo.status).toBe(200);
    // The note is gone; the undo's own entry gets id 11: ids are never reused.
    expect((await events(app, 1)).map((e) => [e.id, e.kind])).toEqual([
      [1, "created"],
      [11, "undone"],
    ]);
    db.close();
    unlinkSync(file);
  });

  test("migration 4 adds the saved filter's created by part, empty", async () => {
    const file = tempFile();
    const old = createDbAt(file, 3);
    old.exec("INSERT INTO boards (id, name) VALUES (1, 'Old')");
    old.close();
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const data = (await (await req(app, "GET", "/api/boards/1?cards=0")).json()) as { filters: unknown };
    expect(data.filters).toEqual({ with: [], without: [], created_by: null });
    expect((await req(app, "PUT", "/api/boards/1/filters", { created_by: "agent-own" })).status).toBe(200);
    db.close();
    unlinkSync(file);
  });

  test("migration 5 adds column widths and minified flags and card displays, with their defaults", async () => {
    const file = tempFile();
    const old = createDbAt(file, 4);
    old.exec("INSERT INTO boards (id, name) VALUES (1, 'Old')");
    old.exec("INSERT INTO columns (id, board_id, title, position, color) VALUES ('backlog', 1, 'Backlog', 0, '#8b93a7')");
    old.exec("INSERT INTO cards (id, board_id, number, column_id, position, title) VALUES (1, 1, 1, 'backlog', 0, 'Card')");
    old.close();
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const data = (await (await req(app, "GET", "/api/boards/1")).json()) as {
      columns: { width: number; minified: boolean }[];
      cards: { display: string }[];
    };
    expect(data.columns[0]).toMatchObject({ width: 1, minified: false });
    expect(data.cards[0].display).toBe("auto");
    expect((await req(app, "PATCH", "/api/boards/1/columns/backlog", { width: 2, minified: true })).status).toBe(200);
    db.close();
    unlinkSync(file);
  });

  test("migration 6 adds the board's palette, empty (the defaults)", async () => {
    const file = tempFile();
    const old = createDbAt(file, 5);
    old.exec("INSERT INTO boards (id, name) VALUES (1, 'Old')");
    old.close();
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const data = (await (await req(app, "GET", "/api/boards/1?cards=0")).json()) as { board: { palette: unknown } };
    expect(data.board.palette).toEqual({});
    const r = await req(app, "PATCH", "/api/boards/1", { palette: { blue: "#123456" } });
    expect(await r.json()).toEqual({ id: 1, name: "Old", palette: { blue: "#123456" }, theme_id: null });
    db.close();
    unlinkSync(file);
  });

  test("migration 7 adds the board's themes: none, on Default", async () => {
    const file = tempFile();
    const old = createDbAt(file, 6);
    old.exec("INSERT INTO boards (id, name, palette) VALUES (1, 'Old', '{\"red\":\"#aa0000\"}')");
    old.close();
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const data = (await (await req(app, "GET", "/api/boards/1?cards=0")).json()) as { board: unknown; themes: unknown };
    expect(data).toMatchObject({ board: { id: 1, name: "Old", palette: { red: "#aa0000" }, theme_id: null }, themes: [] });
    const t = (await (await req(app, "POST", "/api/boards/1/themes", { name: "New" })).json()) as { id: number };
    expect(await (await req(app, "PATCH", "/api/boards/1", { theme_id: t.id })).json()).toMatchObject({ theme_id: t.id });
    db.close();
    unlinkSync(file);
  });

  test("migration 8 gives each theme a standard palette: the standard colors, its changes kept", async () => {
    const file = tempFile();
    const old = createDbAt(file, 7);
    old.exec("INSERT INTO boards (id, name) VALUES (1, 'Old')");
    old.exec(`INSERT INTO themes (id, board_id, name, colors, palette) VALUES (1, 1, 'Mine', '${JSON.stringify(BUILT_IN_COLORS.dark)}', '{"red":"#aa0000"}')`);
    old.close();
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const data = (await (await req(app, "GET", "/api/boards/1?cards=0")).json()) as { themes: unknown };
    expect(data.themes).toEqual([{ id: 1, name: "Mine", colors: BUILT_IN_COLORS.dark, base: {}, palette: { red: "#aa0000" } }]);
    db.close();
    unlinkSync(file);
  });

  test("migration 3 adds the settings, with their defaults", async () => {
    const file = tempFile();
    createDbAt(file, 2).close();
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    expect(await (await req(app, "GET", "/api/settings")).json()).toEqual({ person_name: "You", backup_dir: null, controls_always: false, show_created_by: false });
    db.close();
    unlinkSync(file);
  });

  test("a database from a newer Evelane is refused and left as it is", () => {
    const file = tempFile();
    const db = createDb(file);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.exec("CREATE TABLE from_the_future (x)");
    db.close();
    let err: unknown;
    try {
      createDb(file);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(NewerDatabaseError);
    expect((err as Error).message).toContain(`schema version ${SCHEMA_VERSION + 1}`);
    expect((err as Error).message).toContain("needs a newer Evelane");
    expect(userVersion(file)).toBe(SCHEMA_VERSION + 1);
    unlinkSync(file);
  });

  test("a migration that rebuilds tables is refused if it leaves rows without their parent", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const steps: Migration[] = [
      {
        version: 1,
        name: "parent and child",
        up: (d) => {
          d.exec("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
          d.exec("CREATE TABLE child (parent_id INTEGER REFERENCES parent(id) ON DELETE CASCADE)");
          d.exec("INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1)");
        },
      },
      {
        version: 2,
        name: "a rebuild that loses the parent",
        rebuildsTables: true,
        up: (d) => {
          d.exec("CREATE TABLE parent_new (id INTEGER PRIMARY KEY)"); // rows not copied
          d.exec("DROP TABLE parent; ALTER TABLE parent_new RENAME TO parent");
        },
      },
    ];
    expect(() => migrate(db, steps)).toThrow("pointing at missing rows (in child)");
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    expect(db.query("SELECT COUNT(*) AS n FROM parent").get()).toEqual({ n: 1 }); // rolled back
    expect((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1); // back on
    db.close();
  });

  test("migration 2 keeps the id counters of tables left empty", async () => {
    const file = tempFile();
    const old = createDbAt(file, 1);
    old.exec("INSERT INTO boards (id, name) VALUES (1, 'Old')");
    old.exec("INSERT INTO columns (id, board_id, title, position, color) VALUES ('backlog', 1, 'Backlog', 0, '#8b93a7')");
    old.exec("INSERT INTO cards (id, board_id, number, column_id, position, title) VALUES (1, 1, 1, 'backlog', 0, 'Card')");
    // Both tables had rows once; all of them are gone now.
    old.exec("INSERT INTO card_events (id, card_id, kind, text, author) VALUES (40, 1, 'note', 'x', 'You')");
    old.exec("INSERT INTO changesets (id, author) VALUES (30, 'You')");
    old.exec("DELETE FROM card_events; DELETE FROM changesets");
    old.close();
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const r = await webReq(app, "POST", "/api/cards/1/events", { text: "new" });
    expect(((await r.json()) as CardEvent).id).toBe(41);
    expect(Number(r.headers.get("X-Evelane-Changeset"))).toBe(31);
    db.close();
    unlinkSync(file);
  });

  test("each migration runs in a transaction: a failing one changes nothing", () => {
    const db = new Database(":memory:");
    const steps: Migration[] = [
      { version: 1, name: "one", up: (d) => d.exec("CREATE TABLE one (x)") },
      {
        version: 2,
        name: "two",
        up: (d) => {
          d.exec("CREATE TABLE two (x)");
          throw new Error("broken migration");
        },
      },
    ];
    expect(() => migrate(db, steps)).toThrow("broken migration");
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
      (t) => t.name,
    );
    expect(tables).toEqual(["one"]); // migration 1 kept, migration 2 rolled back
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    expect(migrate(db, steps.slice(0, 1))).toEqual([]); // nothing left to apply
    db.close();
  });

  test("snapshots keep the schema version; the newest one an older Evelane can open is found", () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-snapshots-"));
    const db = createDb(":memory:");
    const older = takeSnapshot(db, dir, "start", new Date());
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    const newer = takeSnapshot(db, dir, "hourly", new Date(Date.now() + 1000));
    expect(fileSchemaVersion(join(dir, `${older.id}.db`))).toBe(SCHEMA_VERSION);
    expect(fileSchemaVersion(join(dir, `${newer.id}.db`))).toBe(SCHEMA_VERSION + 1);
    expect(newestSnapshotUpTo(dir, SCHEMA_VERSION)?.id).toBe(older.id);
    expect(newestSnapshotUpTo(dir, SCHEMA_VERSION + 1)?.id).toBe(newer.id);
    expect(newestSnapshotUpTo(dir, 0)).toBeNull();
    // A whole-database restore from the newer snapshot is refused.
    const target = join(dir, "target.db");
    createDb(target).close();
    expect(() => restoreDatabase(target, dir, newer.id)).toThrow("newer Evelane");
    expect(restoreDatabase(target, dir, older.id).from).toContain(older.id);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("restoring a board from a snapshot of a newer Evelane is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-snapshots-"));
    const app = createApp(createDb(":memory:"), { seed: false, snapshotDir: dir });
    const board = await createBoard(app, "B");
    const snap = (await (await req(app, "POST", "/api/snapshots")).json()) as SnapshotInfo;
    const f = new Database(join(dir, `${snap.id}.db`));
    f.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    f.close();
    const r = await req(app, "POST", `/api/snapshots/${snap.id}/restore`, { board_id: board.id });
    expect(r.status).toBe(409);
    expect(await r.text()).toContain("newer Evelane");
    rmSync(dir, { recursive: true, force: true });
  });

  test("GET /api/version gives the version and the schema version", async () => {
    const { app } = fresh();
    const r = await req(app, "GET", "/api/version");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ version: "dev", schema_version: SCHEMA_VERSION });
  });
});

// ---------- Card numbers ----------

describe("card numbers", () => {
  test("each board numbers its cards from 1, independent of other boards", async () => {
    const { app } = fresh();
    const a = await createBoard(app, "A");
    const b = await createBoard(app, "B");
    const a1 = await createCard(app, a.id, { title: "a1" });
    const b1 = await createCard(app, b.id, { title: "b1" });
    const a2 = await createCard(app, a.id, { title: "a2" });
    expect([a1.number, a2.number, b1.number]).toEqual([1, 2, 1]);
    const data = (await (await req(app, "GET", `/api/boards/${a.id}`)).json()) as BoardData;
    expect(data.cards.map((c) => [c.title, c.number])).toEqual([["a1", 1], ["a2", 2]]);
  });

  test("numbers are never reused after a delete, and moves keep them", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    await createCard(app, board.id, { title: "1" });
    const second = await createCard(app, board.id, { title: "2" });
    expect((await req(app, "DELETE", `/api/cards/${second.id}`)).status).toBe(200);
    const third = await createCard(app, board.id, { title: "3" });
    expect(third.number).toBe(3);
    const moved = (await (
      await req(app, "PATCH", `/api/cards/${third.id}`, { column_id: "done" })
    ).json()) as Card;
    expect(moved.number).toBe(3);
  });

  test("split numbers the new cards and logs the epic's number", async () => {
    const { app } = fresh();
    const other = await createBoard(app, "Other");
    await createCard(app, other.id, { title: "noise" });
    const board = await createBoard(app);
    const epic = await createCard(app, board.id, { title: "Epic" });
    const r = await req(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["x", "y"] });
    const { tasks } = (await r.json()) as { tasks: { id: number; number: number }[] };
    expect(tasks.map((t) => t.number)).toEqual([2, 3]);
    const log = (await (await req(app, "GET", `/api/cards/${tasks[0].id}/events?all=1`)).json()) as {
      kind: string;
      text: string;
    }[];
    expect(log.find((e) => e.kind === "split")!.text).toBe("Created by split from #1 (Epic)");
  });

  test("numbers existing cards per board when upgrading an old database", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const legacy = new Database(file, { create: true });
    legacy.exec(`
      CREATE TABLE boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        column_id TEXT NOT NULL,
        position REAL NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO boards (name) VALUES ('One'), ('Two');
      INSERT INTO cards (board_id, column_id, title) VALUES
        (1, 'todo', 'one-a'), (2, 'todo', 'two-a'), (1, 'todo', 'gone'), (1, 'todo', 'one-b'), (2, 'todo', 'two-b');
      DELETE FROM cards WHERE title = 'gone';
    `);
    legacy.close();

    createDb(file).close();
    const db = createDb(file); // reopening must not renumber
    const app = createApp(db, { seed: false });
    const one = (await (await req(app, "GET", "/api/boards/1")).json()) as BoardData;
    const two = (await (await req(app, "GET", "/api/boards/2")).json()) as BoardData;
    expect(one.cards.map((c) => [c.title, c.number])).toEqual([["one-a", 1], ["one-b", 2]]);
    expect(two.cards.map((c) => [c.title, c.number])).toEqual([["two-a", 1], ["two-b", 2]]);
    expect((await createCard(app, 1, { title: "new" })).number).toBe(3);
    db.close();

    unlinkSync(file);
  });
});

// ---------- Archive ----------

describe("archive", () => {
  type Full = BoardData & { archived_count: number };
  type Archived = Card & { archived_at: string };
  type LogEntry = { kind: string; text: string; on_behalf_of: string | null };
  const board = async (app: Fresh["app"], id: number) =>
    (await (await req(app, "GET", `/api/boards/${id}`)).json()) as Full;
  const archivedList = async (app: Fresh["app"], id: number) =>
    (await (await req(app, "GET", `/api/boards/${id}/archived`)).json()) as Archived[];
  const log = async (app: Fresh["app"], cardId: number) =>
    (await (await req(app, "GET", `/api/cards/${cardId}/events?all=1`)).json()) as LogEntry[];
  const archive = (app: Fresh["app"], id: number, archived: boolean, extra = {}) =>
    req(app, "PATCH", `/api/cards/${id}`, { archived, ...extra });

  test("an archived card leaves the board and comes back to the end of its column", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const tag = await createTag(app, b.id, { name: "t" });
    const a = await createCard(app, b.id, { title: "a", column_id: "todo", tag_ids: [tag.id] });
    await createCard(app, b.id, { title: "b", column_id: "todo" });

    const r = await archive(app, a.id, true);
    expect(r.status).toBe(200);
    const archived = (await r.json()) as Archived;
    expect(archived.archived_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(archived.number).toBe(a.number);

    let data = await board(app, b.id);
    expect(data.cards.map((c) => c.title)).toEqual(["b"]);
    expect(data.archived_count).toBe(1);
    expect(data.tags[0].count).toBe(0);
    const list = await archivedList(app, b.id);
    expect(list.map((c) => [c.title, c.column_id, c.tag_ids])).toEqual([["a", "todo", [tag.id]]]);

    // Still editable while archived.
    expect((await req(app, "PATCH", `/api/cards/${a.id}`, { notes: "kept" })).status).toBe(200);

    expect((await archive(app, a.id, false)).status).toBe(200);
    data = await board(app, b.id);
    expect(data.cards.map((c) => c.title)).toEqual(["b", "a"]);
    expect(data.archived_count).toBe(0);
    expect(data.tags[0].count).toBe(1);
    const kinds = (await log(app, a.id)).map((e) => [e.kind, e.text]);
    expect(kinds).toContainEqual(["archived", "Archived from To Do"]);
    expect(kinds).toContainEqual(["restored", "Restored to To Do"]);
  });

  test("a tag whose cards are all archived is archived with them", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const only = await createTag(app, b.id, { name: "only" });
    const mixed = await createTag(app, b.id, { name: "mixed" });
    const unused = await createTag(app, b.id, { name: "unused" });
    const a = await createCard(app, b.id, { title: "a", tag_ids: [only.id, mixed.id] });
    const c = await createCard(app, b.id, { title: "c", tag_ids: [mixed.id] });
    const flags = async () =>
      Object.fromEntries((await board(app, b.id)).tags.map((t) => [t.name, [t.count, t.archived]]));

    expect(await flags()).toEqual({ mixed: [2, false], only: [1, false], unused: [0, false] });
    await archive(app, a.id, true);
    // A tag with no cards at all stays on the board: it is new, not archived.
    expect(await flags()).toEqual({ mixed: [1, false], only: [0, true], unused: [0, false] });
    await archive(app, c.id, true);
    expect(await flags()).toEqual({ mixed: [0, true], only: [0, true], unused: [0, false] });

    // Tagging a card on the board brings it back, and so does a restore.
    await req(app, "PATCH", `/api/cards/${(await createCard(app, b.id, { title: "d" })).id}`, { tag_ids: [mixed.id] });
    await archive(app, a.id, false);
    expect(await flags()).toEqual({ mixed: [2, false], only: [1, false], unused: [0, false] });
  });

  test("archived cards don't take part in positions", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const x = await createCard(app, b.id, { title: "x", column_id: "todo" });
    await createCard(app, b.id, { title: "y", column_id: "todo" });
    const z = await createCard(app, b.id, { title: "z", column_id: "todo" });
    await archive(app, x.id, true);
    // Position 0 among visible cards puts z before y, whatever x's old slot was.
    await req(app, "PATCH", `/api/cards/${z.id}`, { position: 0 });
    expect((await board(app, b.id)).cards.map((c) => c.title)).toEqual(["z", "y"]);
  });

  test("restore can target another column and position", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const a = await createCard(app, b.id, { title: "a", column_id: "done" });
    await createCard(app, b.id, { title: "t1", column_id: "todo" });
    await archive(app, a.id, true);
    const r = await archive(app, a.id, false, { column_id: "todo", position: 0 });
    expect(r.status).toBe(200);
    const data = await board(app, b.id);
    expect(data.cards.filter((c) => c.column_id === "todo").map((c) => c.title)).toEqual(["a", "t1"]);
    const entries = await log(app, a.id);
    expect(entries.at(-1)).toMatchObject({ kind: "restored", text: "Restored to To Do" });
    expect(entries.some((e) => e.kind === "moved")).toBe(false);
  });

  test("an archived card can't be moved or split, and archived must be a boolean", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const a = await createCard(app, b.id, { title: "a" });
    expect((await archive(app, a.id, true, { column_id: "done" })).status).toBe(409);
    await archive(app, a.id, true);
    expect((await req(app, "PATCH", `/api/cards/${a.id}`, { column_id: "done" })).status).toBe(409);
    expect((await req(app, "PATCH", `/api/cards/${a.id}`, { position: 0 })).status).toBe(409);
    expect((await req(app, "POST", `/api/cards/${a.id}/split`, { tasks: ["x"] })).status).toBe(409);
    expect((await req(app, "PATCH", `/api/cards/${a.id}`, { archived: "yes" })).status).toBe(400);
    // Archiving twice keeps the first date and logs once.
    const before = (await archivedList(app, b.id))[0].archived_at;
    expect((await archive(app, a.id, true)).status).toBe(200);
    expect((await archivedList(app, b.id))[0].archived_at).toBe(before);
    expect((await log(app, a.id)).filter((e) => e.kind === "archived")).toHaveLength(1);
  });

  test("a column holding only archived cards can be deleted; they move to the first column", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const a = await createCard(app, b.id, { title: "a", column_id: "doing" });
    expect((await req(app, "DELETE", `/api/boards/${b.id}/columns/doing`)).status).toBe(409);
    await archive(app, a.id, true);
    expect((await req(app, "DELETE", `/api/boards/${b.id}/columns/doing`)).status).toBe(200);
    expect((await archivedList(app, b.id))[0].column_id).toBe("backlog");
    await archive(app, a.id, false);
    expect((await board(app, b.id)).cards[0].column_id).toBe("backlog");
  });

  test("bulk archive by tag, by column, or both, and bulk restore undoes it", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const other = await createBoard(app, "Other");
    const tag = await createTag(app, b.id, { name: "old" });
    const d1 = await createCard(app, b.id, { title: "d1", column_id: "done" });
    const d2 = await createCard(app, b.id, { title: "d2", column_id: "done", tag_ids: [tag.id] });
    const t1 = await createCard(app, b.id, { title: "t1", column_id: "todo", tag_ids: [tag.id] });
    await createCard(app, other.id, { title: "elsewhere", column_id: "done" });

    let r = await req(app, "POST", `/api/boards/${b.id}/archive`, { tag_id: tag.id, column_id: "done" });
    expect(await r.json()).toEqual({ ids: [d2.id] });
    r = await req(app, "POST", `/api/boards/${b.id}/archive`, { column_id: "done" });
    expect(await r.json()).toEqual({ ids: [d1.id] });
    r = await req(app, "POST", `/api/boards/${b.id}/archive`, { tag_id: tag.id });
    expect(await r.json()).toEqual({ ids: [t1.id] });
    expect((await board(app, b.id)).cards).toHaveLength(0);
    expect((await board(app, other.id)).cards).toHaveLength(1);

    const undo = await req(app, "POST", `/api/boards/${b.id}/restore`, { card_ids: [t1.id, d2.id, d1.id] });
    expect(undo.status).toBe(200);
    expect(((await undo.json()) as { ids: number[] }).ids).toEqual([t1.id, d1.id, d2.id]);
    const data = await board(app, b.id);
    expect(data.cards.map((c) => c.title)).toEqual(["t1", "d1", "d2"]); // old order kept
    // A card deleted after the bulk archive doesn't block undoing the others.
    await req(app, "POST", `/api/boards/${b.id}/archive`, { column_id: "done" });
    await req(app, "DELETE", `/api/cards/${d1.id}`);
    const partial = await req(app, "POST", `/api/boards/${b.id}/restore`, { card_ids: [d1.id, d2.id] });
    expect(await partial.json()).toEqual({ ids: [d2.id] });
    // Restoring cards already on the board does nothing.
    const again = await req(app, "POST", `/api/boards/${b.id}/restore`, { card_ids: [t1.id] });
    expect(await again.json()).toEqual({ ids: [] });
  });

  test("bulk routes validate their input", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const other = await createBoard(app, "Other");
    const foreignTag = await createTag(app, other.id, { name: "x" });
    const foreignCard = await createCard(app, other.id, { title: "x" });
    const archiveReq = (body: unknown) => req(app, "POST", `/api/boards/${b.id}/archive`, body);
    expect((await archiveReq({})).status).toBe(400);
    expect((await archiveReq({ tag_id: foreignTag.id })).status).toBe(400);
    expect((await archiveReq({ column_id: "nope" })).status).toBe(400);
    expect((await req(app, "POST", "/api/boards/999/archive", { column_id: "todo" })).status).toBe(404);
    const restoreReq = (body: unknown) => req(app, "POST", `/api/boards/${b.id}/restore`, body);
    expect((await restoreReq({})).status).toBe(400);
    expect((await restoreReq({ card_ids: [] })).status).toBe(400);
    expect((await restoreReq({ card_ids: ["x"] })).status).toBe(400);
    // Ids that aren't archived cards of this board are skipped, not an error.
    const r = await restoreReq({ card_ids: [foreignCard.id, 99999] });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ids: [] });
    expect((await req(app, "GET", "/api/boards/999/archived")).status).toBe(404);
  });

  test("the on-behalf header marks archive and restore events", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const a = await createCard(app, b.id, { title: "a", column_id: "done" });
    const headers = { "Content-Type": "application/json", "X-Evelane-On-Behalf": "user" };
    await app.request(`/api/boards/${b.id}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({ column_id: "done" }),
    });
    const entry = (await log(app, a.id)).find((e) => e.kind === "archived")!;
    expect(entry.on_behalf_of).toBe("You");
  });

  test("adds archived_at when upgrading an old database", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const legacy = new Database(file, { create: true });
    legacy.exec(`
      CREATE TABLE boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        next_card_number INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        number INTEGER NOT NULL,
        column_id TEXT NOT NULL,
        position REAL NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO boards (name, next_card_number) VALUES ('Legacy', 2);
      INSERT INTO cards (board_id, number, column_id, title) VALUES (1, 1, 'todo', 'Old card');
    `);
    legacy.close();

    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const data = await board(app, 1);
    expect(data.cards.map((c) => c.title)).toEqual(["Old card"]);
    expect(data.archived_count).toBe(0);
    expect((await archive(app, data.cards[0].id, true)).status).toBe(200);
    expect((await archivedList(app, 1)).map((c) => c.title)).toEqual(["Old card"]);
    db.close();

    unlinkSync(file);
  });
});

// ---------- Board filters ----------

describe("board filters", () => {
  type Filters = { with: number[]; without: number[]; created_by: string | null };
  const getFilters = async (app: Fresh["app"], id: number) =>
    ((await (await req(app, "GET", `/api/boards/${id}`)).json()) as { filters: Filters }).filters;

  test("saves who created the cards as part of the filter; a save without it clears it", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "a" });
    const put = (body: unknown) => req(app, "PUT", `/api/boards/${board.id}/filters`, body);
    const r = await put({ with: [tag.id], created_by: " agent-for:Ada " });
    expect(await r.json()).toEqual({ with: [tag.id], without: [], created_by: "agent-for:Ada" });
    expect(await getFilters(app, board.id)).toEqual({ with: [tag.id], without: [], created_by: "agent-for:Ada" });
    for (const bad of ["robot", 5]) {
      const refused = await put({ created_by: bad });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain("created_by");
    }
    expect((await getFilters(app, board.id)).created_by).toBe("agent-for:Ada"); // unchanged
    await put({ with: [tag.id] });
    expect((await getFilters(app, board.id)).created_by).toBeNull();
    await put({ created_by: "human" });
    await put({ created_by: null });
    expect((await getFilters(app, board.id)).created_by).toBeNull();
  });

  test("a deleted board comes back with its saved created-by filter on undo", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    await req(app, "PUT", `/api/boards/${board.id}/filters`, { created_by: "human" });
    const del = await req(app, "DELETE", `/api/boards/${board.id}`);
    expect(del.status).toBe(200);
    const revert = await req(app, "POST", `/api/changesets/${del.headers.get("X-Evelane-Changeset")}/revert`);
    expect(revert.status).toBe(200);
    expect((await getFilters(app, board.id)).created_by).toBe("human");
  });

  test("a new board has an empty filter", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    expect(await getFilters(app, board.id)).toEqual({ with: [], without: [], created_by: null });
  });

  test("saves the filter and returns it with the board", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createTag(app, board.id, { name: "a" });
    const b = await createTag(app, board.id, { name: "b" });
    const r = await req(app, "PUT", `/api/boards/${board.id}/filters`, { with: [a.id], without: [b.id] });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ with: [a.id], without: [b.id], created_by: null });
    expect(await getFilters(app, board.id)).toEqual({ with: [a.id], without: [b.id], created_by: null });
  });

  test("a save replaces the previous filter; missing lists mean empty", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createTag(app, board.id, { name: "a" });
    await req(app, "PUT", `/api/boards/${board.id}/filters`, { with: [a.id] });
    await req(app, "PUT", `/api/boards/${board.id}/filters`, { without: [a.id] });
    expect(await getFilters(app, board.id)).toEqual({ with: [], without: [a.id], created_by: null });
    await req(app, "PUT", `/api/boards/${board.id}/filters`, {});
    expect(await getFilters(app, board.id)).toEqual({ with: [], without: [], created_by: null });
  });

  test("filters are kept per board", async () => {
    const { app } = fresh();
    const b1 = await createBoard(app, "One");
    const b2 = await createBoard(app, "Two");
    const t1 = await createTag(app, b1.id, { name: "t" });
    await req(app, "PUT", `/api/boards/${b1.id}/filters`, { with: [t1.id] });
    expect(await getFilters(app, b2.id)).toEqual({ with: [], without: [], created_by: null });
  });

  test("rejects unknown tags, other boards' tags, overlaps and non-arrays", async () => {
    const { app } = fresh();
    const board = await createBoard(app, "One");
    const other = await createBoard(app, "Two");
    const a = await createTag(app, board.id, { name: "a" });
    const foreign = await createTag(app, other.id, { name: "f" });
    const put = (body: unknown) => req(app, "PUT", `/api/boards/${board.id}/filters`, body);
    expect((await put({ with: [9999] })).status).toBe(400);
    expect((await put({ with: [foreign.id] })).status).toBe(400);
    expect((await put({ with: [a.id], without: [a.id] })).status).toBe(400);
    expect((await put({ with: "a" })).status).toBe(400);
    expect(await getFilters(app, board.id)).toEqual({ with: [], without: [], created_by: null });
  });

  test("returns 404 for an unknown board", async () => {
    const { app } = fresh();
    expect((await req(app, "PUT", "/api/boards/999/filters", { with: [] })).status).toBe(404);
  });

  test("deleting a tag removes it from the filter", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createTag(app, board.id, { name: "a" });
    const b = await createTag(app, board.id, { name: "b" });
    await req(app, "PUT", `/api/boards/${board.id}/filters`, { with: [a.id], without: [b.id] });
    await req(app, "DELETE", `/api/tags/${a.id}`);
    expect(await getFilters(app, board.id)).toEqual({ with: [], without: [b.id], created_by: null });
  });

  test("deleting a board removes its filter rows", async () => {
    const { app, db } = fresh();
    const board = await createBoard(app);
    const a = await createTag(app, board.id, { name: "a" });
    await req(app, "PUT", `/api/boards/${board.id}/filters`, { with: [a.id] });
    await req(app, "DELETE", `/api/boards/${board.id}`);
    const { n } = db.query("SELECT COUNT(*) AS n FROM board_filters").get() as { n: number };
    expect(n).toBe(0);
  });
});

// ---------- Card log ----------

interface CardEvent {
  id: number;
  card_id: number;
  kind: string;
  text: string;
  author_kind: "human" | "agent";
  author: string | null;
  session: string | null;
  on_behalf_of: string | null;
  created_at: string;
  edited_at: string | null;
  edited_by_kind: "human" | "agent" | null;
  edited_by: string | null;
  edited_session: string | null;
  edited_on_behalf_of: string | null;
}

// [kind, name] of who wrote an entry, and of who last edited it.
const authorOf = (e: CardEvent) => [e.author_kind, e.author];
const editorOf = (e: CardEvent) => [e.edited_by_kind, e.edited_by];

async function events(app: Fresh["app"], cardId: number, all = true): Promise<CardEvent[]> {
  const r = await req(app, "GET", `/api/cards/${cardId}/events${all ? "?all=1" : ""}`);
  expect(r.status).toBe(200);
  return r.json();
}

function webReq(app: Fresh["app"], method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json", "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("card log", () => {
  test("records card creation with the column title", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A", column_id: "todo" });
    const log = await events(app, card.id);
    expect(log.map((e) => [e.kind, e.text, ...authorOf(e)])).toEqual([["created", "Created in To Do", "agent", null]]);
    expect(log[0].created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });

  test("the web client is logged as the person, any other client as an agent named by its headers", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const r = await webReq(app, "POST", `/api/boards/${b.id}/cards`, { title: "A" });
    const card = (await r.json()) as Card;
    await req(app, "PATCH", `/api/cards/${card.id}`, { title: "B" });
    await agentReq(app, "PATCH", `/api/cards/${card.id}`, { title: "C" }, { "X-Evelane-Agent": " tool/model ", "X-Evelane-Session": "s1" });
    expect((await events(app, card.id)).map((e) => [e.author_kind, e.author, e.session])).toEqual([
      ["human", "You", null],
      ["agent", null, null], // an agent that didn't name itself
      ["agent", "tool/model", "s1"],
    ]);
  });

  test("X-Evelane-Client: web counts as the web UI only with Sec-Fetch-Site: same-origin", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    const post = (text: string, headers: Record<string, string>) =>
      app.request(`/api/cards/${card.id}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ text }),
      });
    await post("header only", { "X-Evelane-Client": "web", "X-Evelane-Agent": "a/b" });
    await post("cross-site", { "X-Evelane-Client": "web", "Sec-Fetch-Site": "cross-site" });
    await post("same-site", { "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-site" });
    await post("fetch site only", { "Sec-Fetch-Site": "same-origin" });
    await post("both", { "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" });
    const notes = (await events(app, card.id)).filter((e) => e.kind === "note");
    expect(notes.map((e) => [e.text, e.author_kind, e.author])).toEqual([
      ["header only", "agent", "a/b"],
      ["cross-site", "agent", null],
      ["same-site", "agent", null],
      ["fetch site only", "agent", null],
      ["both", "human", "You"],
    ]);
  });

  test("the person's name comes from the person_name setting, as it was at the time", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    await webReq(app, "POST", `/api/cards/${card.id}/events`, { text: "one" });
    expect((await req(app, "PATCH", "/api/settings", { person_name: " Adriano " })).status).toBe(200);
    await webReq(app, "POST", `/api/cards/${card.id}/events`, { text: "two" });
    await app.request(`/api/cards/${card.id}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Evelane-On-Behalf": "user", "X-Evelane-Agent": "a/b" },
      body: JSON.stringify({ text: "three" }),
    });
    expect((await events(app, card.id, false)).map((e) => [e.text, e.author, e.on_behalf_of])).toEqual([
      ["one", "You", null],
      ["two", "Adriano", null],
      ["three", "a/b", "Adriano"],
    ]);
  });

  test("ignores an author field on manual entries", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    const r = await req(app, "POST", `/api/cards/${card.id}/events`, { text: "hi", author: "You" });
    expect(authorOf((await r.json()) as CardEvent)).toEqual(["agent", null]);
  });

  test("logs moves, edits and tag changes but not reorders or no-op saves", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t1 = await createTag(app, b.id, { name: "bug" });
    const t2 = await createTag(app, b.id, { name: "next" });
    const card = await createCard(app, b.id, { title: "A", tag_ids: [t1.id] });
    await createCard(app, b.id, { title: "Other" });
    await req(app, "PATCH", `/api/cards/${card.id}`, { position: 1 }); // reorder
    await req(app, "PATCH", `/api/cards/${card.id}`, { title: "A", notes: "" }); // no change
    await req(app, "PATCH", `/api/cards/${card.id}`, { column_id: "backlog" }); // same column
    await req(app, "PATCH", `/api/cards/${card.id}`, { column_id: "doing" });
    await req(app, "PATCH", `/api/cards/${card.id}`, { title: "B", notes: "secret text" });
    await req(app, "PATCH", `/api/cards/${card.id}`, { tag_ids: [t2.id] });
    await req(app, "PATCH", `/api/cards/${card.id}`, { tag_ids: [t2.id] }); // no change
    const log = await events(app, card.id);
    expect(log.map((e) => [e.kind, e.text])).toEqual([
      ["created", "Created in Backlog"],
      ["moved", "Moved from Backlog to In Progress"],
      ["title", "Title edited"],
      ["notes", "Notes edited"],
      ["tags", "Tags changed: added next; removed bug"],
    ]);
    expect(JSON.stringify(log)).not.toContain("secret");
  });

  test("returns manual entries only by default, oldest first", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    for (const text of ["first", "  second  "]) {
      const r = await req(app, "POST", `/api/cards/${card.id}/events`, { text });
      expect(r.status).toBe(201);
    }
    await req(app, "PATCH", `/api/cards/${card.id}`, { title: "B" });
    expect((await events(app, card.id, false)).map((e) => e.text)).toEqual(["first", "second"]);
    expect((await events(app, card.id)).map((e) => e.kind)).toEqual(["created", "note", "note", "title"]);
  });

  test("rejects empty entries and unknown cards", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    expect((await req(app, "POST", `/api/cards/${card.id}/events`, { text: "  " })).status).toBe(400);
    expect((await req(app, "POST", `/api/cards/${card.id}/events`, { text: 5 })).status).toBe(400);
    expect((await req(app, "POST", "/api/cards/999/events", { text: "x" })).status).toBe(404);
    expect((await req(app, "GET", "/api/cards/999/events")).status).toBe(404);
  });

  test("deletes manual entries; automatic events are permanent", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    const other = await createCard(app, b.id, { title: "B" });
    const note = (await (
      await req(app, "POST", `/api/cards/${card.id}/events`, { text: "x" })
    ).json()) as CardEvent;
    const created = (await events(app, card.id))[0];
    expect((await req(app, "DELETE", `/api/cards/${card.id}/events/${created.id}`)).status).toBe(409);
    expect((await req(app, "DELETE", `/api/cards/${other.id}/events/${note.id}`)).status).toBe(404);
    expect((await req(app, "DELETE", `/api/cards/${card.id}/events/${note.id}`)).status).toBe(200);
    expect((await req(app, "DELETE", `/api/cards/${card.id}/events/${note.id}`)).status).toBe(404);
    expect((await events(app, card.id)).map((e) => e.kind)).toEqual(["created"]);
  });

  test("edits a manual entry, keeping author and time and marking it edited", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    const r = await webReq(app, "POST", `/api/cards/${card.id}/events`, { text: "draft" });
    const note = (await r.json()) as CardEvent;
    expect(note.edited_at).toBeNull();
    expect(editorOf(note)).toEqual([null, null]);

    const same = await req(app, "PATCH", `/api/cards/${card.id}/events/${note.id}`, { text: " draft " });
    expect(((await same.json()) as CardEvent).edited_at).toBeNull(); // unchanged text is not an edit

    // An agent edits an entry written in the web UI.
    const e = await req(app, "PATCH", `/api/cards/${card.id}/events/${note.id}`, { text: "  final  " });
    expect(e.status).toBe(200);
    const edited = (await e.json()) as CardEvent;
    expect(edited.text).toBe("final");
    expect(authorOf(edited)).toEqual(["human", "You"]);
    expect(edited.created_at).toBe(note.created_at);
    expect(editorOf(edited)).toEqual(["agent", null]);
    expect(edited.edited_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect((await events(app, card.id, false))[0]).toEqual(edited);

    const again = await webReq(app, "PATCH", `/api/cards/${card.id}/events/${note.id}`, {
      text: "fixed",
      edited_by: "Agent", // ignored: the server decides
    });
    expect(editorOf((await again.json()) as CardEvent)).toEqual(["human", "You"]);
  });

  test("rejects editing automatic events, empty text and unknown entries", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    const other = await createCard(app, b.id, { title: "B" });
    const note = (await (
      await req(app, "POST", `/api/cards/${card.id}/events`, { text: "x" })
    ).json()) as CardEvent;
    const created = (await events(app, card.id))[0];
    const path = `/api/cards/${card.id}/events`;
    expect((await req(app, "PATCH", `${path}/${created.id}`, { text: "y" })).status).toBe(409);
    expect((await req(app, "PATCH", `${path}/${note.id}`, { text: " " })).status).toBe(400);
    expect((await req(app, "PATCH", `${path}/${note.id}`, {})).status).toBe(400);
    expect((await req(app, "PATCH", `/api/cards/${other.id}/events/${note.id}`, { text: "y" })).status).toBe(404);
    expect((await req(app, "PATCH", `${path}/999`, { text: "y" })).status).toBe(404);
    expect((await events(app, card.id))[1].text).toBe("x");
  });

  test("split cards get a split event; the epic's log is not copied", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const epic = await createCard(app, b.id, { title: "Epic" });
    await req(app, "POST", `/api/cards/${epic.id}/events`, { text: "epic note" });
    const r = await req(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["T1"], delete_epic: false });
    const { tasks } = (await r.json()) as { tasks: { id: number }[] };
    const log = await events(app, tasks[0].id);
    expect(log.map((e) => [e.kind, e.text])).toEqual([["split", `Created by split from #${epic.id} (Epic)`]]);
  });

  test("deleting a card deletes its log", async () => {
    const { app, db } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    await req(app, "POST", `/api/cards/${card.id}/events`, { text: "x" });
    await req(app, "DELETE", `/api/cards/${card.id}`);
    const { n } = db.query("SELECT COUNT(*) AS n FROM card_events").get() as { n: number };
    expect(n).toBe(0);
  });

  test("the board response does not include events", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    await req(app, "POST", `/api/cards/${card.id}/events`, { text: "x" });
    const data = await (await req(app, "GET", `/api/boards/${b.id}`)).json();
    expect(JSON.stringify(data)).not.toContain("events");
    expect(Object.keys(data.cards[0])).not.toContain("events");
  });

  test("adds edited_at to a log created before entries could be edited", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const old = createDbAt(file, 1);
    old.exec("DROP TABLE card_events");
    old.exec(`CREATE TABLE card_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      author TEXT NOT NULL CHECK (author IN ('You', 'Agent')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )`);
    old.exec("INSERT INTO boards (name) VALUES ('Old')");
    old.exec("INSERT INTO cards (board_id, number, column_id, position, title) VALUES (1, 1, 'backlog', 0, 'Card')");
    old.exec("INSERT INTO card_events (card_id, kind, text, author) VALUES (1, 'note', 'old entry', 'Agent')");
    old.exec("PRAGMA user_version = 0"); // from before schema versions
    old.close();

    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const [entry] = await events(app, 1);
    expect(entry.text).toBe("old entry");
    expect(entry.edited_at).toBeNull();
    expect(editorOf(entry)).toEqual([null, null]);
    const r = await req(app, "PATCH", `/api/cards/1/events/${entry.id}`, { text: "new" });
    const edited = (await r.json()) as CardEvent;
    expect(edited.edited_at).not.toBeNull();
    expect(editorOf(edited)).toEqual(["agent", null]);
    db.close();
    unlinkSync(file);
  });

  test("adds edited_by to a log that already has edited_at", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    createDbAt(file, 1).close();
    // A plain connection: createDb's journal triggers name every column.
    const old = new Database(file);
    old.exec("ALTER TABLE card_events DROP COLUMN edited_by");
    old.exec("INSERT INTO boards (name) VALUES ('Old')");
    old.exec("INSERT INTO cards (board_id, number, column_id, position, title) VALUES (1, 1, 'backlog', 0, 'Card')");
    old.exec(
      "INSERT INTO card_events (card_id, kind, text, author, edited_at) VALUES (1, 'note', 'was edited', 'You', '2026-12-04T20:00:00Z')",
    );
    old.exec("PRAGMA user_version = 0"); // from before schema versions
    old.close();

    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const [entry] = await events(app, 1);
    expect(entry.edited_at).toBe("2026-12-04T20:00:00Z");
    expect(entry.edited_by).toBeNull(); // unknown for edits made before it was recorded
    const r = await webReq(app, "PATCH", `/api/cards/1/events/${entry.id}`, { text: "now" });
    expect(((await r.json()) as CardEvent).edited_by).toBe("You");
    db.close();
    unlinkSync(file);
  });

  test("adds the log to a database created before it existed", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const old = createDbAt(file, 1);
    old.exec("DROP TABLE card_events");
    old.exec("INSERT INTO boards (name) VALUES ('Old')");
    old.exec("INSERT INTO columns (id, board_id, title, position, color) VALUES ('backlog', 1, 'Backlog', 0, '#8b93a7')");
    old.exec("INSERT INTO cards (board_id, number, column_id, position, title) VALUES (1, 1, 'backlog', 0, 'Old card')");
    old.exec("PRAGMA user_version = 0"); // from before schema versions
    old.close();

    const db = createDb(file);
    const app = createApp(db, { seed: false });
    expect(await events(app, 1)).toEqual([]);
    expect((await req(app, "POST", "/api/cards/1/events", { text: "now logged" })).status).toBe(201);
    await req(app, "PATCH", "/api/cards/1", { title: "Renamed" });
    expect((await events(app, 1)).map((e) => e.kind)).toEqual(["note", "title"]);
    db.close();
    unlinkSync(file);
  });

  function behalfReq(app: Fresh["app"], method: string, path: string, body?: unknown, client?: string) {
    const headers: Record<string, string> = { "Content-Type": "application/json", "X-Evelane-On-Behalf": "user" };
    if (client) Object.assign(headers, { "X-Evelane-Client": client, "Sec-Fetch-Site": "same-origin" });
    return app.request(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  }

  test("an agent acting on the user's instruction is logged as Agent, for You", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A", column_id: "todo" });
    expect((await behalfReq(app, "PATCH", `/api/cards/${card.id}`, { column_id: "done" })).status).toBe(200);
    const r = await behalfReq(app, "POST", `/api/cards/${card.id}/events`, { text: "approved" });
    expect(r.status).toBe(201);
    const log = await events(app, card.id);
    expect(log.map((e) => [e.kind, e.author_kind, e.on_behalf_of])).toEqual([
      ["created", "agent", null],
      ["moved", "agent", "You"],
      ["note", "agent", "You"],
    ]);
  });

  test("the on-behalf header is case-insensitive and applies to every logged change", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const r = await app.request(`/api/boards/${b.id}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Evelane-On-Behalf": " User " },
      body: JSON.stringify({ title: "Epic" }),
    });
    const epic = (await r.json()) as Card;
    await behalfReq(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["T"], delete_epic: false });
    const data = await (await req(app, "GET", `/api/boards/${b.id}`)).json();
    const task = data.cards.find((c: Card) => c.title === "T");
    expect((await events(app, epic.id))[0].on_behalf_of).toBe("You");
    expect((await events(app, task.id)).map((e) => e.on_behalf_of)).toEqual(["You"]);
  });

  test("the web UI's own changes ignore the on-behalf header", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    await behalfReq(app, "PATCH", `/api/cards/${card.id}`, { title: "B" }, "web");
    const last = (await events(app, card.id)).at(-1)!;
    expect([...authorOf(last), last.on_behalf_of]).toEqual(["human", "You", null]);
  });

  test("rejects an unknown on-behalf value without changing anything", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    const r = await app.request(`/api/cards/${card.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Evelane-On-Behalf": "admin" },
      body: JSON.stringify({ title: "B" }),
    });
    expect(r.status).toBe(400);
    expect(await r.text()).toContain("X-Evelane-On-Behalf");
    const empty = await app.request(`/api/cards/${card.id}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Evelane-On-Behalf": "" },
      body: JSON.stringify({ text: "x" }),
    });
    expect(empty.status).toBe(400);
    const read = await app.request(`/api/boards/${b.id}`, { headers: { "X-Evelane-On-Behalf": "you" } });
    expect(read.status).toBe(400);
    const data = await (await req(app, "GET", `/api/boards/${b.id}`)).json();
    expect(data.cards[0].title).toBe("A");
    expect((await events(app, card.id)).length).toBe(1);
  });

  test("an edit on the user's behalf is marked as such; the entry keeps its own author", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    const note = (await (await webReq(app, "POST", `/api/cards/${card.id}/events`, { text: "x" })).json()) as CardEvent;
    const r = await behalfReq(app, "PATCH", `/api/cards/${card.id}/events/${note.id}`, { text: "y" });
    const edited = (await r.json()) as CardEvent;
    expect([...authorOf(edited), edited.on_behalf_of]).toEqual(["human", "You", null]);
    expect([edited.edited_by_kind, edited.edited_on_behalf_of]).toEqual(["agent", "You"]);
    const again = (await (
      await req(app, "PATCH", `/api/cards/${card.id}/events/${note.id}`, { text: "z" })
    ).json()) as CardEvent;
    expect([again.edited_by_kind, again.edited_on_behalf_of]).toEqual(["agent", null]);
  });

  test("adds the on-behalf columns to a log created before them", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    createDbAt(file, 1).close();
    // A plain connection: createDb's journal triggers name every column.
    const old = new Database(file);
    old.exec("ALTER TABLE card_events DROP COLUMN on_behalf_of");
    old.exec("ALTER TABLE card_events DROP COLUMN edited_on_behalf_of");
    old.exec("INSERT INTO boards (name) VALUES ('Old')");
    old.exec("INSERT INTO cards (board_id, number, column_id, position, title) VALUES (1, 1, 'backlog', 0, 'Card')");
    old.exec("INSERT INTO card_events (card_id, kind, text, author) VALUES (1, 'note', 'old', 'Agent')");
    old.exec("PRAGMA user_version = 0"); // from before schema versions
    old.close();

    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const [entry] = await events(app, 1);
    expect([entry.on_behalf_of, entry.edited_on_behalf_of]).toEqual([null, null]);
    const r = await behalfReq(app, "PATCH", `/api/cards/1/events/${entry.id}`, { text: "new" });
    expect(((await r.json()) as CardEvent).edited_on_behalf_of).toBe("You");
    await behalfReq(app, "PATCH", "/api/cards/1", { title: "Renamed" });
    expect((await events(app, 1)).at(-1)!.on_behalf_of).toBe("You");
    db.close();
    unlinkSync(file);
  });
});

// ---------- Change feed ----------

describe("change feed", () => {
  // Reads server-sent events from /api/changes until `count` change events arrived.
  function watch(app: Fresh["app"]) {
    const abort = new AbortController();
    const res = app.request("/api/changes", { signal: abort.signal });
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let buffer = "";
    const decoder = new TextDecoder();
    return {
      async res() {
        return res;
      },
      async next(): Promise<{ version: number; cards?: number[] }> {
        reader ??= (await res).body!.getReader();
        for (;;) {
          const m = buffer.match(/event: change\ndata: (.*)\n\n/);
          if (m) {
            buffer = buffer.slice(m.index! + m[0].length);
            return JSON.parse(m[1]);
          }
          const { value, done } = await reader.read();
          if (done) throw new Error("stream ended");
          buffer += decoder.decode(value, { stream: true });
        }
      },
      close() {
        abort.abort();
        void reader?.cancel().catch(() => {});
      },
    };
  }

  test("streams the current version, then one event per successful write", async () => {
    const { app } = fresh();
    const feed = watch(app);
    const res = await feed.res();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(await feed.next()).toEqual({ version: 0 });

    const board = await createBoard(app);
    expect(await feed.next()).toEqual({ version: 1 });
    const card = await createCard(app, board.id, { title: "A" });
    expect(await feed.next()).toEqual({ version: 2, cards: [card.id] });
    await req(app, "POST", `/api/cards/${card.id}/events`, { text: "log entry" });
    expect(await feed.next()).toEqual({ version: 3, cards: [card.id] });
    feed.close();
  });

  test("an event names the cards a write touched, and leaves them out when more changed", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const a = await createCard(app, board.id, { title: "A" });
    const b = await createCard(app, board.id, { title: "B" });
    const feed = watch(app);
    expect(await feed.next()).toEqual({ version: 3 }); // on connect: anything may have changed
    // A move, a tag change and an archive touch cards only.
    const tag = await (await req(app, "POST", `/api/boards/${board.id}/tags`, { name: "t" })).json();
    expect(await feed.next()).toEqual({ version: 4 });
    await req(app, "PATCH", `/api/cards/${a.id}`, { tag_ids: [tag.id] });
    expect(await feed.next()).toEqual({ version: 5, cards: [a.id] });
    await req(app, "PATCH", `/api/cards/${b.id}`, { archived: true });
    expect(await feed.next()).toEqual({ version: 6, cards: [b.id] });
    // Columns, tags and boards are not cards.
    await req(app, "PATCH", `/api/tags/${tag.id}`, { name: "u" });
    expect(await feed.next()).toEqual({ version: 7 });
    // Writes that come together are one event naming every card.
    await Promise.all([
      req(app, "PATCH", `/api/cards/${a.id}`, { title: "A2" }),
      req(app, "PATCH", `/api/cards/${b.id}`, { title: "B2" }),
    ]);
    let seen = await feed.next();
    const cards = new Set(seen.cards);
    while (seen.version < 9) {
      seen = await feed.next();
      for (const id of seen.cards ?? []) cards.add(id);
    }
    expect([...cards].sort()).toEqual([a.id, b.id].sort());
    feed.close();
  });

  test("reads and failed writes are not changes", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const feed = watch(app);
    expect(await feed.next()).toEqual({ version: 1 });
    await req(app, "GET", `/api/boards/${board.id}`);
    expect((await req(app, "POST", "/api/boards", { name: "" })).status).toBe(400);
    expect((await req(app, "PATCH", "/api/cards/9999", { title: "x" })).status).toBe(404);
    // Clearing the request stats changes no board.
    expect((await req(app, "DELETE", "/api/stats")).status).toBe(200);
    await req(app, "PATCH", `/api/boards/${board.id}`, { name: "Renamed" });
    expect(await feed.next()).toEqual({ version: 2 });
    feed.close();
  });

  test("a burst of writes reaches the stream without waiting for the next ping", async () => {
    const { app } = fresh();
    const feed = watch(app);
    expect(await feed.next()).toEqual({ version: 0 });
    for (let i = 0; i < 20; i++) void createBoard(app, `B${i}`);
    const deadline = Date.now() + 1000; // the keepalive ping comes every 5 s
    let last = 0;
    while (last < 20) {
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`stuck at version ${last}`)), deadline - Date.now()),
      );
      last = (await Promise.race([feed.next(), timeout])).version;
    }
    expect(last).toBe(20);
    feed.close();
  });

  test("every open stream gets the change", async () => {
    const { app } = fresh();
    const a = watch(app);
    const b = watch(app);
    expect(await a.next()).toEqual({ version: 0 });
    expect(await b.next()).toEqual({ version: 0 });
    await createBoard(app);
    expect(await a.next()).toEqual({ version: 1 });
    expect(await b.next()).toEqual({ version: 1 });
    a.close();
    b.close();
  });
});

// ---------- Request stats ----------

interface StatsRow {
  id: number;
  at: string;
  session: string | null;
  agent: string | null;
  user_agent: string | null;
  method: string;
  route: string;
  path: string;
  query: string;
  board_id: number | null;
  card_id: number | null;
  on_behalf: boolean;
  status: number;
  req_bytes: number;
  res_bytes: number;
  duration_ms: number;
}

function agentReq(
  app: Fresh["app"],
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function statsRows(app: Fresh["app"], query = ""): Promise<StatsRow[]> {
  const r = await req(app, "GET", `/api/stats/requests${query}`);
  expect(r.status).toBe(200);
  return (await r.json()).requests;
}

describe("request stats", () => {
  test("records an agent request with its session, agent, route and sizes", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const body = { title: "Stats card" };
    const r = await agentReq(app, "POST", `/api/boards/${b.id}/cards?x=1`, body, {
      "X-Evelane-Session": " s-1 ",
      "X-Evelane-Agent": "claude-code/opus",
      "User-Agent": "curl/8.5",
    });
    expect(r.status).toBe(201);
    const resText = await r.text();
    const [row] = await statsRows(app);
    expect(row.session).toBe("s-1");
    expect(row.agent).toBe("claude-code/opus");
    expect(row.user_agent).toBe("curl/8.5");
    expect(row.method).toBe("POST");
    expect(row.route).toBe("/api/boards/:id/cards");
    expect(row.path).toBe(`/api/boards/${b.id}/cards`);
    expect(row.query).toBe("x=1");
    expect(row.board_id).toBe(b.id);
    expect(row.card_id).toBeNull();
    expect(row.status).toBe(201);
    expect(row.on_behalf).toBe(false);
    expect(row.req_bytes).toBe(JSON.stringify(body).length);
    expect(row.res_bytes).toBe(new TextEncoder().encode(resText).length);
    expect(row.duration_ms).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(row.at))).toBe(false);
  });

  test("ignores the web UI, the change feed and the stats routes", async () => {
    const { app } = fresh();
    const b = await createBoard(app); // agent: recorded
    await webReq(app, "GET", `/api/boards/${b.id}`);
    await webReq(app, "PATCH", `/api/boards/${b.id}`, { name: "Renamed" });
    await req(app, "GET", "/api/stats/summary");
    await req(app, "GET", "/api/stats/requests");
    const rows = await statsRows(app);
    expect(rows.map((r) => r.route)).toEqual(["/api/boards"]);
  });

  test("records the card's board, the on-behalf header and failures", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "Doomed" });
    await agentReq(app, "DELETE", `/api/cards/${card.id}`, undefined, { "X-Evelane-On-Behalf": "user" });
    await agentReq(app, "GET", "/api/cards/999999/events");
    await agentReq(app, "GET", "/api/boards", undefined, { "X-Evelane-On-Behalf": "nope" });
    await agentReq(app, "GET", "/api/nothing-here");
    const [unrouted, badHeader, missing, deleted] = await statsRows(app);
    expect(deleted.route).toBe("/api/cards/:id");
    expect(deleted.card_id).toBe(card.id);
    expect(deleted.board_id).toBe(b.id); // resolved before the card was deleted
    expect(deleted.on_behalf).toBe(true);
    expect(missing.status).toBe(404);
    expect(missing.board_id).toBeNull();
    expect(missing.card_id).toBe(999999);
    expect(badHeader.status).toBe(400);
    expect(badHeader.route).toBe("/api/boards");
    // No API route matches (the status depends on the static fallback).
    expect(unrouted.route).toBe("(no route)");
  });

  test("caps stats header values and treats empty ones as missing", async () => {
    const { app } = fresh();
    await agentReq(app, "GET", "/api/boards", undefined, {
      "X-Evelane-Session": "x".repeat(300),
      "X-Evelane-Agent": "   ",
    });
    const [row] = await statsRows(app);
    expect(row.session).toHaveLength(100);
    expect(row.agent).toBeNull();
  });

  test("a request still succeeds when its stats can't be recorded", async () => {
    const { db, app } = fresh();
    db.exec("DROP TABLE api_requests");
    const r = await req(app, "POST", "/api/boards", { name: "Still made" });
    expect(r.status).toBe(201);
    expect((await req(app, "GET", "/api/boards")).status).toBe(200);
  });

  test("matches long session values the way they were stored", async () => {
    const { app } = fresh();
    const long = "s".repeat(150);
    await agentReq(app, "GET", "/api/boards", undefined, { "X-Evelane-Session": long });
    expect((await statsRows(app, `?session=${long}`)).length).toBe(1);
  });

  test("filters and pages the raw requests", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    for (let i = 0; i < 5; i++) {
      await agentReq(app, "GET", `/api/boards/${b.id}`, undefined, { "X-Evelane-Session": i < 3 ? "a" : "b" });
    }
    await agentReq(app, "GET", "/api/boards/999");
    expect((await statsRows(app, "?session=a")).length).toBe(3);
    expect((await statsRows(app, "?session=b&method=get")).length).toBe(2);
    expect((await statsRows(app, `?route=${encodeURIComponent("/api/boards/:id")}`)).length).toBe(6);
    expect((await statsRows(app, `?board=${b.id}`)).length).toBe(5);
    expect((await statsRows(app, "?errors=1")).map((r) => r.path)).toEqual(["/api/boards/999"]);
    expect((await statsRows(app, "?status=201")).map((r) => r.route)).toEqual(["/api/boards"]);
    expect((await statsRows(app, "?since=2999-01-01")).length).toBe(0);
    expect((await statsRows(app, "?until=2999-01-01")).length).toBe(7);

    const page1 = await (await req(app, "GET", "/api/stats/requests?limit=4")).json();
    expect(page1.requests).toHaveLength(4);
    expect(page1.next_before).toBe(page1.requests[3].id);
    const page2 = await (await req(app, "GET", `/api/stats/requests?limit=4&before=${page1.next_before}`)).json();
    expect(page2.requests).toHaveLength(3);
    expect(page2.next_before).toBeNull();
    const ids = [...page1.requests, ...page2.requests].map((r: StatsRow) => r.id);
    expect(ids).toEqual([...ids].sort((x, y) => y - x));
  });

  test("rejects invalid filters", async () => {
    const { app } = fresh();
    for (const q of ["since=yesterday-ish", "since=5", "since=Jan%201%202020", "until=nope", "board=x", "status=abc", "errors=2", "limit=0", "limit=1001", "before=x"]) {
      const r = await req(app, "GET", `/api/stats/requests?${q}`);
      expect(r.status).toBe(400);
    }
    expect((await req(app, "GET", "/api/stats/summary?group_by=route,colour")).status).toBe(400);
    expect((await req(app, "GET", "/api/stats/summary?since=nope")).status).toBe(400);
    expect((await req(app, "DELETE", "/api/stats?before=nope")).status).toBe(400);
  });

  test("summarizes by route by default, with totals", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    await createCard(app, b.id, { title: "One" });
    await createCard(app, b.id, { title: "Two" });
    await agentReq(app, "GET", "/api/boards/999");
    const r = await req(app, "GET", "/api/stats/summary");
    expect(r.status).toBe(200);
    const s = await r.json();
    expect(s.group_by).toEqual(["route"]);
    expect(s.totals.calls).toBe(4);
    expect(s.totals.errors).toBe(1);
    expect(s.totals.sessions).toBe(0);
    const rows = await statsRows(app);
    const bytes = rows.reduce((n, x) => n + x.req_bytes + x.res_bytes, 0);
    expect(s.totals.est_tokens).toBe(Math.round(bytes / 4));
    const cards = s.groups.find((g: { route: string }) => g.route === "/api/boards/:id/cards");
    expect(cards.calls).toBe(2);
    expect(cards.errors).toBe(0);
    expect(cards.max_res_bytes).toBeGreaterThanOrEqual(cards.avg_res_bytes);
    expect(cards.first_at <= cards.last_at).toBe(true);
    const tokens = s.groups.map((g: { est_tokens: number }) => g.est_tokens);
    expect(tokens).toEqual([...tokens].sort((x, y) => y - x));
  });

  test("summarizes by several dimensions and filters", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const h = (session: string, agent: string) => ({ "X-Evelane-Session": session, "X-Evelane-Agent": agent });
    await agentReq(app, "GET", `/api/boards/${b.id}`, undefined, h("s1", "tool-a"));
    await agentReq(app, "GET", `/api/boards/${b.id}`, undefined, h("s1", "tool-a"));
    await agentReq(app, "GET", `/api/boards/${b.id}`, undefined, h("s2", "tool-b"));
    const s = await (await req(app, "GET", "/api/stats/summary?group_by=session,agent,day&board=" + b.id)).json();
    expect(s.group_by).toEqual(["session", "agent", "day"]);
    expect(s.totals.calls).toBe(3);
    expect(s.totals.sessions).toBe(2);
    const today = new Date().toISOString().slice(0, 10);
    const bySession = Object.fromEntries(s.groups.map((g: { session: string; calls: number }) => [g.session, g]));
    expect(bySession.s1).toMatchObject({ agent: "tool-a", day: today, calls: 2 });
    expect(bySession.s2).toMatchObject({ agent: "tool-b", day: today, calls: 1 });
    const only = await (await req(app, "GET", "/api/stats/summary?group_by=agent&agent=tool-b")).json();
    expect(only.groups).toEqual([expect.objectContaining({ agent: "tool-b", calls: 1 })]);
  });

  test("summary of nothing is all zeros", async () => {
    const { app } = fresh();
    const s = await (await req(app, "GET", "/api/stats/summary?group_by=hour")).json();
    expect(s.groups).toEqual([]);
    expect(s.totals).toMatchObject({ calls: 0, errors: 0, est_tokens: 0, sessions: 0, first_at: null });
  });

  test("deletes recorded requests, all or before a time", async () => {
    const { db, app } = fresh();
    await createBoard(app);
    await createBoard(app);
    db.exec("UPDATE api_requests SET at = '2020-01-01T00:00:00.000Z' WHERE id = 1");
    let r = await req(app, "DELETE", "/api/stats?before=2021-01-01T00:00:00Z");
    expect(await r.json()).toEqual({ deleted: 1 });
    expect((await statsRows(app)).length).toBe(1);
    r = await req(app, "DELETE", "/api/stats");
    expect(await r.json()).toEqual({ deleted: 1 });
    expect((await statsRows(app)).length).toBe(0);
  });

  test("is stored in the database and survives a restart", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const db1 = createDb(file);
    const app1 = createApp(db1, { seed: false });
    await agentReq(app1, "GET", "/api/boards", undefined, { "X-Evelane-Session": "kept" });
    db1.close();
    const db2 = createDb(file);
    const app2 = createApp(db2, { seed: false });
    const rows = await statsRows(app2);
    expect(rows.map((r) => r.session)).toEqual(["kept"]);
    db2.close();
    unlinkSync(file);
  });

  test("adds the stats table to a database created before it existed", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const old = createDbAt(file, 1);
    old.exec("DROP TABLE api_requests");
    old.exec("INSERT INTO boards (name) VALUES ('Old')");
    old.exec("PRAGMA user_version = 0"); // from before schema versions
    old.close();
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const boards = await (await agentReq(app, "GET", "/api/boards")).json();
    expect(boards.map((b: Board) => b.name)).toEqual(["Old"]);
    expect((await statsRows(app)).map((r) => r.route)).toEqual(["/api/boards"]);
    db.close();
    unlinkSync(file);
  });
});

// ---------- Change journal: undo, redo, revert ----------

describe("change journal", () => {
  const WEB = { "Content-Type": "application/json", "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" };
  const web = (app: Fresh["app"], method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: WEB, body: body === undefined ? undefined : JSON.stringify(body) });
  const agent = (app: Fresh["app"], method: string, path: string, body?: unknown, session = "s1") =>
    app.request(path, {
      method,
      headers: { "Content-Type": "application/json", "X-Evelane-Session": session },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  interface Changeset {
    id: number;
    board_id: number;
    author_kind: string;
    author: string | null;
    session: string | null;
    on_behalf_of: string | null;
    kind: string;
    summary: string;
    reverts: number | null;
    reverted_by: number | null;
  }
  const changesets = async (app: Fresh["app"], boardId: number, query = "") =>
    ((await (await req(app, "GET", `/api/boards/${boardId}/changesets${query}`)).json()) as { changesets: Changeset[] })
      .changesets;
  const card = async (app: Fresh["app"], id: number) => (await req(app, "GET", `/api/cards/${id}`)).json() as Promise<Card>;
  const changesetOf = (r: Response) => Number(r.headers.get("X-Evelane-Changeset"));

  test("each write that changes something is one changeset, with who and what", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = (await (await web(app, "POST", `/api/boards/${b.id}/cards`, { title: "Fix login" })).json()) as Card;
    const moved = await web(app, "PATCH", `/api/cards/${c.id}`, { column_id: "done" });
    expect(changesetOf(moved)).toBeGreaterThan(0);
    // Nothing changed: no changeset, no header.
    const same = await web(app, "PATCH", `/api/cards/${c.id}`, { title: "Fix login" });
    expect(same.headers.get("X-Evelane-Changeset")).toBeNull();
    const list = await changesets(app, b.id);
    expect(list.map((s) => s.summary)).toEqual([
      'Moved #1 "Fix login" to Done',
      'Created #1 "Fix login"',
      'Created board "Test Board"',
    ]);
    expect(list[0]).toMatchObject({ id: changesetOf(moved), author_kind: "human", author: "You", on_behalf_of: null, kind: "change", reverts: null, reverted_by: null });
    expect([list[2].author_kind, list[2].author]).toEqual(["agent", null]);
  });

  test("saved filters, request stats and snapshots are not journaled", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t = await createTag(app, b.id, { name: "x" });
    const before = (await changesets(app, b.id)).length;
    const r = await web(app, "PUT", `/api/boards/${b.id}/filters`, { with: [t.id] });
    expect(r.headers.get("X-Evelane-Changeset")).toBeNull();
    expect((await changesets(app, b.id)).length).toBe(before);
  });

  test("lists a board's changesets newest first, in pages", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    for (const title of ["a", "b", "c"]) await createCard(app, b.id, { title });
    const r = await req(app, "GET", `/api/boards/${b.id}/changesets?limit=2`);
    const page = (await r.json()) as { changesets: Changeset[]; next_before: number };
    expect(page.changesets.map((s) => s.summary)).toEqual(['Created #3 "c"', 'Created #2 "b"']);
    const next = await changesets(app, b.id, `?limit=2&before=${page.next_before}`);
    expect(next.map((s) => s.summary)).toEqual(['Created #1 "a"', 'Created board "Test Board"']);
    expect((await req(app, "GET", `/api/boards/${b.id}/changesets?limit=0`)).status).toBe(400);
    expect((await req(app, "GET", `/api/boards/${b.id}/changesets?before=x`)).status).toBe(400);
    expect((await req(app, "GET", "/api/boards/999/changesets")).status).toBe(404);
  });

  test("summaries name what changed", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t = await createTag(app, b.id, { name: "bug" });
    const c = await createCard(app, b.id, { title: "One" });
    await req(app, "PATCH", `/api/cards/${c.id}`, { tag_ids: [t.id] });
    await req(app, "PATCH", `/api/cards/${c.id}`, { title: "Uno" });
    await req(app, "PATCH", `/api/cards/${c.id}`, { notes: "n" });
    await req(app, "POST", `/api/cards/${c.id}/events`, { text: "hi" });
    await req(app, "PATCH", `/api/cards/${c.id}`, { archived: true });
    await req(app, "PATCH", `/api/cards/${c.id}`, { archived: false });
    await req(app, "PATCH", `/api/tags/${t.id}`, { name: "defect" });
    await req(app, "POST", `/api/boards/${b.id}/columns`, { title: "Review" });
    await req(app, "PATCH", `/api/boards/${b.id}/columns/col`, { title: "QA" });
    await req(app, "PATCH", `/api/boards/${b.id}`, { name: "Renamed" });
    await req(app, "POST", `/api/cards/${c.id}/split`, { tasks: ["x", "y"] });
    expect((await changesets(app, b.id)).map((s) => s.summary).reverse().slice(2)).toEqual([
      'Created #1 "One"',
      'Changed the tags of #1 "One"',
      'Renamed #1 to "Uno"',
      'Edited the notes of #1 "Uno"',
      'Added a log entry to #1 "Uno"',
      'Archived #1 "Uno"',
      'Restored #1 "Uno"',
      'Renamed tag "bug" to "defect"',
      'Added column "Review"',
      'Renamed column "Review" to "QA"',
      'Renamed the board to "Renamed"',
      "Split #1 into 2 cards",
    ]);
  });

  test("undo and redo act on the caller's own latest change", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "A" });
    await web(app, "PATCH", `/api/cards/${c.id}`, { column_id: "todo" });
    await web(app, "PATCH", `/api/cards/${c.id}`, { column_id: "done" });
    // An agent's change in between is not the user's to undo.
    await agent(app, "PATCH", `/api/cards/${c.id}`, { notes: "agent" });

    const u1 = await web(app, "POST", `/api/boards/${b.id}/undo`);
    expect(u1.status).toBe(200);
    const body = (await u1.json()) as { changeset: Changeset; reverted: number };
    expect(body.changeset).toMatchObject({ kind: "undo", author: "You", summary: 'Undo: Moved #1 "A" to Done' });
    expect((await card(app, c.id)).column_id).toBe("todo");
    expect((await card(app, c.id)).notes).toBe("agent");
    await web(app, "POST", `/api/boards/${b.id}/undo`);
    expect((await card(app, c.id)).column_id).toBe("backlog");
    // Card creation was the agent's: nothing more for the user to undo.
    const none = await web(app, "POST", `/api/boards/${b.id}/undo`);
    expect(none.status).toBe(409);
    expect(await none.text()).toBe("Nothing to undo");

    // Redo goes forward in order: To Do, then Done.
    const r1 = await web(app, "POST", `/api/boards/${b.id}/redo`);
    expect(((await r1.json()) as { changeset: Changeset }).changeset.summary).toBe('Redo: Moved #1 "A" to To Do');
    expect((await card(app, c.id)).column_id).toBe("todo");
    await web(app, "POST", `/api/boards/${b.id}/redo`);
    expect((await card(app, c.id)).column_id).toBe("done");
    expect((await web(app, "POST", `/api/boards/${b.id}/redo`)).status).toBe(409);
    // Undo after redo undoes the redo.
    await web(app, "POST", `/api/boards/${b.id}/undo`);
    expect((await card(app, c.id)).column_id).toBe("todo");
  });

  test("a new change ends the redo chain", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "A" });
    await web(app, "PATCH", `/api/cards/${c.id}`, { column_id: "todo" });
    await web(app, "POST", `/api/boards/${b.id}/undo`);
    await web(app, "PATCH", `/api/cards/${c.id}`, { title: "B" });
    const r = await web(app, "POST", `/api/boards/${b.id}/redo`);
    expect(r.status).toBe(409);
    expect(await r.text()).toBe("Nothing to redo");
  });

  test("agents undo their own session's changes", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "A" });
    await agent(app, "PATCH", `/api/cards/${c.id}`, { title: "by s1" }, "s1");
    await agent(app, "PATCH", `/api/cards/${c.id}`, { notes: "by s2" }, "s2");
    expect((await agent(app, "POST", `/api/boards/${b.id}/undo`, undefined, "s1")).status).toBe(200);
    const now = await card(app, c.id);
    expect(now.title).toBe("A");
    expect(now.notes).toBe("by s2");
  });

  test("undo refuses when a row was changed since, naming who changed it", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "A" });
    await web(app, "PATCH", `/api/cards/${c.id}`, { column_id: "todo" });
    await agent(app, "PATCH", `/api/cards/${c.id}`, { column_id: "doing" });
    const r = await web(app, "POST", `/api/boards/${b.id}/undo`);
    expect(r.status).toBe(409);
    expect(await r.text()).toBe(
      `Can't undo: card #1 "A" was changed since (by Agent: Moved #1 "A" to In Progress). Older changes can be reverted from History.`,
    );
    expect((await card(app, c.id)).column_id).toBe("doing");
    // A refused undo leaves no changeset behind.
    expect((await changesets(app, b.id))[0].summary).toBe('Moved #1 "A" to In Progress');
  });

  test("a reorder by someone else does not block undoing a move", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const a = await createCard(app, b.id, { title: "A" });
    const x = await createCard(app, b.id, { title: "X", column_id: "done" });
    const y = await createCard(app, b.id, { title: "Y", column_id: "done" });
    await web(app, "PATCH", `/api/cards/${a.id}`, { column_id: "done", position: 0 });
    await agent(app, "PATCH", `/api/cards/${y.id}`, { position: 1 }); // A, Y, X
    expect((await web(app, "POST", `/api/boards/${b.id}/undo`)).status).toBe(200);
    const data = (await (await req(app, "GET", `/api/boards/${b.id}`)).json()) as BoardData;
    expect(data.cards.filter((c) => c.column_id === "done").map((c) => [c.title, c.position])).toEqual([
      ["Y", 0],
      ["X", 1],
    ]);
    expect(data.cards.find((c) => c.id === a.id)!.column_id).toBe("backlog");
    expect(x.id).toBeGreaterThan(0);
  });

  test("undoing a reorder puts the column back in order", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    for (const title of ["A", "B", "C"]) await createCard(app, b.id, { title });
    const data0 = (await (await req(app, "GET", `/api/boards/${b.id}`)).json()) as BoardData;
    const cId = data0.cards[2].id;
    const r = await web(app, "PATCH", `/api/cards/${cId}`, { position: 0 });
    expect((await changesets(app, b.id))[0].summary).toBe('Reordered #3 "C"');
    await req(app, "POST", `/api/changesets/${changesetOf(r)}/revert`);
    const data = (await (await req(app, "GET", `/api/boards/${b.id}`)).json()) as BoardData;
    expect(data.cards.map((c) => c.title)).toEqual(["A", "B", "C"]);
  });

  test("deleting a card, a tag, a column or a board can be undone", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t = await createTag(app, b.id, { name: "x" });
    const c = await createCard(app, b.id, { title: "A", tag_ids: [t.id], notes: "keep me" });
    await req(app, "POST", `/api/cards/${c.id}/events`, { text: "a note" });

    const delCard = await web(app, "DELETE", `/api/cards/${c.id}`);
    expect((await changesets(app, b.id))[0].summary).toBe('Deleted #1 "A"');
    expect((await req(app, "POST", `/api/changesets/${changesetOf(delCard)}/revert`)).status).toBe(200);
    const back = await card(app, c.id);
    expect(back).toMatchObject({ number: 1, title: "A", notes: "keep me", tag_ids: [t.id] });
    const log = (await (await req(app, "GET", `/api/cards/${c.id}/events?all=1`)).json()) as { kind: string; text: string }[];
    expect(log.map((e) => e.kind)).toEqual(["created", "note", "undone"]);
    expect(log[2].text).toBe('Undone: Deleted #1 "A"');

    const delTag = await web(app, "DELETE", `/api/tags/${t.id}`);
    await req(app, "POST", `/api/changesets/${changesetOf(delTag)}/revert`);
    expect((await card(app, c.id)).tag_ids).toEqual([t.id]);

    await req(app, "POST", `/api/boards/${b.id}/columns`, { title: "Extra" });
    const delCol = await web(app, "DELETE", `/api/boards/${b.id}/columns/col`);
    await req(app, "POST", `/api/changesets/${changesetOf(delCol)}/revert`);
    const cols = ((await (await req(app, "GET", `/api/boards/${b.id}`)).json()) as BoardData).columns;
    expect(cols.map((col) => col.title)).toEqual(["Backlog", "To Do", "In Progress", "Done", "Extra"]);

    const delBoard = await web(app, "DELETE", `/api/boards/${b.id}`);
    expect((await req(app, "GET", `/api/boards/${b.id}`)).status).toBe(404);
    // A deleted board's changesets stay listed, so its deletion can be undone.
    expect((await changesets(app, b.id))[0].summary).toBe('Deleted board "Test Board"');
    expect((await req(app, "POST", `/api/changesets/${changesetOf(delBoard)}/revert`)).status).toBe(200);
    const restored = (await (await req(app, "GET", `/api/boards/${b.id}`)).json()) as BoardData;
    expect(restored.cards.map((x) => x.title)).toEqual(["A"]);
    expect(restored.tags.map((x) => x.name)).toEqual(["x"]);
  });

  test("undoing a card's creation keeps its number taken", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const r = await web(app, "POST", `/api/boards/${b.id}/cards`, { title: "A" });
    await web(app, "POST", `/api/boards/${b.id}/undo`);
    expect((await req(app, "GET", `/api/cards/${((await r.json()) as Card).id}`)).status).toBe(404);
    expect((await createCard(app, b.id, { title: "B" })).number).toBe(2);
  });

  test("undoing a creation refuses when something was added to it since", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const r = await web(app, "POST", `/api/boards/${b.id}/cards`, { title: "A" });
    const c = (await r.json()) as Card;
    await agent(app, "POST", `/api/cards/${c.id}/events`, { text: "later note" });
    const u = await req(app, "POST", `/api/changesets/${changesetOf(r)}/revert`);
    expect(u.status).toBe(409);
    expect(await u.text()).toBe(`Can't undo: a log entry of card #1 "A" was added since`);
    expect((await req(app, "GET", `/api/cards/${c.id}`)).status).toBe(200);
  });

  test("undo refuses when what it puts back depends on something deleted since", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t = await createTag(app, b.id, { name: "x" });
    const c = await createCard(app, b.id, { title: "A", tag_ids: [t.id] });
    const untag = await web(app, "PATCH", `/api/cards/${c.id}`, { tag_ids: [] });
    await req(app, "DELETE", `/api/tags/${t.id}`);
    const u = await req(app, "POST", `/api/changesets/${changesetOf(untag)}/revert`);
    expect(u.status).toBe(409);
    expect(await u.text()).toBe("Can't undo: something it needs was deleted since");

    await req(app, "POST", `/api/boards/${b.id}/columns`, { title: "Extra" });
    const move = await web(app, "PATCH", `/api/cards/${c.id}`, { column_id: "col" });
    await req(app, "PATCH", `/api/cards/${c.id}`, { archived: true });
    await req(app, "DELETE", `/api/boards/${b.id}/columns/col`); // moves the archived card to Backlog
    await req(app, "PATCH", `/api/cards/${c.id}`, { archived: false });
    const u2 = await req(app, "POST", `/api/changesets/${changesetOf(move)}/revert`);
    expect(u2.status).toBe(409);
  });

  test("a changeset is reverted once; reverting the revert redoes it", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "A" });
    const m = await web(app, "PATCH", `/api/cards/${c.id}`, { title: "B" });
    const u = await agent(app, "POST", `/api/changesets/${changesetOf(m)}/revert`);
    const undo = ((await u.json()) as { changeset: Changeset }).changeset;
    expect(undo).toMatchObject({ kind: "undo", author_kind: "agent", author: null, reverts: changesetOf(m) });
    const again = await req(app, "POST", `/api/changesets/${changesetOf(m)}/revert`);
    expect(again.status).toBe(409);
    expect(await again.text()).toBe("Already undone");
    const r = await req(app, "POST", `/api/changesets/${undo.id}/revert`);
    expect(((await r.json()) as { changeset: Changeset }).changeset).toMatchObject({ kind: "redo", summary: 'Redo: Renamed #1 to "B"' });
    expect((await card(app, c.id)).title).toBe("B");
    const list = await changesets(app, b.id);
    expect(list.find((s) => s.id === changesetOf(m))!.reverted_by).toBe(undo.id);
    expect((await req(app, "POST", "/api/changesets/9999/revert")).status).toBe(404);
  });

  test("revert on the user's behalf is credited to them", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "A" });
    const m = await web(app, "PATCH", `/api/cards/${c.id}`, { title: "B" });
    const r = await app.request(`/api/changesets/${changesetOf(m)}/revert`, {
      method: "POST",
      headers: { "X-Evelane-On-Behalf": "user" },
    });
    expect(((await r.json()) as { changeset: Changeset }).changeset.on_behalf_of).toBe("You");
    const log = (await (await req(app, "GET", `/api/cards/${c.id}/events?all=1`)).json()) as { kind: string; on_behalf_of: string | null }[];
    expect(log.at(-1)).toMatchObject({ kind: "undone", on_behalf_of: "You" });
  });

  test("changesets older than the retention are dropped", async () => {
    const { app, db } = fresh();
    const b = await createBoard(app);
    db.query("UPDATE changesets SET at = '2000-01-01T00:00:00Z'").run();
    await createCard(app, b.id, { title: "A" });
    expect((await changesets(app, b.id)).map((s) => s.summary)).toEqual(['Created #1 "A"']);
    expect((db.query("SELECT COUNT(*) AS n FROM changes WHERE changeset_id NOT IN (SELECT id FROM changesets)").get() as { n: number }).n).toBe(0);
  });

  test("a board keeps only its newest changesets, without touching other boards'", async () => {
    const { app, db } = fresh();
    const b = await createBoard(app, "Busy");
    const other = await createBoard(app, "Quiet");
    await createCard(app, other.id, { title: "kept" });
    const c = await createCard(app, b.id, { title: "0" });
    for (let i = 1; i <= MAX_CHANGESETS_PER_BOARD; i++) await req(app, "PATCH", `/api/cards/${c.id}`, { title: String(i) });
    const list = await changesets(app, b.id, `?limit=500`);
    expect(list.length).toBe(MAX_CHANGESETS_PER_BOARD);
    expect(list[0].summary).toBe(`Renamed #1 to "${MAX_CHANGESETS_PER_BOARD}"`);
    expect(list.at(-1)!.summary).toBe('Renamed #1 to "1"'); // board and card creation dropped
    expect((await changesets(app, other.id)).map((s) => s.summary)).toEqual(['Created #1 "kept"', 'Created board "Quiet"']);
    const orphans = db.query("SELECT COUNT(*) AS n FROM changes WHERE changeset_id NOT IN (SELECT id FROM changesets)").get() as { n: number };
    expect(orphans.n).toBe(0);
  });

  test("snapshot restores are not journaled and older changes then refuse", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-journal-"));
    try {
      const db = createDb(":memory:");
      const app = createApp(db, { seed: false, snapshotDir: dir });
      const b = await createBoard(app);
      const c = await createCard(app, b.id, { title: "A" });
      const snap = (await (await req(app, "POST", "/api/snapshots")).json()) as SnapshotInfo;
      const m = await web(app, "PATCH", `/api/cards/${c.id}`, { title: "B" });
      const restore = await req(app, "POST", `/api/snapshots/${snap.id}/restore`, { board_id: b.id });
      expect(restore.headers.get("X-Evelane-Changeset")).toBeNull();
      const u = await req(app, "POST", `/api/changesets/${changesetOf(m)}/revert`);
      expect(u.status).toBe(409);
      expect(await u.text()).toBe(`Can't undo: card #1 "A" was changed since`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the triggers record every column of every journaled table", () => {
    const { db } = fresh();
    const left = unjournaledColumns();
    for (const [table, columns] of Object.entries(journaledColumns())) {
      const schema = (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
      expect([table, [...columns, ...(left[table] ?? [])].sort()]).toEqual([table, [...schema].sort()]);
    }
  });

  test("undoing a split brings the epic back with its tags and removes the tasks", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const epic = await createCard(app, b.id, { title: "Epic", notes: "plan" });
    await req(app, "POST", `/api/cards/${epic.id}/events`, { text: "a note" });
    const r = await web(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["T1", "T2"], delete_epic: true });
    const { tags, tasks } = (await r.json()) as { tags: Tag[]; tasks: { id: number }[] };
    expect((await changesets(app, b.id))[0].summary).toBe("Split #1 into 2 cards");
    expect((await web(app, "POST", `/api/boards/${b.id}/undo`)).status).toBe(200);
    expect(await card(app, epic.id)).toMatchObject({ title: "Epic", notes: "plan", tag_ids: [] });
    for (const t of tasks) expect((await req(app, "GET", `/api/cards/${t.id}`)).status).toBe(404);
    // The epic had no tags, so the split made one; undo takes it away again.
    const data = (await (await req(app, "GET", `/api/boards/${b.id}`)).json()) as BoardData;
    expect(data.tags.map((t) => t.id)).not.toContain(tags[0].id);
    expect((await web(app, "POST", `/api/boards/${b.id}/redo`)).status).toBe(200);
    expect((await req(app, "GET", `/api/cards/${epic.id}`)).status).toBe(404);
    expect((await card(app, tasks[0].id)).tag_ids).toEqual([tags[0].id]);
  });

  test("undoing a tag's deletion refuses when a tag of that name was made since", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t = await createTag(app, b.id, { name: "x" });
    const del = await web(app, "DELETE", `/api/tags/${t.id}`);
    await createTag(app, b.id, { name: "x" });
    const u = await req(app, "POST", `/api/changesets/${changesetOf(del)}/revert`);
    expect(u.status).toBe(409);
    expect(await u.text()).toBe("Can't undo: something with the same name was created since");
  });

  test("adds the journal when upgrading an old database", async () => {
    const file = join(tmpdir(), `evelane-test-${crypto.randomUUID()}.db`);
    const legacy = new Database(file, { create: true });
    legacy.exec(`
      CREATE TABLE boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        next_card_number INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO boards (name) VALUES ('Legacy');
    `);
    legacy.close();
    const db = createDb(file);
    const app = createApp(db, { seed: false });
    const c = await createCard(app, 1, { title: "A" });
    expect((await changesets(app, 1)).map((s) => s.summary)).toEqual(['Created #1 "A"']);
    expect((await req(app, "POST", "/api/boards/1/undo")).status).toBe(200);
    expect((await req(app, "GET", `/api/cards/${c.id}`)).status).toBe(404);
    db.close();
    unlinkSync(file);
  });
});

// ---------- Agent skill ----------

describe("card search", () => {
  type Row = { id: number; number: number; column_id: string; title: string; archived_at: string | null; tag_ids: number[] };
  const search = async (app: Fresh["app"], boardId: number, qs = "") => {
    const r = await req(app, "GET", `/api/boards/${boardId}/cards${qs}`);
    expect(r.status).toBe(200);
    return (await r.json()) as Row[];
  };

  test("created_by: who created the card, from its log; as a parameter and in the filter", async () => {
    const { app, db } = fresh();
    const b = await createBoard(app);
    const post = (title: string, headers: Record<string, string>) =>
      app.request(`/api/boards/${b.id}/cards`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ title }),
      });
    await req(app, "PATCH", "/api/settings", { person_name: "Ada" });
    await post("person", { "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" });
    await post("own", { "X-Evelane-Agent": "tool/one" });
    await post("for Ada", { "X-Evelane-Agent": "tool/two", "X-Evelane-On-Behalf": "user" });
    const epic = await createCard(app, b.id, { title: "unnamed epic" });
    await app.request(`/api/cards/${epic.id}/split`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ tasks: ["split task"] }),
    });
    // A card from before the log: no creation event, matches no creator.
    db.exec(`INSERT INTO cards (board_id, number, column_id, position, title) VALUES (${b.id}, 99, 'backlog', 99, 'old')`);
    const titles = async (qs: string) => (await search(app, b.id, qs)).map((r) => r.title).sort();
    const param = (v: string) => titles(`?created_by=${encodeURIComponent(v)}`);
    const filter = (v: string) => titles(`?filter=${encodeURIComponent(v)}`);
    expect(await param("human")).toEqual(["person", "split task"]);
    expect(await param("human:ADA")).toEqual(["person", "split task"]);
    expect(await param("agent")).toEqual(["for Ada", "own", "unnamed epic"]);
    expect(await param("agent:tool/one")).toEqual(["own"]);
    expect(await param("agent-for")).toEqual(["for Ada"]);
    expect(await param("agent-for:Ada")).toEqual(["for Ada"]);
    expect(await param("agent-own")).toEqual(["own", "unnamed epic"]);
    expect(await filter("created_by:agent -created_by:agent-for")).toEqual(["own", "unnamed epic"]);
    expect(await filter('created_by:"agent:tool/two" OR created_by:human')).toEqual(["for Ada", "person", "split task"]);
    expect(await filter("-created_by:agent -created_by:human")).toEqual(["old"]);
    expect(await titles("?created_by=agent&filter=own")).toEqual(["own"]); // combined with AND
    for (const qs of ["?created_by=robot", "?created_by=human:", "?filter=created_by:nobody"]) {
      const r = await req(app, "GET", `/api/boards/${b.id}/cards${qs}`);
      expect(r.status).toBe(400);
      expect(await r.text()).toContain("created_by");
    }
  });

  test("lists the board's cards in board order, compact and without notes", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const tag = await createTag(app, b.id, { name: "t" });
    await createCard(app, b.id, { title: "later", column_id: "todo" });
    const first = await createCard(app, b.id, { title: "first", notes: "long notes", tag_ids: [tag.id] });
    const rows = await search(app, b.id);
    expect(rows.map((r) => r.title)).toEqual(["first", "later"]);
    expect(rows[0]).toEqual({
      id: first.id,
      number: first.number,
      column_id: "backlog",
      title: "first",
      archived_at: null,
      tag_ids: [tag.id],
    });
  });

  test("filters by text in title or notes, number, column and tags", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t1 = await createTag(app, b.id, { name: "t1" });
    const t2 = await createTag(app, b.id, { name: "t2" });
    const a = await createCard(app, b.id, { title: "Fix Login", tag_ids: [t1.id, t2.id] });
    const n = await createCard(app, b.id, { title: "Other", notes: "about the LOGIN page", column_id: "todo", tag_ids: [t1.id] });
    await createCard(app, b.id, { title: "Unrelated", notes: "100% done_" });
    expect((await search(app, b.id, "?q=login")).map((r) => r.id)).toEqual([a.id, n.id]);
    expect((await search(app, b.id, "?q=100%25")).map((r) => r.title)).toEqual(["Unrelated"]);
    expect((await search(app, b.id, "?q=%25")).map((r) => r.title)).toEqual(["Unrelated"]);
    expect((await search(app, b.id, `?number=${n.number}`)).map((r) => r.id)).toEqual([n.id]);
    expect((await search(app, b.id, `?number=%23${n.number}`)).map((r) => r.id)).toEqual([n.id]);
    expect((await search(app, b.id, "?column=todo")).map((r) => r.id)).toEqual([n.id]);
    expect((await search(app, b.id, `?tag=${t1.id}`)).map((r) => r.id)).toEqual([a.id, n.id]);
    expect((await search(app, b.id, `?tag=${t1.id}&tag=${t2.id}`)).map((r) => r.id)).toEqual([a.id]);
    expect((await search(app, b.id, `?q=login&column=backlog`)).map((r) => r.id)).toEqual([a.id]);
  });

  test("leaves archived cards out unless asked", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const kept = await createCard(app, b.id, { title: "kept" });
    const gone = await createCard(app, b.id, { title: "gone" });
    await req(app, "PATCH", `/api/cards/${gone.id}`, { archived: true });
    expect((await search(app, b.id)).map((r) => r.id)).toEqual([kept.id]);
    const archived = await search(app, b.id, "?archived=1");
    expect(archived.map((r) => r.id)).toEqual([gone.id]);
    expect(archived[0].archived_at).toMatch(/Z$/);
    expect((await search(app, b.id, "?archived=all")).map((r) => r.id)).toEqual([kept.id, gone.id]);
  });

  test("limit and offset page the rows; X-Evelane-Next-Offset says more match", async () => {
    const { app, db } = fresh();
    const b = await createBoard(app);
    const insert = db.query("INSERT INTO cards (board_id, number, column_id, position, title) VALUES (?, ?, 'backlog', ?, ?)");
    for (let i = 1; i <= 105; i++) insert.run(b.id, 1000 + i, i, `c${i}`);
    const page = async (qs: string) => {
      const r = await req(app, "GET", `/api/boards/${b.id}/cards${qs}`);
      expect(r.status).toBe(200);
      return { titles: ((await r.json()) as Row[]).map((x) => x.title), next: r.headers.get("X-Evelane-Next-Offset") };
    };
    const first = await page("");
    expect(first.titles.length).toBe(100); // the default
    expect(first.titles[0]).toBe("c1");
    expect(first.next).toBe("100");
    const rest = await page("?offset=100");
    expect(rest.titles).toEqual(["c101", "c102", "c103", "c104", "c105"]);
    expect(rest.next).toBeNull();
    expect(await page("?limit=105")).toEqual({ titles: first.titles.concat(rest.titles), next: null });
    expect(await page("?limit=2&offset=3")).toEqual({ titles: ["c4", "c5"], next: "5" });
    expect((await page("?offset=500")).titles).toEqual([]);
    // paging applies after the filters
    expect(await page(`?filter=${encodeURIComponent("c10 OR c2")}&limit=3`)).toEqual({ titles: ["c2", "c10", "c20"], next: "3" });
    for (const bad of ["limit=0", "limit=1001", "limit=x", "limit=1.5", "offset=-1", "offset=x"]) {
      const r = await req(app, "GET", `/api/boards/${b.id}/cards?${bad}`);
      expect(r.status).toBe(400);
      expect(await r.text()).toContain(bad.split("=")[0]);
    }
    expect((await req(app, "GET", `/api/boards/${b.id}/cards?limit=1000`)).status).toBe(200);
  });

  test("created_by pages too, reading creators only as far as the page needs", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const post = (title: string, agent: string) =>
      app.request(`/api/boards/${b.id}/cards`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Evelane-Agent": agent },
        body: JSON.stringify({ title }),
      });
    for (let i = 1; i <= 6; i++) await post(`t${i}`, i % 2 ? "tool/one" : "tool/two");
    const one = async (qs: string) => {
      const r = await req(app, "GET", `/api/boards/${b.id}/cards?created_by=agent:tool/one${qs}`);
      return { titles: ((await r.json()) as Row[]).map((x) => x.title), next: r.headers.get("X-Evelane-Next-Offset") };
    };
    expect(await one("&limit=2")).toEqual({ titles: ["t1", "t3"], next: "2" });
    expect(await one("&limit=2&offset=2")).toEqual({ titles: ["t5"], next: null });
    expect(await one("")).toEqual({ titles: ["t1", "t3", "t5"], next: null });
  });

  test("rejects bad filters and unknown boards", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    expect((await req(app, "GET", `/api/boards/${b.id}/cards?archived=yes`)).status).toBe(400);
    expect((await req(app, "GET", `/api/boards/${b.id}/cards?number=x`)).status).toBe(400);
    expect((await req(app, "GET", `/api/boards/${b.id}/cards?tag=t1`)).status).toBe(400);
    expect((await req(app, "GET", "/api/boards/999/cards")).status).toBe(404);
  });

  test("filter expressions: and, or, not, grouping, with the other parameters", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const ux = await createTag(app, b.id, { name: "ux" });
    const mobile = await createTag(app, b.id, { name: "mobile" });
    const bug = await createTag(app, b.id, { name: "Phase 1 — Core" });
    const a = await createCard(app, b.id, { title: "A", tag_ids: [ux.id] });
    const m = await createCard(app, b.id, { title: "M", notes: "Élan", tag_ids: [ux.id, mobile.id], column_id: "todo" });
    const p = await createCard(app, b.id, { title: "P", tag_ids: [bug.id] });
    const ids = async (qs: string) => (await search(app, b.id, qs)).map((r) => r.id);
    const f = (expr: string) => `?filter=${encodeURIComponent(expr)}`;
    expect(await ids(f("tag:ux -tag:mobile"))).toEqual([a.id]);
    expect(await ids(f("tag:mobile OR tag:\"Phase 1 — Core\""))).toEqual([p.id, m.id]);
    expect(await ids(f("(tag:ux OR tag:mobile) column:\"To Do\""))).toEqual([m.id]);
    expect(await ids(f("-tag:ux -tag:mobile"))).toEqual([p.id]);
    expect(await ids(f("elan"))).toEqual([m.id]);
    expect(await ids(`${f("tag:ux")}&column=todo`)).toEqual([m.id]);
    expect(await ids("?q=elan")).toEqual([m.id]); // q ignores accents and case too
    expect(await ids("?q=%C3%89LAN")).toEqual([m.id]);
    await req(app, "PATCH", `/api/cards/${p.id}`, { archived: true });
    expect(await ids(f("number:" + p.number))).toEqual([]);
    expect(await ids(f("archived:1"))).toEqual([p.id]);
    expect(await ids(f("archived:all tag:\"Phase 1 — Core\""))).toEqual([p.id]);
    expect((await req(app, "GET", `/api/boards/${b.id}/cards${f("archived:all")}&archived=0`)).status).toBe(400);
    expect(await ids(`${f("tag:ux")}&archived=0`)).toEqual([a.id, m.id]);
    expect(await ids(`${f("tag:ux")}&number=${m.number}`)).toEqual([m.id]);
    for (const bad of ["tag:nope", "column:nope", "(tag:ux", "tag:ux)", "foo:bar", "number:x"]) {
      const r = await req(app, "GET", `/api/boards/${b.id}/cards${f(bad)}`);
      expect(r.status).toBe(400);
    }
  });

  test("plain parameters give the same results with and without a filter, and tag names beat ids", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t = await createTag(app, b.id, { name: "t" });
    const a = await createCard(app, b.id, { title: "Café", notes: "x", tag_ids: [t.id] });
    const n = await createCard(app, b.id, { title: "Other", column_id: "todo" });
    const ids = async (qs: string) => (await search(app, b.id, qs)).map((r) => r.id);
    expect(await ids(`?number=${n.number}`)).toEqual([n.id]);
    expect(await ids(`?column=todo`)).toEqual([n.id]);
    expect(await ids(`?tag=${t.id}&q=CAFE`)).toEqual([a.id]);
    expect(await ids(`?tag=${t.id}&filter=cafe`)).toEqual([a.id]);
    expect(await ids(`?filter=`)).toEqual([a.id, n.id]);
    const numeric = await createTag(app, b.id, { name: String(t.id + 1000) });
    const withNumeric = await createCard(app, b.id, { title: "N", tag_ids: [numeric.id] });
    expect(await ids(`?filter=tag:${t.id + 1000}`)).toEqual([withNumeric.id]);
    expect(await ids(`?filter=tag:${t.id}`)).toEqual([a.id]);
  });

  test("filter length and nesting are capped", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const get = (expr: string) => req(app, "GET", `/api/boards/${b.id}/cards?filter=${encodeURIComponent(expr)}`);
    expect((await get("(".repeat(20000))).status).toBe(400);
    expect((await get("-".repeat(100000) + "a")).status).toBe(400);
    expect((await get("a ".repeat(1500))).status).toBe(400);
    expect((await get("(".repeat(60) + "a" + ")".repeat(60))).status).toBe(400);
    expect((await get("(".repeat(40) + "a" + ")".repeat(40))).status).toBe(200);
  });

  test("lean reads: board without cards, compact card writes, last log entries", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const tag = await createTag(app, b.id, { name: "t" });
    const card = await createCard(app, b.id, { title: "one", notes: "n", tag_ids: [tag.id] });
    const full = (await (await req(app, "GET", `/api/boards/${b.id}`)).json()) as any;
    expect(full.cards.length).toBe(1);
    const lean = (await (await req(app, "GET", `/api/boards/${b.id}?cards=0`)).json()) as any;
    expect(lean.cards).toBeUndefined();
    expect(lean.columns).toEqual(full.columns);
    expect(lean.tags).toEqual(full.tags);
    expect(lean.tags[0].count).toBe(1);
    expect(lean.filters).toEqual(full.filters);
    expect(lean.archived_count).toBe(0);
    const patched = (await (await req(app, "PATCH", `/api/cards/${card.id}?compact=1`, { title: "two" })).json()) as any;
    expect(patched.title).toBe("two");
    expect("notes" in patched).toBe(false);
    expect(patched.tag_ids).toEqual([tag.id]);
    const patchedFull = (await (await req(app, "PATCH", `/api/cards/${card.id}`, { title: "three" })).json()) as any;
    expect(patchedFull.notes).toBe("n");
    const made = await req(app, "POST", `/api/boards/${b.id}/cards?compact=1`, { title: "new", notes: "x" });
    expect(made.status).toBe(201);
    expect("notes" in ((await made.json()) as any)).toBe(false);
    for (const t of ["a", "b", "c"]) await req(app, "POST", `/api/cards/${card.id}/events`, { text: t });
    const last = (await (await req(app, "GET", `/api/cards/${card.id}/events?last=2`)).json()) as any[];
    expect(last.map((e) => e.text)).toEqual(["b", "c"]);
    expect((await req(app, "GET", `/api/cards/${card.id}/events?last=0`)).status).toBe(400);
    expect((await req(app, "GET", `/api/cards/${card.id}/events?last=x`)).status).toBe(400);
    const huge = await req(app, "GET", `/api/cards/${card.id}/events?last=${"9".repeat(400)}`);
    expect(huge.status).toBe(200);
    expect(((await huge.json()) as any[]).length).toBe(3);
  });

  test("reads one full card, archived or not", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const tag = await createTag(app, b.id, { name: "t" });
    const card = await createCard(app, b.id, { title: "one", notes: "the notes", tag_ids: [tag.id] });
    let r = await req(app, "GET", `/api/cards/${card.id}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ...card, archived_at: null, tag_ids: [tag.id] });
    await req(app, "PATCH", `/api/cards/${card.id}`, { archived: true });
    r = await req(app, "GET", `/api/cards/${card.id}`);
    expect(((await r.json()) as Row).archived_at).toMatch(/Z$/);
    expect((await req(app, "GET", "/api/cards/999")).status).toBe(404);
  });
});

// ---------- Snapshots ----------

describe("snapshots", () => {
  // A server with snapshots in a fresh folder; `done` removes the folder.
  function withSnapshots(options: { snapshotIntervalMs?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "evelane-snapshots-"));
    const db = createDb(":memory:");
    const app = createApp(db, { seed: false, snapshotDir: dir, ...options });
    return { db, app, dir, done: () => rmSync(dir, { recursive: true, force: true }) };
  }
  async function list(app: Fresh["app"]): Promise<SnapshotInfo[]> {
    const r = await req(app, "GET", "/api/snapshots");
    expect(r.status).toBe(200);
    return ((await r.json()) as { snapshots: SnapshotInfo[] }).snapshots;
  }
  async function take(app: Fresh["app"]): Promise<SnapshotInfo> {
    const r = await req(app, "POST", "/api/snapshots");
    expect(r.status).toBe(201);
    return r.json();
  }
  async function restore(app: Fresh["app"], id: string, boardId: number, headers: Record<string, string> = {}) {
    return app.request(`/api/snapshots/${id}/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ board_id: boardId }),
    });
  }
  // Everything a restore brings back, for comparing a board before and after.
  async function state(app: Fresh["app"], boardId: number) {
    const board = await (await req(app, "GET", `/api/boards/${boardId}`)).json();
    const archived = await (await req(app, "GET", `/api/boards/${boardId}/archived`)).json();
    const logs: Record<number, unknown> = {};
    for (const c of [...board.cards, ...archived] as Card[]) {
      logs[c.id] = await (await req(app, "GET", `/api/cards/${c.id}/events`)).json();
    }
    return { board, archived, logs };
  }

  test("GET /api/info says where the data is, null for what the server lacks", async () => {
    const { app } = fresh();
    expect(await (await req(app, "GET", "/api/info")).json()).toEqual({
      data_dir: null,
      snapshot_dir: null,
      backup_dir: null,
    });
    const db = createDb(":memory:");
    db.query("INSERT INTO settings (key, value) VALUES ('backup_dir', ?)").run(JSON.stringify("/mnt/nas/evelane"));
    const configured = createApp(db, {
      seed: false,
      dataDir: "/data/evelane",
      snapshotDir: "/data/evelane/snapshots",
    });
    expect(await (await configured.request("/api/info")).json()).toEqual({
      data_dir: "/data/evelane",
      snapshot_dir: "/data/evelane/snapshots",
      backup_dir: "/mnt/nas/evelane", // the backup_dir setting
    });
  });

  test("are off without a folder: none listed, none taken or restored", async () => {
    const { app } = fresh();
    expect(await (await req(app, "GET", "/api/snapshots")).json()).toEqual({ snapshots: [], last_attempt: null });
    expect((await req(app, "POST", "/api/snapshots")).status).toBe(409);
    expect((await req(app, "POST", "/api/snapshots/x/restore", { board_id: 1 })).status).toBe(409);
  });

  test("takes one on demand and lists it with its boards, newest first", async () => {
    const { app, done } = withSnapshots();
    const board = await createBoard(app, "Mine");
    await createCard(app, board.id, { title: "a" });
    const archived = await createCard(app, board.id, { title: "b" });
    await req(app, "PATCH", `/api/cards/${archived.id}`, { archived: true });
    const first = await take(app);
    expect(first.reason).toBe("manual");
    expect(first.id).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_manual$/);
    expect(Date.parse(first.created_at)).not.toBeNaN();
    expect(first.size).toBeGreaterThan(0);
    expect(first.boards).toEqual([{ id: board.id, name: "Mine", cards: 1 }]);
    const second = await take(app);
    expect(second.created_at > first.created_at).toBe(true); // same millisecond or not
    expect((await list(app)).map((s) => s.id)).toEqual([second.id, first.id]);
    done();
  });

  test("restores one board as it was and leaves the others alone", async () => {
    const { app, done } = withSnapshots();
    const board = await createBoard(app, "Mine");
    const other = await createBoard(app, "Other");
    const tag = await createTag(app, board.id, { name: "bug" });
    const kept = await createCard(app, board.id, { title: "kept", notes: "n", tag_ids: [tag.id] });
    const gone = await createCard(app, board.id, { title: "gone", column_id: "done" });
    const archived = await createCard(app, board.id, { title: "archived" });
    await req(app, "PATCH", `/api/cards/${archived.id}`, { archived: true });
    await req(app, "POST", `/api/cards/${kept.id}/events`, { text: "a note" });
    await req(app, "PUT", `/api/boards/${board.id}/filters`, { with: [tag.id] });
    await req(app, "PATCH", `/api/boards/${board.id}`, { palette: { red: "#aa0000" } });
    const theme = (await (await req(app, "POST", `/api/boards/${board.id}/themes`, { name: "Night" })).json()) as { id: number };
    await req(app, "PATCH", `/api/boards/${board.id}`, { theme_id: theme.id });
    const before = await state(app, board.id);
    const snap = await take(app);

    // Changes of every kind after the snapshot.
    await req(app, "PATCH", `/api/boards/${board.id}`, { name: "Renamed", palette: { blue: "#0000aa" } });
    await req(app, "DELETE", `/api/themes/${theme.id}`);
    await req(app, "POST", `/api/boards/${board.id}/themes`, { name: "Added" });
    await req(app, "PATCH", `/api/cards/${kept.id}`, { title: "edited", column_id: "doing", tag_ids: [] });
    await req(app, "DELETE", `/api/cards/${gone.id}`);
    await req(app, "PATCH", `/api/cards/${archived.id}`, { archived: false });
    const added = await createCard(app, board.id, { title: "added" });
    await req(app, "POST", `/api/boards/${board.id}/columns`, { title: "Review" });
    await req(app, "DELETE", `/api/tags/${tag.id}`);
    await createCard(app, other.id, { title: "other's" });
    const otherBefore = await state(app, other.id);

    const r = await restore(app, snap.id, board.id, { "X-Evelane-On-Behalf": "user" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { board: Board; snapshot: SnapshotInfo };
    expect(body.board).toEqual({ id: board.id, name: "Mine" });
    expect(body.snapshot.reason).toBe("restore");
    expect(body.snapshot.boards.find((b) => b.id === board.id)!.name).toBe("Renamed");

    const after = await state(app, board.id);
    expect(after.board).toEqual(before.board);
    expect(after.archived).toEqual(before.archived);
    // Each card's log is the snapshot's, plus who restored the board.
    for (const id of Object.keys(before.logs).map(Number)) {
      expect(after.logs[id]).toEqual(before.logs[id]);
      const all = (await (await req(app, "GET", `/api/cards/${id}/events?all=1`)).json()) as {
        kind: string;
        text: string;
        author_kind: string;
        on_behalf_of: string | null;
      }[];
      const last = all[all.length - 1];
      expect(last.kind).toBe("snapshot_restored");
      expect(last.text).toMatch(/^Board restored to the snapshot of \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
      expect([last.author_kind, last.on_behalf_of]).toEqual(["agent", "You"]);
    }
    expect((await req(app, "GET", `/api/cards/${added.id}`)).status).toBe(404);
    expect(await state(app, other.id)).toEqual(otherBefore);
    // Card numbers are never reused, even after going back in time.
    expect((await createCard(app, board.id, { title: "next" })).number).toBe(added.number + 1);
    done();
  });

  test("a restore can be undone by restoring the snapshot it took", async () => {
    const { app, done } = withSnapshots();
    const board = await createBoard(app, "Mine");
    const snap = await take(app);
    await createCard(app, board.id, { title: "later" });
    const later = await state(app, board.id);
    const { snapshot } = (await (await restore(app, snap.id, board.id)).json()) as { snapshot: SnapshotInfo };
    expect((await state(app, board.id)).board.cards).toEqual([]);
    expect((await restore(app, snapshot.id, board.id)).status).toBe(200);
    expect((await state(app, board.id)).board).toEqual(later.board);
    done();
  });

  test("brings back a board deleted since the snapshot", async () => {
    const { app, done } = withSnapshots();
    const board = await createBoard(app, "Mine");
    await createCard(app, board.id, { title: "a" });
    const before = await state(app, board.id);
    const snap = await take(app);
    await req(app, "DELETE", `/api/boards/${board.id}`);
    expect((await restore(app, snap.id, board.id)).status).toBe(200);
    expect((await state(app, board.id)).board).toEqual(before.board);
    expect(await (await req(app, "GET", "/api/boards")).json()).toEqual([{ id: board.id, name: "Mine" }]);
    done();
  });

  test("restores from a snapshot of an older database shape", async () => {
    const { app, dir, done } = withSnapshots();
    const old = new Database(join(dir, "2026-01-01T00-00-00-000Z_start.db"), { create: true });
    old.exec(`
      CREATE TABLE boards (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE cards (id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE, column_id TEXT NOT NULL,
        position REAL NOT NULL DEFAULT 0, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
      INSERT INTO boards (name) VALUES ('Old');
      INSERT INTO cards (board_id, column_id, title) VALUES (1, 'todo', 'old card');
    `);
    old.close();
    const [listed] = await list(app);
    expect(listed.boards).toEqual([{ id: 1, name: "Old", cards: 1 }]);
    expect((await restore(app, listed.id, 1)).status).toBe(200);
    const data = (await (await req(app, "GET", "/api/boards/1")).json()) as BoardData;
    expect(data.board.name).toBe("Old");
    expect(data.columns.map((c) => c.title)).toEqual(["Backlog", "To Do", "In Progress", "Done"]);
    expect(data.cards.map((c) => [c.title, c.number, c.column_id])).toEqual([["old card", 1, "todo"]]);
    done();
  });

  test("restore rejects unknown snapshots, foreign boards and bad input", async () => {
    const { app, done } = withSnapshots();
    const board = await createBoard(app);
    const snap = await take(app);
    expect((await restore(app, "2020-01-01T00-00-00-000Z_manual", board.id)).status).toBe(404);
    expect((await restore(app, "..%2F..%2Fetc", board.id)).status).toBe(404);
    expect((await restore(app, snap.id, 999)).status).toBe(404);
    expect((await req(app, "POST", `/api/snapshots/${snap.id}/restore`, { board_id: "1" })).status).toBe(400);
    expect((await req(app, "POST", `/api/snapshots/${snap.id}/restore`, {})).status).toBe(400);
    expect((await app.request(`/api/snapshots/${snap.id}/restore`, { method: "POST" })).status).toBe(400);
    const bad = { method: "POST", body: "{", headers: { "Content-Type": "application/json" } };
    expect((await app.request(`/api/snapshots/${snap.id}/restore`, bad)).status).toBe(400);
    expect((await list(app)).length).toBe(1); // no restore happened, so no snapshot before one
    done();
  });

  test("are taken before deleting a board, a column or a tag, and before a bulk archive", async () => {
    const { app, done } = withSnapshots();
    const board = await createBoard(app);
    const doomed = await createBoard(app, "Doomed");
    const tag = await createTag(app, board.id, { name: "t" });
    await createCard(app, board.id, { title: "c", tag_ids: [tag.id] });
    const reasons = async () => (await list(app)).map((s) => s.reason).reverse();

    // Refused or empty operations take none.
    await req(app, "DELETE", "/api/boards/999");
    await req(app, "DELETE", `/api/boards/${board.id}/columns/backlog`); // has a card
    await req(app, "POST", `/api/boards/${board.id}/archive`, { column_id: "done" }); // empty
    expect(await reasons()).toEqual([]);

    await req(app, "DELETE", `/api/boards/${board.id}/columns/done`);
    await req(app, "POST", `/api/boards/${board.id}/archive`, { tag_id: tag.id });
    await req(app, "DELETE", `/api/tags/${tag.id}`);
    await req(app, "DELETE", `/api/boards/${doomed.id}`);
    const all = await list(app);
    expect(all.map((s) => s.reason).reverse()).toEqual(["delete-column", "archive", "delete-tag", "delete-board"]);
    // Each holds the state from just before.
    expect(all[0].boards.map((b) => b.name)).toEqual(["Test Board", "Doomed"]);
    done();
  });

  test("are taken on a timer, only when something changed", async () => {
    const { app, done } = withSnapshots({ snapshotIntervalMs: 20 });
    await Bun.sleep(60);
    expect(await list(app)).toEqual([]);
    await createBoard(app);
    await Bun.sleep(60);
    const after = await list(app);
    expect(after.map((s) => s.reason)).toEqual(["hourly"]);
    await take(app); // taking one is not a change
    await Bun.sleep(60);
    expect((await list(app)).length).toBe(2);
    done();
  });

  test("retention keeps every snapshot for 2 days, then the newest of each day for 30", () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-snapshots-"));
    const now = new Date("2026-03-31T12:00:00.000Z");
    const names = [
      "2026-03-31T11-00-00-000Z_hourly", // hours old
      "2026-03-30T01-00-00-000Z_hourly", // 1.5 days
      "2026-03-29T13-00-00-000Z_hourly", // just under 2 days
      "2026-03-29T11-00-00-000Z_hourly", // just over: newest of its day past 2 days
      "2026-03-29T10-00-00-000Z_start",
      "2026-03-20T23-00-00-000Z_manual",
      "2026-03-20T05-00-00-000Z_hourly",
      "2026-03-02T00-00-00-000Z_hourly", // 29.5 days
      "2026-03-01T11-00-00-000Z_hourly", // over 30 days
    ];
    for (const n of names) writeFileSync(join(dir, `${n}.db`), "");
    writeFileSync(join(dir, "notes.txt"), ""); // not a snapshot: left alone
    const deleted = pruneSnapshots(dir, now);
    expect(deleted.sort()).toEqual([
      "2026-03-01T11-00-00-000Z_hourly",
      "2026-03-20T05-00-00-000Z_hourly",
      "2026-03-29T10-00-00-000Z_start",
    ]);
    expect(readdirSync(dir).length).toBe(names.length - 3 + 1);
    rmSync(dir, { recursive: true, force: true });
  });

  test("the command-line restore replaces the whole database and keeps the old one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-snapshots-"));
    const dbPath = join(dir, "evelane.db");
    let db = createDb(dbPath);
    let app = createApp(db, { seed: false, snapshotDir: join(dir, "snapshots") });
    await createBoard(app, "First");
    const snap = await take(app);
    await createBoard(app, "Second");
    db.close();

    const notEvelane = join(dir, "other.db");
    new Database(notEvelane, { create: true }).close();
    expect(() => restoreDatabase(dbPath, join(dir, "snapshots"), notEvelane)).toThrow("not an Evelane database");
    expect(() => restoreDatabase(dbPath, join(dir, "snapshots"), "nope")).toThrow("no snapshot or file");
    expect(() => restoreDatabase(dbPath, join(dir, "snapshots"), dbPath)).toThrow("the database itself");

    const { saved } = restoreDatabase(dbPath, join(dir, "snapshots"), snap.id);
    expect(saved).toMatch(/_cli-restore\.db$/);
    db = createDb(dbPath);
    app = createApp(db, { seed: false });
    expect((await (await req(app, "GET", "/api/boards")).json()).map((b: Board) => b.name)).toEqual(["First"]);
    db.close();
    const kept = new Database(saved!, { readonly: true });
    expect(kept.query("SELECT name FROM boards ORDER BY id").all()).toEqual([{ name: "First" }, { name: "Second" }]);
    kept.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------- Self-update (src/update.ts, src/http/routes/update.ts) ----------

describe("self-update", () => {
  const NEW_BIN = new TextEncoder().encode("evelane 1.3.0 binary");

  // A server whose updater talks to a fake GitHub and replaces a fake binary
  // in a temporary folder; snapshots go to that folder too.
  function updatable(
    over: Parameters<typeof fakeInstall>[1] = {},
    gh: Parameters<typeof fakeGithub>[2] = {},
    snapshots = true,
    limits: Parameters<typeof createUpdater>[1] = {},
  ) {
    const k = keyPair();
    const github = fakeGithub(NEW_BIN, k.sign, gh);
    const install = fakeInstall(github.fetch, { publicKey: k.pub, ...over });
    const restarted: string[] = [];
    const db = createDb(":memory:");
    const app = createApp(db, {
      seed: false,
      snapshotDir: snapshots ? join(install.dir, "snapshots") : undefined,
      updater: createUpdater(install.io, limits),
      onUpdated: (v) => restarted.push(v),
    });
    return { app, db, github, restarted, ...install };
  }

  test("GET /api/update checks the latest release, only when asked", async () => {
    const u = updatable();
    expect(u.github.calls).toEqual([]); // nothing at start
    const r = await req(u.app, "GET", "/api/update");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      current: "1.2.0",
      latest: "1.3.0",
      available: true,
      notes_url: "https://github.com/AdrianoBotti/Evelane/releases/tag/v1.3.0",
    });
    expect(u.github.calls).toEqual(["https://api.github.com/repos/AdrianoBotti/Evelane/releases/latest"]);
    u.cleanup();
  });

  test("refuses for dev builds, builds without a key, and servers without an updater, with no request to GitHub", async () => {
    for (const [over, text] of [
      [{ version: "dev" }, "Updates are off for development builds"],
      [{ publicKey: null }, "no update key"],
    ] as const) {
      const u = updatable(over);
      for (const method of ["GET", "POST"]) {
        const r = await req(u.app, method, "/api/update");
        expect(r.status).toBe(409);
        expect(await r.text()).toContain(text);
      }
      expect(u.github.calls).toEqual([]);
      expect(u.restarted).toEqual([]);
      u.cleanup();
    }
    const { app } = fresh();
    expect((await req(app, "GET", "/api/update")).status).toBe(409);
    expect(await (await req(app, "POST", "/api/update")).text()).toBe("Updates are not available on this server");
  });

  test("GET says when GitHub can't be reached, as a 502", async () => {
    const u = updatable({}, { tamper: "offline" });
    const r = await req(u.app, "GET", "/api/update");
    expect(r.status).toBe(502);
    expect(await r.text()).toContain("could not reach GitHub");
    u.cleanup();
  });

  test("POST /api/update installs: verified download, an update snapshot, the swap, then the restart", async () => {
    const u = updatable();
    const r = await req(u.app, "POST", "/api/update");
    expect(r.status).toBe(202);
    const body = (await r.json()) as { version: string; snapshot: string; restarting: boolean };
    expect(body.version).toBe("1.3.0");
    expect(body.restarting).toBe(true);
    expect(body.snapshot).toMatch(/_update$/);
    expect(existsSync(join(u.dir, "snapshots", `${body.snapshot}.db`))).toBe(true);
    expect(readFileSync(u.io.execPath, "utf8")).toBe("evelane 1.3.0 binary");
    expect(readFileSync(join(u.dir, "evelane.old"), "utf8")).toBe("running 1.2.0");
    expect(JSON.parse(readFileSync(join(u.dir, "evelane.old.json"), "utf8")).snapshot).toBe(body.snapshot);
    // The snapshot is listed with its reason.
    const list = (await (await req(u.app, "GET", "/api/snapshots")).json()) as { snapshots: { id: string; reason: string }[] };
    expect(list.snapshots.find((s) => s.id === body.snapshot)?.reason).toBe("update");
    // The restart comes after the response.
    expect(u.restarted).toEqual([]);
    await Bun.sleep(150);
    expect(u.restarted).toEqual(["1.3.0"]);
    u.cleanup();
  });

  test("once an update is in place, another install is refused until the restart, keeping the .old rollback needs", async () => {
    const u = updatable();
    expect((await req(u.app, "POST", "/api/update")).status).toBe(202);
    const again = await req(u.app, "POST", "/api/update");
    expect(again.status).toBe(409);
    expect(await again.text()).toBe("Evelane is restarting to finish updating to 1.3.0");
    expect(readFileSync(join(u.dir, "evelane.old"), "utf8")).toBe("running 1.2.0");
    await Bun.sleep(150);
    expect(u.restarted).toEqual(["1.3.0"]);
    u.cleanup();
  });

  test("a GitHub that doesn't answer times out as a 502, and the next install can run", async () => {
    const u = updatable({}, { hang: "api" }, true, { apiTimeoutMs: 50 });
    const r = await req(u.app, "POST", "/api/update");
    expect(r.status).toBe(502);
    expect(await r.text()).toContain("could not reach GitHub");
    const next = await req(u.app, "POST", "/api/update");
    expect(await next.text()).not.toContain("already being installed");
    u.cleanup();
  });

  test("the download doesn't hold up writes; the snapshot is taken in turn with them, after the ones before it", async () => {
    const k = keyPair();
    const github = fakeGithub(NEW_BIN, k.sign);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const install = fakeInstall(async (url, init) => {
      if (url.endsWith("/evelane")) await gate; // the binary download waits
      return github.fetch(url, init);
    }, { publicKey: k.pub });
    const app = createApp(createDb(":memory:"), {
      seed: false,
      snapshotDir: join(install.dir, "snapshots"),
      updater: createUpdater(install.io),
      onUpdated: () => {},
    });
    const update = req(app, "POST", "/api/update");
    await Bun.sleep(20);
    // A write while the download is under way goes through at once.
    const board = await createBoard(app, "Written during the download");
    open();
    const r = await update;
    expect(r.status).toBe(202);
    const { snapshot } = (await r.json()) as { snapshot: string };
    const snap = new Database(join(install.dir, "snapshots", `${snapshot}.db`), { readonly: true });
    expect(snap.query("SELECT name FROM boards WHERE id = ?").get(board.id)).toEqual({ name: "Written during the download" });
    snap.close();
    install.cleanup();
  });

  test("POST refuses a bad signature, an up-to-date server, and a server without snapshots; the program stays", async () => {
    for (const [gh, snapshots, status, text] of [
      [{ tamper: "sig" as const }, true, 502, "signature doesn't match"],
      [{ tag: "v1.2.0" }, true, 409, "already the latest version"],
      [{}, false, 409, "Snapshots are not enabled"],
    ] as const) {
      const u = updatable({}, gh, snapshots);
      const r = await req(u.app, "POST", "/api/update");
      expect(r.status).toBe(status);
      expect(await r.text()).toContain(text);
      expect(readFileSync(u.io.execPath, "utf8")).toBe("running 1.2.0");
      expect(existsSync(join(u.dir, "evelane.new"))).toBe(false);
      expect(existsSync(join(u.dir, "evelane.old"))).toBe(false);
      await Bun.sleep(150);
      expect(u.restarted).toEqual([]);
      u.cleanup();
    }
  });

  test("an update request is not journaled", async () => {
    const u = updatable({}, { tag: "v1.2.0" });
    await req(u.app, "POST", "/api/update");
    expect((u.db.query("SELECT COUNT(*) AS n FROM changesets").get() as { n: number }).n).toBe(0);
    u.cleanup();
  });
});

describe("settings", () => {
  test("reads the defaults and saves a change", async () => {
    const { app } = fresh();
    expect(await (await req(app, "GET", "/api/settings")).json()).toEqual({ person_name: "You", backup_dir: null, controls_always: false, show_created_by: false });
    const r = await req(app, "PATCH", "/api/settings", { person_name: "  Ada  " });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ person_name: "Ada", backup_dir: null, controls_always: false, show_created_by: false });
    expect(await (await req(app, "PATCH", "/api/settings", {})).json()).toEqual({ person_name: "Ada", backup_dir: null, controls_always: false, show_created_by: false }); // left out: kept
  });

  test("controls_always and show_created_by: booleans, refused otherwise without changing anything", async () => {
    const { app } = fresh();
    const r = await req(app, "PATCH", "/api/settings", { controls_always: true, show_created_by: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ controls_always: true, show_created_by: true });
    expect(await (await req(app, "PATCH", "/api/settings", { show_created_by: false })).json()).toMatchObject({ controls_always: true, show_created_by: false });
    for (const field of ["controls_always", "show_created_by"]) {
      for (const value of ["yes", 1, null]) {
        const bad = await req(app, "PATCH", "/api/settings", { [field]: value, person_name: "Ada" });
        expect(bad.status).toBe(400);
        expect(await bad.text()).toContain(field);
      }
    }
    expect(await (await req(app, "GET", "/api/settings")).json()).toEqual({ person_name: "You", backup_dir: null, controls_always: true, show_created_by: false });
  });

  test("refuses an invalid person_name without changing anything", async () => {
    const { app } = fresh();
    for (const person_name of ["  ", "x".repeat(101), 5, null]) {
      const r = await req(app, "PATCH", "/api/settings", { person_name });
      expect(r.status).toBe(400);
      expect(await r.text()).toContain("person_name");
    }
    expect(await (await req(app, "GET", "/api/settings")).json()).toEqual({ person_name: "You", backup_dir: null, controls_always: false, show_created_by: false });
  });

  test("backup_dir: an absolute, writable folder other than the snapshots, which gets the latest snapshot at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-backup-"));
    try {
      const snaps = join(dir, "snapshots");
      const app = createApp(createDb(":memory:"), { seed: false, snapshotDir: snaps });
      const taken = (await (await req(app, "POST", "/api/snapshots")).json()) as { id: string };
      const file = join(dir, "a-file");
      writeFileSync(file, "");
      for (const [backup_dir, message] of [
        ["relative/folder", "absolute"],
        [snaps, "snapshots folder"],
        [join(snaps, "inside"), "snapshots folder"],
        [join(file, "sub"), "can't be used"],
        [5, "backup_dir must be a string"],
      ] as const) {
        const r = await req(app, "PATCH", "/api/settings", { backup_dir, person_name: "Ada" });
        expect(r.status).toBe(400);
        expect(await r.text()).toContain(message);
      }
      // Nothing saved by a refused request, the name included.
      expect(await (await req(app, "GET", "/api/settings")).json()).toEqual({ person_name: "You", backup_dir: null, controls_always: false, show_created_by: false });

      const backup = join(dir, "nas", "evelane");
      const r = await req(app, "PATCH", "/api/settings", { backup_dir: `  ${backup} ` });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ person_name: "You", backup_dir: backup });
      expect(readdirSync(backup)).toEqual([`${taken.id}.db`]); // created, and the latest snapshot copied
      expect(((await (await req(app, "GET", "/api/info")).json()) as { backup_dir: string }).backup_dir).toBe(backup);

      for (const off of [null, ""]) {
        await req(app, "PATCH", "/api/settings", { backup_dir: backup });
        const r2 = await req(app, "PATCH", "/api/settings", { backup_dir: off });
        expect(((await r2.json()) as { backup_dir: string | null }).backup_dir).toBeNull();
      }
      const later = (await (await req(app, "POST", "/api/snapshots")).json()) as { id: string };
      expect(readdirSync(backup)).not.toContain(`${later.id}.db`); // off: no more copies
      expect(existsSync(join(snaps, "inside"))).toBe(false); // a refused folder is not left behind
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.if(process.platform !== "win32")("backup_dir: a link to the snapshots folder, or into it, is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-backup-"));
    try {
      const snaps = join(dir, "snapshots");
      const app = createApp(createDb(":memory:"), { seed: false, snapshotDir: snaps });
      const first = (await (await req(app, "POST", "/api/snapshots")).json()) as { id: string };
      mkdirSync(join(snaps, "sub"));
      symlinkSync(snaps, join(dir, "link"));
      symlinkSync(join(snaps, "sub"), join(dir, "sublink"));
      for (const backup_dir of [join(dir, "link"), join(dir, "sublink"), join(dir, "link", "new")]) {
        const r = await req(app, "PATCH", "/api/settings", { backup_dir });
        expect(r.status).toBe(400);
        expect(await r.text()).toContain("snapshots folder");
      }
      expect(existsSync(join(snaps, "new"))).toBe(false);
      await req(app, "POST", "/api/snapshots");
      expect(readdirSync(snaps)).toContain(`${first.id}.db`); // nothing pruned
      // A folder that holds the snapshots folder deeper down is fine: pruning
      // only looks at the files directly in it.
      expect((await req(app, "PATCH", "/api/settings", { backup_dir: dir })).status).toBe(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a person's undo and redo cover changes made under an earlier name", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const card = await createCard(app, b.id, { title: "A" });
    await webReq(app, "PATCH", `/api/cards/${card.id}`, { title: "B" }); // as "You"
    await req(app, "PATCH", "/api/settings", { person_name: "Ada" });
    expect((await webReq(app, "POST", `/api/boards/${b.id}/undo`)).status).toBe(200);
    expect(((await (await req(app, "GET", `/api/cards/${card.id}`)).json()) as Card).title).toBe("A");
    await req(app, "PATCH", "/api/settings", { person_name: "Bob" });
    expect((await webReq(app, "POST", `/api/boards/${b.id}/redo`)).status).toBe(200);
    expect(((await (await req(app, "GET", `/api/cards/${card.id}`)).json()) as Card).title).toBe("B");
  });

  test("settings stay out of undo and History", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const r = await webReq(app, "PATCH", "/api/settings", { person_name: "Ada" });
    expect(r.headers.get("X-Evelane-Changeset")).toBeNull();
    expect((await webReq(app, "POST", `/api/boards/${b.id}/undo`)).status).toBe(409); // nothing to undo
  });
});

describe("evelane skill", () => {
  test("documents every API route", async () => {
    const { app } = fresh();
    const dir = join(import.meta.dir, "..", "skills", "evelane");
    const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
    expect(files).toContain("SKILL.md");
    const skill = (await Promise.all(files.map((f) => Bun.file(join(dir, f)).text()))).join("\n");
    const routes = app.routes
      .filter((r) => r.path.startsWith("/api/") && r.method !== "ALL")
      .map((r) => `${r.method} ${r.path}`);
    expect(routes.length).toBeGreaterThan(0);
    const missing = [...new Set(routes)].filter((r) => !skill.includes(`\`${r}`));
    expect(missing).toEqual([]);
  });
});

// ---------- Snapshot status, start snapshots, stats retention, log rotation ----------

describe("snapshot and log hygiene", () => {
  type Listed = { snapshots: SnapshotInfo[]; last_attempt: { at: string; reason: string; id: string | null; error: string | null } | null };
  const listed = async (app: Fresh["app"]) => (await (await req(app, "GET", "/api/snapshots")).json()) as Listed;

  test("GET /api/snapshots reports the latest attempt, and a failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-snapshots-"));
    const app = createApp(createDb(":memory:"), { seed: false, snapshotDir: dir });
    expect((await listed(app)).last_attempt).toBeNull();
    const taken = (await (await req(app, "POST", "/api/snapshots")).json()) as SnapshotInfo;
    expect((await listed(app)).last_attempt).toEqual({ at: taken.created_at, reason: "manual", id: taken.id, error: null });
    // The folder becomes a file: the next snapshot can't be written.
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "not a folder");
    const board = await createBoard(app);
    expect((await req(app, "DELETE", `/api/boards/${board.id}`)).status).toBe(200); // still runs
    const { last_attempt } = await listed(app);
    expect(last_attempt?.reason).toBe("delete-board");
    expect(last_attempt?.id).toBeNull();
    expect(last_attempt?.error).toBeTruthy();
    unlinkSync(dir);
  });

  test("the attempt at start is reported until the next one", async () => {
    const failed = { at: "2026-12-07T10:00:00.000Z", reason: "start" as const, id: null, error: "disk full" };
    const app = createApp(createDb(":memory:"), { seed: false, snapshotDir: "/nonexistent", startSnapshot: failed });
    expect((await listed(app)).last_attempt).toEqual(failed);
  });

  test("a start snapshot is only needed when something other than request stats changed", () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-snapshots-"));
    const db = createDb(":memory:");
    expect(unchangedSinceLatest(db, dir)).toBe(false); // no snapshot yet
    db.exec("INSERT INTO boards (name) VALUES ('B')");
    takeSnapshot(db, dir, "start");
    expect(unchangedSinceLatest(db, dir)).toBe(true);
    db.exec(
      "INSERT INTO api_requests (at, method, route, path, status, req_bytes, res_bytes, duration_ms) VALUES ('2026-12-07T00:00:00Z', 'GET', '/api/boards', '/api/boards', 200, 0, 2, 1)",
    );
    expect(unchangedSinceLatest(db, dir)).toBe(true); // stats don't count
    db.exec("UPDATE boards SET name = 'Renamed'");
    expect(unchangedSinceLatest(db, dir)).toBe(false);
    takeSnapshot(db, dir, "start", new Date(Date.now() + 1000));
    expect(unchangedSinceLatest(db, dir)).toBe(true);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    expect(unchangedSinceLatest(db, dir)).toBe(false); // another schema
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("request stats older than 90 days are deleted", () => {
    const db = createDb(":memory:");
    const insert = db.query(
      "INSERT INTO api_requests (at, method, route, path, status, req_bytes, res_bytes, duration_ms) VALUES (?, 'GET', '/api/boards', '/api/boards', 200, 0, 2, 1)",
    );
    const now = new Date("2026-12-07T12:00:00.000Z");
    insert.run("2026-09-07T11:59:59.000Z"); // 91 days old
    insert.run("2026-09-08T12:00:01.000Z"); // under 90 days
    expect(STATS_RETENTION_DAYS).toBe(90);
    expect(pruneRequestStats(db, now)).toBe(1);
    expect((db.query("SELECT at FROM api_requests").all() as { at: string }[]).map((r) => r.at)).toEqual([
      "2026-09-08T12:00:01.000Z",
    ]);
    db.close();
  });

  test("the server deletes old request stats when it starts", () => {
    const db = createDb(":memory:");
    db.exec(
      "INSERT INTO api_requests (at, method, route, path, status, req_bytes, res_bytes, duration_ms) VALUES ('2020-01-01T00:00:00.000Z', 'GET', '/api/boards', '/api/boards', 200, 0, 2, 1)",
    );
    createApp(db, { seed: false });
    expect((db.query("SELECT COUNT(*) AS n FROM api_requests").get() as { n: number }).n).toBe(0);
    db.close();
  });

  test("the log file is rotated by size, keeping two old files", () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-log-"));
    const file = join(dir, "evelane.log");
    const log = createLogger(file, { maxBytes: 200 });
    const origLog = console.log;
    console.log = () => {};
    try {
      for (let i = 0; i < 20; i++) log("info", `line ${i} ${"x".repeat(40)}`);
    } finally {
      console.log = origLog;
    }
    expect(readdirSync(dir).sort()).toEqual(["evelane.log", "evelane.log.1", "evelane.log.2"]);
    for (const f of readdirSync(dir)) expect(statSync(join(dir, f)).size).toBeLessThanOrEqual(200);
    expect(readFileSync(file, "utf8")).toContain("line 19 ");
    expect(LOG_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(LOG_KEEP).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------- Security headers (src/http/security.ts) ----------

describe("security headers", () => {
  const sha256 = (s: string) => `'sha256-${new Bun.CryptoHasher("sha256").update(s).digest("base64")}'`;
  const directives = (r: Response) =>
    new Map(
      (r.headers.get("Content-Security-Policy") ?? "")
        .split(";")
        .map((d) => d.trim().split(/\s+/))
        .map(([name, ...values]) => [name, values] as const),
    );

  function expectHardened(r: Response) {
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.headers.get("Referrer-Policy")).toBe("no-referrer");
    const csp = directives(r);
    expect(csp.get("default-src")).toEqual(["'self'"]);
    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("base-uri")).toEqual(["'none'"]);
    expect(csp.get("style-src-elem")).toEqual(["'self'"]);
    expect(csp.get("style-src-attr")).toEqual(["'unsafe-inline'"]);
    expect(csp.get("script-src")?.[0]).toBe("'self'");
    expect(csp.get("script-src")).not.toContain("'unsafe-inline'");
    return csp;
  }

  test("the page allows its inline theme script by hash and nothing else inline", async () => {
    const { app } = fresh();
    const r = await app.request("/");
    expect(r.status).toBe(200);
    const html = readFileSync(join(import.meta.dir, "..", "public", "index.html"), "utf8");
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts.length).toBe(1); // the theme script
    expect(expectHardened(r).get("script-src")).toEqual(["'self'", sha256(scripts[0])]);
  });

  test("the embedded page (the compiled binary) gets the hash of its own inline script", async () => {
    const html = "<!doctype html><script>var a = 1;</script><script src=\"/index.js\"></script>";
    const assets = {
      "/index.html": { type: "text/html; charset=utf-8", body: html },
      "/index.js": { type: "application/javascript; charset=utf-8", body: "" },
    };
    const app = createApp(createDb(":memory:"), { assets });
    const r = await app.request("/");
    expect(await r.text()).toBe(html);
    expect(expectHardened(r).get("script-src")).toEqual(["'self'", sha256("var a = 1;")]);
    expect(expectHardened(r).get("manifest-src")).toEqual(["'self'"]);
    expectHardened(await app.request("/index.js"));
  });

  test("the embedded files are served at their paths with their types, binary ones byte for byte", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    const assets = {
      "/index.html": { type: "text/html; charset=utf-8", body: "<!doctype html>" },
      "/manifest.webmanifest": { type: "application/manifest+json; charset=utf-8", body: '{"name":"Evelane"}' },
      "/icons/icon-192.png": { type: "image/png", body: png },
    };
    const app = createApp(createDb(":memory:"), { assets });
    const icon = await app.request("/icons/icon-192.png");
    expect(icon.status).toBe(200);
    expect(icon.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await icon.arrayBuffer())).toEqual(png);
    const manifest = await app.request("/manifest.webmanifest");
    expect(manifest.headers.get("Content-Type")).toBe("application/manifest+json; charset=utf-8");
    expect(await manifest.json()).toEqual({ name: "Evelane" });
    expect(await (await app.request("/index.html")).text()).toBe("<!doctype html>");
    expect((await app.request("/icons/nothing.png")).status).toBe(404);
  });

  test("scripts/embed.ts embeds every file of public/, the manifest and icons included", () => {
    const generated = readFileSync(join(import.meta.dir, "assets.ts"), "utf8");
    for (const path of ["/index.html", "/index.js", "/style.css", "/favicon.svg", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/maskable-512.png"]) {
      expect(generated).toContain(`${JSON.stringify(path)}: {`);
    }
  });

  test("API responses and refusals carry the headers too", async () => {
    const { app } = fresh();
    expectHardened(await req(app, "GET", "/api/boards"));
    expectHardened(await app.request("/api/boards", { headers: { Host: "evil.example" } }));
    expectHardened(await app.request("/api/nothing-here"));
  });
});

// ---------- Request guard (src/http/guard.ts) ----------

describe("request guard", () => {
  const raw = (app: Fresh["app"], path: string, init: { method?: string; headers?: Record<string, string>; body?: string }) =>
    app.request(path, init);

  test("refuses a Host that isn't this server, on reads and writes", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    for (const host of ["evil.example", "evil.example:4747", "localhost.evil.example"]) {
      expect((await raw(app, "/api/boards", { headers: { Host: host } })).status).toBe(403);
      const r = await raw(app, `/api/boards/${board.id}`, {
        method: "PATCH",
        headers: { Host: host, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Owned" }),
      });
      expect(r.status).toBe(403);
    }
    expect((await raw(app, "/", { headers: { Host: "evil.example" } })).status).toBe(403);
    expect((await (await req(app, "GET", `/api/boards`)).json())[0].name).toBe("Test Board");
  });

  test("accepts the loopback names with or without a port, and the configured host", async () => {
    const { app } = fresh();
    for (const host of ["localhost", "localhost:4747", "127.0.0.1:4747", "[::1]:4747", "LOCALHOST:4747"]) {
      expect((await raw(app, "/api/boards", { headers: { Host: host } })).status).toBe(200);
    }
    const lan = createApp(createDb(":memory:"), { seed: false, host: "192.168.1.5" });
    expect((await raw(lan, "/api/boards", { headers: { Host: "192.168.1.5:4747" } })).status).toBe(200);
    expect((await raw(lan, "/api/boards", { headers: { Host: "evil.example" } })).status).toBe(403);
    const v6 = createApp(createDb(":memory:"), { seed: false, host: "::1" });
    expect((await raw(v6, "/api/boards", { headers: { Host: "[::1]:4747" } })).status).toBe(200);
    // Listening on every address: any name reaches the server, so any is accepted.
    const any = createApp(createDb(":memory:"), { seed: false, host: "0.0.0.0" });
    expect((await raw(any, "/api/boards", { headers: { Host: "my-desktop:4747" } })).status).toBe(200);
  });

  test("tells a loopback HOST from one the network can reach (the start warning)", () => {
    for (const h of ["127.0.0.1", "127.1.2.3", "localhost", "LOCALHOST", "::1", "[::1]"]) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["0.0.0.0", "::", "[::]", "192.168.1.5", "my-desktop", "127.0.0.1.evil.example"]) expect(isLoopbackHost(h)).toBe(false);
  });

  test("refuses writes from another site's page, and nothing changes", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    for (const origin of ["http://evil.example", "http://localhost:9999", "null"]) {
      const r = await raw(app, `/api/boards/${board.id}`, {
        method: "PATCH",
        headers: { Host: "localhost:4747", Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Owned" }),
      });
      expect(r.status).toBe(403);
      const del = await raw(app, `/api/boards/${board.id}`, {
        method: "DELETE",
        headers: { Host: "localhost:4747", Origin: origin },
      });
      expect(del.status).toBe(403);
    }
    expect((await (await req(app, "GET", `/api/boards/${board.id}`)).json()).board.name).toBe("Test Board");
  });

  test("accepts writes from its own page and from clients that send no Origin", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    for (const [host, origin] of [
      ["localhost:4747", "http://localhost:4747"],
      ["127.0.0.1:4747", "http://127.0.0.1:4747"],
    ]) {
      const r = await raw(app, `/api/boards/${board.id}`, {
        method: "PATCH",
        headers: { Host: host, Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ name: `From ${host}` }),
      });
      expect(r.status).toBe(200);
    }
    expect((await req(app, "PATCH", `/api/boards/${board.id}`, { name: "Agent" })).status).toBe(200);
    // Reads with a foreign Origin pass: the browser keeps the answer from the page (no CORS headers).
    expect((await raw(app, "/api/boards", { headers: { Origin: "http://evil.example" } })).status).toBe(200);
  });

  test("a write with a body must be JSON: a text/plain body is refused with 415", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    // The review's probe: a form-like POST that skips the preflight archived a column.
    const card = await createCard(app, board.id, { title: "Keep me", column_id: "todo" });
    for (const type of ["text/plain", "application/x-www-form-urlencoded", undefined]) {
      const r = await raw(app, `/api/boards/${board.id}/archive`, {
        method: "POST",
        headers: type ? { "Content-Type": type } : {},
        body: JSON.stringify({ column_id: "todo" }),
      });
      expect(r.status).toBe(415);
    }
    expect((await (await req(app, "GET", `/api/cards/${card.id}`)).json()).archived_at).toBeNull();
    const ok = await raw(app, `/api/boards/${board.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ name: "Charset" }),
    });
    expect(ok.status).toBe(200);
    // Writes without a body need no Content-Type.
    expect((await raw(app, `/api/boards/${board.id}/undo`, { method: "POST" })).status).toBe(200);
  });
});

// ---------- Request bodies (src/http/body.ts) ----------

describe("request bodies", () => {
  const json = (app: Fresh["app"], method: string, path: string, body: string) =>
    app.request(path, { method, headers: { "Content-Type": "application/json" }, body });

  test("malformed JSON and bodies that aren't objects are 400, not 500", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    for (const body of ["{", "not json", "[1]", "42", "null", '"text"']) {
      const r = await json(app, "POST", `/api/boards/${board.id}/cards`, body);
      expect(r.status).toBe(400);
      expect(await r.text()).toMatch(/^The body must be/);
    }
    expect((await json(app, "PATCH", `/api/boards/${board.id}`, "{")).status).toBe(400);
  });

  test("a field of the wrong type is 400 naming the field", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const tag = await createTag(app, board.id, { name: "t" });
    const card = await createCard(app, board.id, { title: "C", tag_ids: [tag.id] });
    const cases: [string, string, unknown, string][] = [
      ["POST", "/api/boards", { name: 123 }, "name must be a string"],
      ["PATCH", `/api/boards/${board.id}`, { name: ["x"] }, "name must be a string"],
      ["POST", `/api/boards/${board.id}/cards`, { title: "T", notes: 42 }, "notes must be a string"],
      ["POST", `/api/boards/${board.id}/cards`, { title: "T", tag_ids: "1" }, "tag_ids must be an array of ids"],
      ["POST", `/api/boards/${board.id}/cards`, { title: "T", column_id: 3 }, "column_id must be a string"],
      ["PATCH", `/api/cards/${card.id}`, { tag_ids: "x" }, "tag_ids must be an array of ids"],
      ["PATCH", `/api/cards/${card.id}`, { tag_ids: [0] }, "tag_ids must be an array of ids"],
      ["PATCH", `/api/cards/${card.id}`, { tag_ids: null }, "tag_ids must be an array of ids"],
      ["PATCH", `/api/cards/${card.id}`, { position: "1" }, "position must be an integer"],
      ["PATCH", `/api/cards/${card.id}`, { position: 1.5 }, "position must be an integer"],
      ["PATCH", `/api/cards/${card.id}`, { title: 7 }, "title must be a string"],
      ["PATCH", `/api/cards/${card.id}`, { archived: "yes" }, "archived must be true or false"],
      ["POST", `/api/cards/${card.id}/split`, { tasks: "T" }, "tasks must be an array of strings"],
      ["POST", `/api/cards/${card.id}/split`, { tasks: ["T"], delete_epic: "yes" }, "delete_epic must be true or false"],
      ["POST", `/api/boards/${board.id}/columns`, { title: "X", position: "0" }, "position must be an integer"],
      ["PATCH", `/api/boards/${board.id}/columns/todo`, { color: 5 }, "color must be a string"],
      ["POST", `/api/boards/${board.id}/tags`, { name: "n", color: 1 }, "color must be a string"],
      ["PATCH", `/api/tags/${tag.id}`, { name: false }, "name must be a string"],
      ["PUT", `/api/boards/${board.id}/filters`, { with: "x" }, "with must be an array of ids"],
      ["POST", `/api/boards/${board.id}/archive`, { tag_id: "1" }, "tag_id must be an integer"],
      ["POST", `/api/cards/${card.id}/events`, { text: 5 }, "text must be a string"],
    ];
    for (const [method, path, body, message] of cases) {
      const r = await req(app, method, path, body);
      expect([method, path, r.status, await r.text()]).toEqual([method, path, 400, message]);
    }
    // Nothing changed: the card still has its tag, its title and its place.
    const after = (await (await req(app, "GET", `/api/cards/${card.id}`)).json()) as Card;
    expect(after).toMatchObject({ title: "C", notes: "", tag_ids: [tag.id], column_id: "backlog" });
  });

  test("a card moved to an unknown column is 400, and nothing in the request is applied", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const card = await createCard(app, board.id, { title: "C", column_id: "todo" });
    const r = await req(app, "PATCH", `/api/cards/${card.id}`, { column_id: "nope", title: "Renamed" });
    expect(r.status).toBe(400);
    expect(await r.text()).toBe("Column not found");
    expect(await (await req(app, "GET", `/api/cards/${card.id}`)).json()).toMatchObject({
      title: "C",
      column_id: "todo",
    });
  });

  test("notes are stored as sent, never converted", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const card = await createCard(app, board.id, { title: "C" });
    expect((await req(app, "PATCH", `/api/cards/${card.id}`, { notes: 42 })).status).toBe(400);
    expect((await (await req(app, "GET", `/api/cards/${card.id}`)).json()).notes).toBe("");
  });
});

// ---------- Journal format and card positions ----------

describe("journal records only what changed", () => {
  const WEB = { "Content-Type": "application/json", "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" };
  const web = (app: Fresh["app"], method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: WEB, body: body === undefined ? undefined : JSON.stringify(body) });
  const csOf = (r: Response) => Number(r.headers.get("X-Evelane-Changeset"));
  const rows = (db: Database, cs: number, tbl: string) =>
    (db.query("SELECT before, after FROM changes WHERE changeset_id = ? AND tbl = ?").all(cs, tbl) as {
      before: string | null;
      after: string | null;
    }[]).map((r) => ({ before: r.before && JSON.parse(r.before), after: r.after && JSON.parse(r.after) }));
  const board = async (app: Fresh["app"], id: number) =>
    (await (await req(app, "GET", `/api/boards/${id}`)).json()) as BoardData;

  test("an update stores its key, a little context and the columns it changed", async () => {
    const { db, app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "Fix login", notes: "x".repeat(5000) });
    const r = await web(app, "PATCH", `/api/cards/${c.id}`, { title: "Fix sign-in" });
    const [row] = rows(db, csOf(r), "cards");
    expect(Object.keys(row.before).filter((k) => k !== "updated_at").sort()).toEqual(["board_id", "column_id", "id", "number", "title"]);
    expect(row.before.title).toBe("Fix login");
    expect(row.after.title).toBe("Fix sign-in");
    expect(JSON.stringify(row)).not.toContain("xxxx");
  });

  test("a move rewrites only the moved card, however long the column", async () => {
    const { db, app } = fresh();
    const b = await createBoard(app);
    const ids: number[] = [];
    for (let i = 0; i < 30; i++) ids.push((await createCard(app, b.id, { title: `Card ${i}` })).id);
    const r = await web(app, "PATCH", `/api/cards/${ids[29]}`, { position: 0 });
    expect(rows(db, csOf(r), "cards")).toHaveLength(1);
    const titles = (await board(app, b.id)).cards.map((x) => x.title);
    expect(titles[0]).toBe("Card 29");
    expect(titles.slice(1)).toEqual(ids.slice(0, 29).map((_, i) => `Card ${i}`));
  });

  test("moving to another column leaves the cards of both columns alone", async () => {
    const { db, app } = fresh();
    const b = await createBoard(app);
    const a = await createCard(app, b.id, { title: "A" });
    for (const t of ["B", "C"]) await createCard(app, b.id, { title: t });
    const d = await createCard(app, b.id, { title: "D", column_id: "done" });
    const r = await web(app, "PATCH", `/api/cards/${a.id}`, { column_id: "done", position: 0 });
    expect(rows(db, csOf(r), "cards")).toHaveLength(1);
    const data = await board(app, b.id);
    expect(data.cards.filter((x) => x.column_id === "done").map((x) => x.title)).toEqual(["A", "D"]);
    expect(data.cards.filter((x) => x.column_id === "backlog").map((x) => x.title)).toEqual(["B", "C"]);
    expect(d.id).toBeGreaterThan(0);
  });

  test("the order holds when the gap between neighbours runs out", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const first = await createCard(app, b.id, { title: "first" });
    await createCard(app, b.id, { title: "last" });
    const expected = ["first", "last"];
    // Each card goes right after "first": the gap halves until it is renumbered.
    for (let i = 0; i < 70; i++) {
      const c = await createCard(app, b.id, { title: `n${i}`, column_id: "todo" });
      expect((await req(app, "PATCH", `/api/cards/${c.id}`, { column_id: "backlog", position: 1 })).status).toBe(200);
      expected.splice(1, 0, `n${i}`);
    }
    const backlog = (await board(app, b.id)).cards.filter((x) => x.column_id === "backlog");
    expect(backlog.map((x) => x.title)).toEqual(expected);
    expect(new Set(backlog.map((x) => x.position)).size).toBe(backlog.length);
    expect(first.id).toBeGreaterThan(0);
  });

  test("History's Revert of an older move still works after later moves rewrite the neighbours", async () => {
    // Positions are soft columns: later moves of the neighbours don't make
    // Revert refuse; only a change to the card's own column or title does.
    const { app } = fresh();
    const b = await createBoard(app);
    const made: Card[] = [];
    for (const t of ["A", "B", "C", "D"]) made.push(await createCard(app, b.id, { title: t }));
    const [A, B, , D] = made;
    const first = await web(app, "PATCH", `/api/cards/${A.id}`, { position: 2 });
    await web(app, "PATCH", `/api/cards/${D.id}`, { position: 0 });
    await web(app, "PATCH", `/api/cards/${B.id}`, { position: 3 });
    const rev = await web(app, "POST", `/api/changesets/${csOf(first)}/revert`);
    expect(rev.status).toBe(200);
    // A goes back to the top, where the move found it; the later moves stay.
    expect((await board(app, b.id)).cards.map((x) => x.title)).toEqual(["A", "D", "C", "B"]);
  });

  test("a change recorded in the old format (whole rows) still reverts, and still detects conflicts", async () => {
    const { db, app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "Old title", notes: "keep me" });
    const r = await web(app, "PATCH", `/api/cards/${c.id}`, { title: "New title" });
    const cs = csOf(r);
    // Rewrite the change as the previous format stored it: every column, before and after.
    const cols = "id, board_id, number, column_id, position, title, notes, archived_at, created_at, updated_at";
    const full = db
      .query(`SELECT json_object(${cols.split(", ").map((k) => `'${k}', ${k}`).join(", ")}) AS j FROM cards WHERE id = ?`)
      .get(c.id) as { j: string };
    const after = JSON.parse(full.j);
    const before = { ...after, title: "Old title" };
    db.query("UPDATE changes SET before = ?, after = ? WHERE changeset_id = ? AND tbl = 'cards'").run(
      JSON.stringify(before),
      JSON.stringify(after),
      cs,
    );
    const rev = await web(app, "POST", `/api/changesets/${cs}/revert`);
    expect(rev.status).toBe(200);
    const now = await card(app, c.id);
    expect([now.title, now.notes]).toEqual(["Old title", "keep me"]);

    // A second one, edited again since: refused.
    const r2 = await web(app, "PATCH", `/api/cards/${c.id}`, { title: "Second" });
    const cs2 = csOf(r2);
    db.query("UPDATE changes SET before = ?, after = ? WHERE changeset_id = ? AND tbl = 'cards'").run(
      JSON.stringify({ ...after, title: "Old title" }),
      JSON.stringify({ ...after, title: "Second" }),
      cs2,
    );
    await web(app, "PATCH", `/api/cards/${c.id}`, { title: "Third" });
    expect((await web(app, "POST", `/api/changesets/${cs2}/revert`)).status).toBe(409);
  });

  test("two updates in one changeset merge into one change", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "T", notes: "n" });
    // One request that renames, then edits notes, then moves: a single revert undoes all.
    const r = await web(app, "PATCH", `/api/cards/${c.id}`, { title: "T2", notes: "n2", column_id: "done" });
    expect((await web(app, "POST", `/api/changesets/${csOf(r)}/revert`)).status).toBe(200);
    const now = await card(app, c.id);
    expect([now.title, now.notes, now.column_id]).toEqual(["T", "n", "backlog"]);
  });

  async function card(app: Fresh["app"], id: number) {
    return (await (await req(app, "GET", `/api/cards/${id}`)).json()) as Card;
  }
});

// ---------- Layout: column widths, minified columns and cards ----------

describe("board palette", () => {
  const boardOf = async (app: Fresh["app"], b: Board) =>
    ((await (await req(app, "GET", `/api/boards/${b.id}?cards=0`)).json()) as { board: { id: number; name: string; palette: Record<string, string>; theme_id: number | null } }).board;

  test("a board starts with the defaults; a palette replaces its slots, kept in lowercase, defaults dropped", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    expect((await boardOf(app, b)).palette).toEqual({});
    const r = await req(app, "PATCH", `/api/boards/${b.id}`, { palette: { red: "#AA0011", blue: PALETTE.blue, neutral: "#101010" } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id: b.id, name: b.name, palette: { neutral: "#101010", red: "#aa0011" }, theme_id: null });
    expect(await boardOf(app, b)).toMatchObject({ name: b.name, palette: { neutral: "#101010", red: "#aa0011" } });
    // The name alone leaves the palette; {} puts the defaults back.
    expect((await req(app, "PATCH", `/api/boards/${b.id}`, { name: "Renamed" })).status).toBe(200);
    expect((await boardOf(app, b)).palette).toEqual({ neutral: "#101010", red: "#aa0011" });
    expect(await (await req(app, "PATCH", `/api/boards/${b.id}`, { palette: {} })).json()).toMatchObject({ name: "Renamed", palette: {} });
  });

  test("an invalid palette is refused, naming the slot, and changes nothing", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    await req(app, "PATCH", `/api/boards/${b.id}`, { palette: { red: "#aa0011" } });
    const cases: [unknown, string][] = [
      [{ crimson: "#aa0011" }, "palette.crimson is not a palette slot"],
      [{ red: "red" }, "palette.red must be a hex value"],
      [{ red: "#abc" }, "palette.red must be a hex value"],
      [{ red: null }, "palette.red must be a hex value"],
      [["#aa0011"], "palette must be an object"],
      [null, "palette must be an object"],
    ];
    for (const [palette, message] of cases) {
      const r = await req(app, "PATCH", `/api/boards/${b.id}`, { name: "Changed", palette });
      expect(r.status).toBe(400);
      expect(await r.text()).toContain(message);
    }
    expect(await boardOf(app, b)).toEqual({ id: b.id, name: b.name, palette: { red: "#aa0011" }, theme_id: null });
    expect((await req(app, "PATCH", `/api/boards/${b.id}`, {})).status).toBe(400);
  });

  test("new tags and columns without a color pick from the board's palette", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const mine = Object.fromEntries(TAG_SLOTS.map((s, i) => [s, `#0000${(16 + i).toString(16)}`]));
    await req(app, "PATCH", `/api/boards/${b.id}`, { palette: mine });
    const offered = new Set(Object.values(mine));
    for (const name of ["one", "two", "three", "four"]) {
      const tag = (await (await req(app, "POST", `/api/boards/${b.id}/tags`, { name })).json()) as { color: string };
      expect(offered.has(tag.color)).toBe(true);
      const col = (await (await req(app, "POST", `/api/boards/${b.id}/columns`, { title: name })).json()) as { color: string };
      expect(offered.has(col.color)).toBe(true);
    }
    // A color sent is kept as it is, in the palette or not.
    const own = (await (await req(app, "POST", `/api/boards/${b.id}/tags`, { name: "own", color: "#abcdef" })).json()) as { color: string };
    expect(own.color).toBe("#abcdef");
  });

  test("a palette change is one undoable change in History", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    expect((await webReq(app, "PATCH", `/api/boards/${b.id}`, { palette: { green: "#00aaaa" } })).status).toBe(200);
    expect((await webReq(app, "PATCH", `/api/boards/${b.id}`, { palette: {} })).status).toBe(200);
    const list = (await (await req(app, "GET", `/api/boards/${b.id}/changesets`)).json()) as { changesets: { summary: string }[] };
    expect(list.changesets.slice(0, 2).map((c) => c.summary)).toEqual(["Reset the board's palette", "Changed the board's palette"]);
    expect((await webReq(app, "POST", `/api/boards/${b.id}/undo`)).status).toBe(200);
    expect((await boardOf(app, b)).palette).toEqual({ green: "#00aaaa" });
    expect((await webReq(app, "POST", `/api/boards/${b.id}/undo`)).status).toBe(200);
    expect((await boardOf(app, b)).palette).toEqual({});
  });
});

describe("layout", () => {
  const colPath = (b: Board, col: string) => `/api/boards/${b.id}/columns/${col}`;
  const changesetCount = (db: Database) => (db.query("SELECT COUNT(*) AS n FROM changesets").get() as { n: number }).n;

  test("a column's width is a weight, validated, rounded and undoable", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const r = await webReq(app, "PATCH", colPath(b, "todo"), { width: 2.45678 });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id: "todo", width: 2.457, minified: false });
    for (const width of [0, 0.01, 51, "2"]) {
      expect((await req(app, "PATCH", colPath(b, "todo"), { width })).status).toBe(400);
    }
    const data = (await (await req(app, "GET", `/api/boards/${b.id}?cards=0`)).json()) as { columns: { id: string; width: number }[] };
    expect(data.columns.find((c) => c.id === "todo")!.width).toBe(2.457);
    const list = (await (await req(app, "GET", `/api/boards/${b.id}/changesets`)).json()) as { changesets: { summary: string }[] };
    expect(list.changesets[0].summary).toBe('Resized column "To Do"');
    expect((await webReq(app, "POST", `/api/boards/${b.id}/undo`)).status).toBe(200);
    const after = (await (await req(app, "GET", `/api/boards/${b.id}?cards=0`)).json()) as { columns: { id: string; width: number }[] };
    expect(after.columns.find((c) => c.id === "todo")!.width).toBe(1);
  });

  test("several widths are saved at once, as one undoable change", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const r = await webReq(app, "PATCH", `/api/boards/${b.id}/columns`, { widths: { todo: 1.5, doing: 0.5 } });
    expect(r.status).toBe(200);
    const cols = (await r.json()) as { id: string; width: number }[];
    expect(cols.map((c) => [c.id, c.width])).toEqual([["backlog", 1], ["todo", 1.5], ["doing", 0.5], ["done", 1]]);
    const list = (await (await req(app, "GET", `/api/boards/${b.id}/changesets`)).json()) as { changesets: { summary: string }[] };
    expect(list.changesets.filter((c) => c.summary.startsWith("Resized")).length).toBe(1);
    expect(list.changesets[0].summary).toBe('Resized columns "To Do" and "In Progress"');
    expect((await webReq(app, "POST", `/api/boards/${b.id}/undo`)).status).toBe(200);
    const after = (await (await req(app, "GET", `/api/boards/${b.id}?cards=0`)).json()) as { columns: { width: number }[] };
    expect(after.columns.map((c) => c.width)).toEqual([1, 1, 1, 1]);
  });

  test("several widths: an unknown column or a bad width changes nothing", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    for (const body of [{}, { widths: [1] }, { widths: { todo: 2, nope: 1 } }, { widths: { todo: 2, doing: 51 } }, { widths: { todo: "2" } }]) {
      expect((await req(app, "PATCH", `/api/boards/${b.id}/columns`, body)).status).toBe(400);
    }
    expect((await req(app, "PATCH", "/api/boards/999/columns", { widths: {} })).status).toBe(404);
    const data = (await (await req(app, "GET", `/api/boards/${b.id}?cards=0`)).json()) as { columns: { width: number }[] };
    expect(data.columns.map((c) => c.width)).toEqual([1, 1, 1, 1]);
  });

  test("a new column starts at the default width, not minified", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const r = await req(app, "POST", `/api/boards/${b.id}/columns`, { title: "Review" });
    expect(await r.json()).toMatchObject({ title: "Review", width: 1, minified: false });
  });

  test("minifying a column or a card is a view setting: no changeset, no log entry", async () => {
    const { app, db } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "Card", column_id: "todo" });
    const before = changesetCount(db);
    const logBefore = (await events(app, c.id)).length;
    const col = await req(app, "PATCH", colPath(b, "todo"), { minified: true });
    expect(await col.json()).toMatchObject({ minified: true });
    const r = await req(app, "PATCH", `/api/cards/${c.id}`, { display: "full" });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ display: "full" });
    expect(changesetCount(db)).toBe(before);
    expect((await events(app, c.id)).length).toBe(logBefore);
    const got = (await (await req(app, "GET", `/api/cards/${c.id}`)).json()) as { display: string };
    expect(got.display).toBe("full");
    expect((await req(app, "PATCH", `/api/cards/${c.id}`, { display: "tiny" })).status).toBe(400);
    expect((await req(app, "PATCH", colPath(b, "todo"), { minified: "yes" })).status).toBe(400);
  });

  test("a card's display resets to follow the column when it moves to another column", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "Card", column_id: "todo" });
    await req(app, "PATCH", `/api/cards/${c.id}`, { display: "minified" });
    // A reorder within the column keeps it.
    const same = await req(app, "PATCH", `/api/cards/${c.id}`, { position: 0 });
    expect(((await same.json()) as { display: string }).display).toBe("minified");
    const moved = await req(app, "PATCH", `/api/cards/${c.id}`, { column_id: "done" });
    expect(((await moved.json()) as { display: string }).display).toBe("auto");
    // Unless the move sets one.
    const both = await req(app, "PATCH", `/api/cards/${c.id}`, { column_id: "todo", display: "full" });
    expect(((await both.json()) as { display: string }).display).toBe("full");
  });

  test("deleting a column moves its archived cards to the first column, following its display", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const c = await createCard(app, b.id, { title: "Card", column_id: "done" });
    await req(app, "PATCH", `/api/cards/${c.id}`, { display: "minified" });
    await req(app, "PATCH", `/api/cards/${c.id}`, { archived: true });
    expect((await req(app, "DELETE", colPath(b, "done"))).status).toBe(200);
    const got = (await (await req(app, "GET", `/api/cards/${c.id}`)).json()) as { column_id: string; display: string };
    expect(got).toMatchObject({ column_id: "backlog", display: "auto" });
  });
});

// ---------- Themes ----------

describe("themes", () => {
  interface ThemeOut {
    id: number;
    name: string;
    colors: Record<string, string>;
    base: Record<string, string>;
    palette: Record<string, string>;
  }
  const boardOf = async (app: Fresh["app"], id: number) =>
    (await (await req(app, "GET", `/api/boards/${id}?cards=0`)).json()) as { board: { theme_id: number | null }; themes: ThemeOut[] };
  const create = async (app: Fresh["app"], boardId: number, body: unknown) => {
    const r = await req(app, "POST", `/api/boards/${boardId}/themes`, body);
    expect(r.status).toBe(201);
    return (await r.json()) as ThemeOut;
  };

  test("a board starts with none, on Default; a theme starts from the built-in colors", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    expect(await boardOf(app, b.id)).toMatchObject({ board: { theme_id: null }, themes: [] });
    const dark = await create(app, b.id, { name: " Night " });
    expect(dark).toEqual({ id: dark.id, name: "Night", colors: BUILT_IN_COLORS.dark, base: {}, palette: {} });
    const light = await create(app, b.id, { name: "Day", from: "light", colors: { accent: "#AA0011" }, palette: { red: "#110000" } });
    expect(light).toMatchObject({ colors: { ...BUILT_IN_COLORS.light, accent: "#aa0011" }, palette: { red: "#110000" } });
    expect((await boardOf(app, b.id)).themes.map((t) => t.name)).toEqual(["Night", "Day"]);
  });

  test("copies a theme of any board: its colors, and its palette as the copy's standard", async () => {
    const { app } = fresh();
    const a = await createBoard(app, "A");
    const b = await createBoard(app, "B");
    const source = await create(app, a.id, { name: "Mine", colors: { fg: "#eeeeee" }, base: { red: "#110000" }, palette: { blue: "#0000aa" } });
    expect(source).toMatchObject({ base: { red: "#110000" }, palette: { blue: "#0000aa" } });
    const copy = await create(app, b.id, { name: "Mine", from: source.id, colors: { line: "#333333" } });
    expect(copy).toEqual({
      id: copy.id,
      name: "Mine",
      colors: { ...source.colors, line: "#333333" },
      base: { red: "#110000", blue: "#0000aa" },
      palette: {},
    });
  });

  test("a changed slot goes back to the standard, or becomes it", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t = await create(app, b.id, { name: "T", base: { red: "#110000" } });
    const patch = async (body: unknown) => (await (await req(app, "PATCH", `/api/themes/${t.id}`, body)).json()) as ThemeOut;
    // A change equal to the standard is no change.
    expect(await patch({ palette: { red: "#110000", blue: "#0000aa" } })).toMatchObject({ base: { red: "#110000" }, palette: { blue: "#0000aa" } });
    // Made standard: sent in base, it is no longer a change.
    expect(await patch({ base: { red: "#110000", blue: "#0000aa" } })).toMatchObject({ base: { red: "#110000", blue: "#0000aa" }, palette: {} });
    expect(await patch({ palette: { blue: "#0000bb" } })).toMatchObject({ palette: { blue: "#0000bb" } });
    expect(await patch({ palette: {} })).toMatchObject({ base: { red: "#110000", blue: "#0000aa" }, palette: {} });
    const bad = await req(app, "PATCH", `/api/themes/${t.id}`, { base: { glow: "#ffffff" } });
    expect([bad.status, await bad.text()]).toEqual([400, expect.stringContaining("base.glow is not a palette slot")]);
  });

  test("an invalid theme is refused, naming the field, and nothing is created", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    await create(app, b.id, { name: "Taken" });
    const cases: [unknown, number, string][] = [
      [{}, 400, "Theme name is required"],
      [{ name: "  " }, 400, "Theme name is required"],
      [{ name: "x".repeat(101) }, 400, "name must be at most 100 characters"],
      [{ name: "taken" }, 409, "Theme already exists"],
      [{ name: "A", from: "sepia" }, 400, "from must be"],
      [{ name: "A", from: 999 }, 400, "from is not a theme"],
      [{ name: "A", colors: { glow: "#ffffff" } }, 400, "colors.glow is not a theme color"],
      [{ name: "A", colors: { fg: "white" } }, 400, "colors.fg must be a hex value"],
      [{ name: "A", colors: [] }, 400, "colors must be an object"],
      [{ name: "A", palette: { red: "#abc" } }, 400, "palette.red must be a hex value"],
    ];
    for (const [body, status, message] of cases) {
      const r = await req(app, "POST", `/api/boards/${b.id}/themes`, body);
      expect([status, await r.text()]).toEqual([status, expect.stringContaining(message)]);
    }
    expect((await boardOf(app, b.id)).themes).toHaveLength(1);
    expect((await req(app, "POST", "/api/boards/999/themes", { name: "A" })).status).toBe(404);
  });

  test("PATCH changes the colors sent, replaces the palette, renames", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const t = await create(app, b.id, { name: "T", palette: { red: "#110000" } });
    await create(app, b.id, { name: "Other" });
    const r = await req(app, "PATCH", `/api/themes/${t.id}`, { colors: { "bg-app": "#000000" }, palette: { blue: "#0000AA" } });
    expect(await r.json()).toEqual({ id: t.id, name: "T", colors: { ...BUILT_IN_COLORS.dark, "bg-app": "#000000" }, base: {}, palette: { blue: "#0000aa" } });
    expect(await (await req(app, "PATCH", `/api/themes/${t.id}`, { name: "Renamed" })).json()).toMatchObject({ name: "Renamed", palette: { blue: "#0000aa" } });
    expect((await req(app, "PATCH", `/api/themes/${t.id}`, { name: "other" })).status).toBe(409);
    expect((await req(app, "PATCH", `/api/themes/${t.id}`, { name: "RENAMED" })).status).toBe(200);
    expect((await req(app, "PATCH", `/api/themes/${t.id}`, { colors: { fg: "#12" } })).status).toBe(400);
    expect((await req(app, "PATCH", "/api/themes/999", { name: "x" })).status).toBe(404);
  });

  test("a board picks one of its own themes, or null for Default; deleting the active one goes back to Default", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const other = await createBoard(app, "Other");
    const t = await create(app, b.id, { name: "T" });
    const foreign = await create(app, other.id, { name: "F" });
    const r = await req(app, "PATCH", `/api/boards/${b.id}`, { theme_id: t.id });
    expect(await r.json()).toMatchObject({ theme_id: t.id });
    expect((await boardOf(app, b.id)).board.theme_id).toBe(t.id);
    for (const [themeId, message] of [
      [foreign.id, "theme_id is not a theme of this board"],
      ["1", "theme_id must be an integer or null"],
    ] as const) {
      const bad = await req(app, "PATCH", `/api/boards/${b.id}`, { theme_id: themeId });
      expect([bad.status, await bad.text()]).toEqual([400, message]);
    }
    expect((await req(app, "DELETE", `/api/themes/${t.id}`)).status).toBe(200);
    expect(await boardOf(app, b.id)).toMatchObject({ board: { theme_id: null }, themes: [] });
    expect((await req(app, "DELETE", `/api/themes/${t.id}`)).status).toBe(404);
    const again = await create(app, b.id, { name: "T" });
    await req(app, "PATCH", `/api/boards/${b.id}`, { theme_id: again.id });
    expect(await (await req(app, "PATCH", `/api/boards/${b.id}`, { theme_id: null })).json()).toMatchObject({ theme_id: null });
    // Deleting the board takes its themes along.
    expect((await req(app, "DELETE", `/api/boards/${b.id}`)).status).toBe(200);
    expect((await req(app, "PATCH", `/api/themes/${again.id}`, { name: "x" })).status).toBe(404);
  });

  test("theme changes are journaled: named in History, and undone", async () => {
    const { app } = fresh();
    const b = await createBoard(app);
    const web = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { "Content-Type": "application/json", "X-Evelane-Client": "web", "Sec-Fetch-Site": "same-origin" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const summaries = async () =>
      ((await (await req(app, "GET", `/api/boards/${b.id}/changesets`)).json()) as { changesets: { summary: string }[] }).changesets.map((c) => c.summary);
    const t = (await (await web("POST", `/api/boards/${b.id}/themes`, { name: "Night" })).json()) as ThemeOut;
    await web("PATCH", `/api/themes/${t.id}`, { colors: { fg: "#ffffff" } });
    await web("PATCH", `/api/themes/${t.id}`, { palette: { red: "#aa0000" } });
    await web("PATCH", `/api/themes/${t.id}`, { base: { red: "#aa0000" } });
    await web("PATCH", `/api/themes/${t.id}`, { name: "Dusk" });
    await web("PATCH", `/api/boards/${b.id}`, { theme_id: t.id });
    await web("PATCH", `/api/boards/${b.id}`, { theme_id: null });
    await web("PATCH", `/api/boards/${b.id}`, { theme_id: t.id });
    await web("DELETE", `/api/themes/${t.id}`);
    expect((await summaries()).slice(0, 9)).toEqual([
      'Deleted theme "Dusk"',
      'Set the board\'s theme to "Dusk"',
      "Set the board's theme to Default",
      'Set the board\'s theme to "Dusk"',
      'Renamed theme "Night" to "Dusk"',
      'Changed the palette of theme "Night"',
      'Changed the palette of theme "Night"',
      'Changed the colors of theme "Night"',
      'Added theme "Night"',
    ]);
    // Undoing the delete brings the theme back, active again.
    expect((await web("POST", `/api/boards/${b.id}/undo`)).status).toBe(200);
    expect(await boardOf(app, b.id)).toMatchObject({ board: { theme_id: t.id }, themes: [{ id: t.id, name: "Dusk", base: { red: "#aa0000" }, palette: {} }] });
  });
});
