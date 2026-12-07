import { Database } from "bun:sqlite";

// Takes the board's next card number. Call inside the transaction that inserts the card.
export function takeCardNumber(db: Database, boardId: number): number {
  const { n } = db
    .query("UPDATE boards SET next_card_number = next_card_number + 1 WHERE id = ? RETURNING next_card_number - 1 AS n")
    .get(boardId) as { n: number };
  return n;
}

// Opens the database and brings its schema up to date (src/db/migrations.ts).
