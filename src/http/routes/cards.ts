import { Hono } from "hono";
import { takeCardNumber } from "../../db/queries";
import { CARD_DISPLAYS, CardRow } from "../../db/rows";
import { compileFilter, Creator, FilterError, parseCreatedBy, textMatches } from "../../filter";
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT, MAX_TAGS_PER_CARD, NEXT_OFFSET_HEADER } from "../../limits";
import { foldText } from "../../text";
import { actorOf } from "../actor";
import { jsonBody, optBool, optIdList, optInt, optString, optStringList, queryInt } from "../body";
import { AppEnv, Ctx } from "../context";
import { addEvent, archiveCard, boardColumns, boardPalette, cardCreators, cardTagIds, columnExists, columnTitle, compactCard, endOfColumn, firstColumnId, paletteColor, positionBetween, restoreCard, tagNames, validateTagIds } from "../helpers";

export function cardRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db } = ctx;

  // Card search: compact rows (no notes) so agents can find a card without
  // reading the whole board or the whole archive. `filter` is an expression
  // (src/filter.ts); the other parameters AND with it.
  app.get("/api/boards/:id/cards", (c) => {
    const id = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(id);
    if (!board) return c.text("Board not found", 404);
    const filterText = c.req.query("filter") ?? "";
    const tags = db.query("SELECT id, name FROM tags WHERE board_id = ?").all(id) as {
      id: number;
      name: string;
    }[];
    const columns = boardColumns(db, id);
    let compiled;
    try {
      compiled = compileFilter(filterText, { tags, columns });
    } catch (err) {
      if (err instanceof FilterError) return c.text(err.message, 400);
      throw err;
    }
    // archived: in the filter and the archived parameter would fight: refuse both.
    const archivedParam = c.req.query("archived");
    if (archivedParam !== undefined && compiled.mentionsArchived) {
      return c.text("Give archived either as a parameter or as archived: in filter, not both", 400);
    }
    const archived = archivedParam ?? (compiled.mentionsArchived ? "all" : "0");
    if (!["0", "1", "all"].includes(archived)) return c.text("archived must be 0, 1 or all", 400);
    const q = c.req.query("q")?.trim();
    const number = c.req.query("number");
    if (number !== undefined && !/^#?\d+$/.test(number)) return c.text("number must be a card number", 400);
    const column = c.req.query("column");
    const tagParams = c.req.queries("tag") ?? [];
    for (const tag of tagParams) if (!/^\d+$/.test(tag)) return c.text("tag must be a tag id", 400);
    const limit = queryInt(c.req.query("limit"), "limit", 1, MAX_SEARCH_LIMIT, DEFAULT_SEARCH_LIMIT);
    const offset = queryInt(c.req.query("offset"), "offset", 0, Number.MAX_SAFE_INTEGER, 0);
    const createdByParam = c.req.query("created_by");
    let createdBy: ReturnType<typeof parseCreatedBy> | null = null;
    try {
      if (createdByParam !== undefined) createdBy = parseCreatedBy(createdByParam.trim());
    } catch (err) {
      if (err instanceof FilterError) return c.text(err.message, 400);
      throw err;
    }

    // The plain parameters narrow in SQL; the filter and q run on what is left.
    const where = ["c.board_id = ?"];
    const args: (string | number)[] = [id];
    if (archived === "0") where.push("c.archived_at IS NULL");
    else if (archived === "1") where.push("c.archived_at IS NOT NULL");
    if (number !== undefined) {
      where.push("c.number = ?");
      args.push(Number(number.replace("#", "")));
    }
    if (column !== undefined) {
      where.push("c.column_id = ?");
      args.push(column);
    }
    for (const tag of tagParams) {
      where.push("EXISTS (SELECT 1 FROM card_tags ct WHERE ct.card_id = c.id AND ct.tag_id = ?)");
      args.push(Number(tag));
    }
    const needText = Boolean(q) || compiled.usesText;
    type Row = Pick<CardRow, "id" | "number" | "column_id" | "title" | "archived_at"> & { notes: string };
    const rows = db
      .query(
        `SELECT c.id, c.number, c.column_id, c.title, ${needText ? "c.notes" : "'' AS notes"}, c.archived_at
         FROM cards c
         LEFT JOIN columns col ON col.id = c.column_id AND col.board_id = c.board_id
         WHERE ${where.join(" AND ")} ORDER BY col.position, c.position, c.id`,
      )
      .all(...args) as Row[];
    const tagsOf = (list: { id: number }[]) => {
      const map = new Map<number, number[]>();
      if (list.length === 0) return map;
      const links = db
        .query(
          "SELECT card_id, tag_id FROM card_tags WHERE card_id IN (SELECT value FROM json_each(?)) ORDER BY card_id, tag_id",
        )
        .all(JSON.stringify(list.map((r) => r.id))) as { card_id: number; tag_id: number }[];
      for (const l of links) {
        const arr = map.get(l.card_id) ?? [];
        arr.push(l.tag_id);
        map.set(l.card_id, arr);
      }
      return map;
    };
    // one object per card, so its folded text is computed at most once
    const cardsIn = rows.map((r) => ({
      ...r,
      archived: r.archived_at !== null,
      tag_ids: [] as number[],
      creator: undefined as Creator | null | undefined,
    }));
    const foldedQ = q ? foldText(q) : "";
    const candidates = foldedQ ? cardsIn.filter((r) => textMatches(r, foldedQ)) : cardsIn;
    // Tags and creators are read a chunk at a time, and only until the page
    // and one row past it are found: the limit bounds that work too (the
    // creator of a card comes from its log).
    const needCreator = Boolean(createdBy) || compiled.usesCreator;
    const wanted = offset + limit + 1;
    const kept: typeof cardsIn = [];
    const chunkSize = Math.max(wanted, 200);
    for (let start = 0; start < candidates.length && kept.length < wanted; start += chunkSize) {
      const chunk = candidates.slice(start, start + chunkSize);
      if (compiled.usesTags) {
        const tagMap = tagsOf(chunk);
        for (const r of chunk) r.tag_ids = tagMap.get(r.id) ?? [];
      }
      if (needCreator) {
        const creators = cardCreators(db, chunk.map((r) => r.id));
        for (const r of chunk) r.creator = creators.get(r.id) ?? null;
      }
      for (const r of chunk) {
        if (createdBy && !createdBy(r.creator)) continue;
        if (!compiled.test(r)) continue;
        kept.push(r);
        if (kept.length >= wanted) break;
      }
    }
    const page = kept.slice(offset, offset + limit);
    if (kept.length > offset + limit) c.header(NEXT_OFFSET_HEADER, String(offset + limit));
    const tagMap = tagsOf(page);
    return c.json(
      page.map((r) => ({
        id: r.id,
        number: r.number,
        column_id: r.column_id,
        title: r.title,
        archived_at: r.archived_at,
        tag_ids: tagMap.get(r.id) ?? [],
      })),
    );
  });

  app.post("/api/boards/:id/cards", async (c) => {
    const boardId = Number(c.req.param("id"));
    const board = db.query("SELECT id FROM boards WHERE id = ?").get(boardId);
    if (!board) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const title = optString(body, "title");
    const notes = optString(body, "notes") ?? "";
    const column_id = optString(body, "column_id");
    const tag_ids = optIdList(body, "tag_ids") ?? [];
    if (!title || !title.trim()) return c.text("Card title is required", 400);
    if (column_id !== undefined && !columnExists(db, boardId, column_id)) return c.text("Column not found", 400);
    const column = column_id ?? firstColumnId(db, boardId);
    const tagIds = validateTagIds(db, boardId, tag_ids);
    if (tagIds === null) return c.text("Tag not found", 400);
    if (tagIds.length > MAX_TAGS_PER_CARD) return c.text(`A card can have at most ${MAX_TAGS_PER_CARD} tags`, 400);
    const actor = actorOf(db, c);
    const max = endOfColumn(db, boardId, column) - 1;
    const { id, number } = db.transaction(() => {
      const number = takeCardNumber(db, boardId);
      const info = db
        .query(
          "INSERT INTO cards (board_id, number, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(boardId, number, column, max + 1, title.trim(), notes);
      const id = Number(info.lastInsertRowid);
      const insertLink = db.query("INSERT INTO card_tags (card_id, tag_id) VALUES (?, ?)");
      for (const t of tagIds) insertLink.run(id, t);
      addEvent(db, id, "created", `Created in ${columnTitle(db, boardId, column)}`, actor);
      return { id, number };
    })();
    return c.json(
      compactCard(c, {
        id,
        board_id: boardId,
        number,
        column_id: column,
        position: max + 1,
        title: title.trim(),
        notes,
        archived_at: null,
        display: "auto",
        tag_ids: tagIds,
      }),
      201,
    );
  });

  app.patch("/api/cards/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow | undefined;
    if (!card) return c.text("Card not found", 404);

    const body = await jsonBody(c);
    const title = optString(body, "title");
    const notes = optString(body, "notes");
    const column_id = optString(body, "column_id");
    const tag_ids = optIdList(body, "tag_ids");
    const position = optInt(body, "position");
    const archived = optBool(body, "archived");
    const display = optString(body, "display");
    if (display !== undefined && !(CARD_DISPLAYS as readonly string[]).includes(display)) {
      return c.text(`display must be one of ${CARD_DISPLAYS.join(", ")}`, 400);
    }
    if (column_id !== undefined && !columnExists(db, card.board_id, column_id)) {
      return c.text("Column not found", 400);
    }
    const wasArchived = card.archived_at !== null;
    const archiving = archived === true && !wasArchived;
    const restoring = archived === false && wasArchived;
    const moveRequested = column_id !== undefined || position !== undefined;
    if (moveRequested && (archiving || (wasArchived && !restoring))) {
      return c.text("An archived card cannot be moved; restore it first", 409);
    }

    const nextTitle = title?.trim() ?? card.title;
    if (!nextTitle) return c.text("Card title is required", 400);

    let nextTagIds: number[] | null = null;
    if (tag_ids !== undefined) {
      nextTagIds = validateTagIds(db, card.board_id, tag_ids);
      if (nextTagIds === null) return c.text("Tag not found", 400);
      if (nextTagIds.length > MAX_TAGS_PER_CARD) return c.text(`A card can have at most ${MAX_TAGS_PER_CARD} tags`, 400);
    }

    const targetColumn = column_id ?? card.column_id;
    // Restoring puts the card back on the board: into column_id if given,
    // otherwise its own column, at `position` or the end.
    const moving = moveRequested || restoring;
    const actor = actorOf(db, c);
    const nextNotes = notes ?? card.notes;
    const oldTagIds = (
      db.query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id").all(id) as {
        tag_id: number;
      }[]
    ).map((r) => r.tag_id);

    // Only display sent: a view setting, so the card's content, its
    // updated_at and its log are left alone (and nothing is journaled).
    const viewOnly =
      title === undefined && notes === undefined && !moving && tag_ids === undefined && archived === undefined;
    db.transaction(() => {
      if (viewOnly) {
        // nothing but the display below
      } else if (moving) {
        // `position` is the 0-based index among the *other* cards in the target
        // column. The card takes a position between its new neighbours, so the
        // other cards are left alone (nothing to journal); the column is
        // renumbered only when the gap between the neighbours runs out.
        const others = db
          .query(
            "SELECT id, position FROM cards WHERE board_id = ? AND column_id = ? AND id != ? AND archived_at IS NULL ORDER BY position, id",
          )
          .all(card.board_id, targetColumn, id) as { id: number; position: number }[];
        const idx = position === undefined ? others.length : Math.max(0, Math.min(position, others.length));
        let at = positionBetween(others[idx - 1]?.position, others[idx]?.position);
        if (at === null) {
          const setPos = db.query("UPDATE cards SET position = ? WHERE id = ?");
          others.forEach((r, i) => setPos.run(i < idx ? i : i + 1, r.id));
          at = idx;
        }
        db.query(
          "UPDATE cards SET column_id = ?, position = ?, title = ?, notes = ?, updated_at = datetime('now') WHERE id = ?",
        ).run(targetColumn, at, nextTitle, nextNotes, id);
      } else {
        db.query(
          "UPDATE cards SET title = ?, notes = ?, updated_at = datetime('now') WHERE id = ?",
        ).run(nextTitle, nextNotes, id);
      }

      // A card that changes column follows its new column's display again,
      // unless the same request sets one.
      const nextDisplay = display ?? (targetColumn !== card.column_id ? "auto" : card.display);
      if (nextDisplay !== card.display) db.query("UPDATE cards SET display = ? WHERE id = ?").run(nextDisplay, id);

      if (nextTagIds !== null) {
        db.query("DELETE FROM card_tags WHERE card_id = ?").run(id);
        const insertLink = db.query("INSERT INTO card_tags (card_id, tag_id) VALUES (?, ?)");
        for (const t of nextTagIds) insertLink.run(id, t);
      }

      if (archiving) archiveCard(db, card, actor);
      // Not restoreCard(): the move above has already placed the card, possibly
      // in another column or at a given position.
      if (restoring) {
        db.query("UPDATE cards SET archived_at = NULL WHERE id = ?").run(id);
        addEvent(db, id, "restored", `Restored to ${columnTitle(db, card.board_id, targetColumn)}`, actor);
      }

      // Log what changed. Reordering within a column is not logged, and edits
      // never record the old or new text.
      if (targetColumn !== card.column_id && !restoring) {
        const from = columnTitle(db, card.board_id, card.column_id);
        const to = columnTitle(db, card.board_id, targetColumn);
        addEvent(db, id, "moved", `Moved from ${from} to ${to}`, actor);
      }
      if (nextTitle !== card.title) addEvent(db, id, "title", "Title edited", actor);
      if (nextNotes !== card.notes) addEvent(db, id, "notes", "Notes edited", actor);
      if (nextTagIds !== null) {
        const added = nextTagIds.filter((t) => !oldTagIds.includes(t));
        const removed = oldTagIds.filter((t) => !nextTagIds!.includes(t));
        const parts: string[] = [];
        if (added.length > 0) parts.push(`added ${tagNames(db, added).join(", ")}`);
        if (removed.length > 0) parts.push(`removed ${tagNames(db, removed).join(", ")}`);
        if (parts.length > 0) addEvent(db, id, "tags", `Tags changed: ${parts.join("; ")}`, actor);
      }
    })();

    const tagRows = db
      .query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id")
      .all(id) as { tag_id: number }[];
    const updated = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow;
    return c.json(compactCard(c, { ...updated, tag_ids: tagRows.map((r) => r.tag_id) }));
  });

  app.post("/api/cards/:id/split", async (c) => {
    const id = Number(c.req.param("id"));
    const epic = db.query("SELECT * FROM cards WHERE id = ?").get(id) as CardRow | undefined;
    if (!epic) return c.text("Card not found", 404);
    if (epic.archived_at !== null) return c.text("An archived card cannot be split; restore it first", 409);

    const body = await jsonBody(c);
    const tasks = optStringList(body, "tasks");
    const column_id = optString(body, "column_id");
    // The epic stays by default: it is the plan its tasks came from.
    const delete_epic = optBool(body, "delete_epic") ?? false;

    const titles = (tasks ?? []).map((t) => t.trim()).filter(Boolean);
    if (titles.length === 0) return c.text("At least one task is required", 400);
    if (column_id !== undefined && !columnExists(db, epic.board_id, column_id)) {
      return c.text("Column not found", 400);
    }
    const column = column_id ?? epic.column_id;
    const actor = actorOf(db, c);

    const result = db.transaction(() => {
      const epicTags = db
        .query("SELECT tag_id FROM card_tags WHERE card_id = ? ORDER BY tag_id")
        .all(id) as { tag_id: number }[];
      let tagIds = epicTags.map((r) => r.tag_id);
      if (tagIds.length === 0) {
        const existing = db
          .query("SELECT id FROM tags WHERE board_id = ? AND name = ? COLLATE NOCASE")
          .get(epic.board_id, epic.title) as { id: number } | undefined;
        if (existing) {
          tagIds = [existing.id];
        } else {
          const info = db
            .query("INSERT INTO tags (board_id, name, color) VALUES (?, ?, ?)")
            .run(epic.board_id, epic.title, paletteColor(epic.title, boardPalette(db, epic.board_id)));
          tagIds = [Number(info.lastInsertRowid)];
        }
      }

      const max = endOfColumn(db, epic.board_id, column) - 1;
      const insert = db.query(
        "INSERT INTO cards (board_id, number, column_id, position, title, notes) VALUES (?, ?, ?, ?, ?, '')",
      );
      const insertLink = db.query("INSERT INTO card_tags (card_id, tag_id) VALUES (?, ?)");
      const created = titles.map((t, i) => {
        const number = takeCardNumber(db, epic.board_id);
        const info = insert.run(epic.board_id, number, column, max + i + 1, t);
        const cid = Number(info.lastInsertRowid);
        for (const tagId of tagIds) insertLink.run(cid, tagId);
        addEvent(db, cid, "split", `Created by split from #${epic.number} (${epic.title})`, actor);
        return { id: cid, number, title: t };
      });

      if (delete_epic) db.query("DELETE FROM cards WHERE id = ?").run(id);
      const tags = tagIds.map((tid) =>
        db.query("SELECT id, name, color FROM tags WHERE id = ?").get(tid),
      );
      return { tags, tasks: created };
    })();

    return c.json(result, 201);
  });

  app.get("/api/cards/:id", (c) => {
    const card = db
      .query(
        "SELECT id, board_id, number, column_id, position, title, notes, archived_at, display FROM cards WHERE id = ?",
      )
      .get(Number(c.req.param("id"))) as CardRow | undefined;
    if (!card) return c.text("Card not found", 404);
    return c.json({ ...card, tag_ids: cardTagIds(db, card.id) });
  });

  app.delete("/api/cards/:id", (c) => {
    const id = Number(c.req.param("id"));
    const card = db.query("SELECT id FROM cards WHERE id = ?").get(id);
    if (!card) return c.text("Card not found", 404);
    db.query("DELETE FROM cards WHERE id = ?").run(id);
    return c.json({ ok: true });
  });
}
