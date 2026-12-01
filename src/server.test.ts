import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { unlinkSync } from "node:fs";
import { createApp, createDb } from "./server";
import type { Database } from "bun:sqlite";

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
}
interface BoardData {
  board: Board;
  columns: { id: string; title: string }[];
  cards: Card[];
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
  body: { title?: string; notes?: string; column_id?: string } = {},
): Promise<Card> {
  const r = await req(app, "POST", `/api/boards/${boardId}/cards`, body);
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

// ---------- Persistence ----------

describe("persistence", () => {
  test("survives closing and reopening the database", async () => {
    const file = join(tmpdir(), `kanban-test-${crypto.randomUUID()}.db`);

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
    const file = join(tmpdir(), `kanban-test-${crypto.randomUUID()}.db`);

    const db1 = createDb(file);
    createApp(db1, { seed: true });
    const count1 = (await (await req(
      createApp(db1, { seed: true }),
      "GET",
      "/api/boards",
    )).json()) as Board[];
    expect(count1).toHaveLength(1);
    expect(count1[0].name).toBe("Doremi");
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
});
