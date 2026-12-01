import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { unlinkSync } from "node:fs";
import { Database } from "bun:sqlite";
import { createApp, createDb } from "./server";

// ---------- Helpers ----------

interface Board {
  id: number;
  name: string;
}
interface Card {
  id: number;
  board_id: number;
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

  test("falls back to backlog for an invalid column", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const card = await createCard(app, board.id, { title: "Wherever", column_id: "nope" });
    expect(card.column_id).toBe("backlog");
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

  test("rejects more than 4 tags on a card", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await createTag(app, board.id, { name: `T${i}` })).id);
    const r = await req(app, "POST", `/api/boards/${board.id}/cards`, {
      title: "Too many",
      tag_ids: ids,
    });
    expect(r.status).toBe(400);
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
  test("creates tasks tagged with the epic's title and deletes the epic", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const epic = await createCard(app, board.id, { title: "Phase 2 — Voice in" });

    const r = await req(app, "POST", `/api/cards/${epic.id}/split`, {
      tasks: ["Mic capture", "Level meter", "Vosk grammar"],
      column_id: "todo",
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

  test("keeps the epic when delete_epic is false", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const epic = await createCard(app, board.id, { title: "Epic" });
    await req(app, "POST", `/api/cards/${epic.id}/split`, {
      tasks: ["Task"],
      delete_epic: false,
    });
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards).toHaveLength(2);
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

  test("falls back to the epic's column for an invalid target", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const epic = await createCard(app, board.id, { title: "Epic", column_id: "doing" });
    await req(app, "POST", `/api/cards/${epic.id}/split`, {
      tasks: ["Task"],
      column_id: "nope",
    });
    const data = (await (await req(app, "GET", `/api/boards/${board.id}`)).json()) as BoardData;
    expect(data.cards[0].column_id).toBe("doing");
  });

  test("rejects empty tasks and unknown cards", async () => {
    const { app } = fresh();
    const board = await createBoard(app);
    const epic = await createCard(app, board.id, { title: "Epic" });
    expect((await req(app, "POST", `/api/cards/${epic.id}/split`, { tasks: ["  "] })).status).toBe(400);
    expect((await req(app, "POST", `/api/cards/999/split`, { tasks: ["Task"] })).status).toBe(404);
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
