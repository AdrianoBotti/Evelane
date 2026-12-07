import { Database } from "bun:sqlite";
import { takeCardNumber } from "./queries";
import { DEFAULT_COLUMNS } from "./schema";

export function seed(db: Database) {
  const { n } = db.query("SELECT COUNT(*) AS n FROM boards").get() as { n: number };
  if (n > 0) return;

  const examples: { column: string; title: string; notes: string }[] = [
    { column: "done", title: "Welcome to Kanban", notes: "Click a card to edit its title and notes." },
    { column: "doing", title: "Drag cards between columns", notes: "Click and drag a card to move it." },
    { column: "todo", title: "Filter with tags", notes: "Click a tag to show or hide matching cards." },
    { column: "backlog", title: "Add your first card", notes: "Use the + button at the top of a column." },
  ];

  const info = db.query("INSERT INTO boards (name) VALUES (?)").run("Example Board");
  const boardId = Number(info.lastInsertRowid);
  const insertColumn = db.query(
    "INSERT INTO columns (id, board_id, title, position, color) VALUES (?, ?, ?, ?, ?)",
  );
  DEFAULT_COLUMNS.forEach((col, i) => insertColumn.run(col.id, boardId, col.title, i, col.color));
  const insert = db.query(
    "INSERT INTO cards (board_id, number, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    examples.forEach((e) => insert.run(boardId, takeCardNumber(db, boardId), e.column, 0, e.title, e.notes));
  })();
}
