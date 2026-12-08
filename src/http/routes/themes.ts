import { Hono } from "hono";
import { BUILT_IN_COLORS, THEME_NAME_MAX, ThemeColors, changesFrom, themeSlots } from "../../themes";
import type { PaletteOverrides } from "../../palette";
import { BadRequest, Body, jsonBody, optString } from "../body";
import { AppEnv, Ctx } from "../context";
import { optPalette, optThemeColors, themeColorsText, themeOut, themeRow } from "../helpers";

// A board's themes (src/themes.ts). The board's active one is its theme_id,
// set with PATCH /api/boards/:id.

function themeName(body: Body, required: boolean): string | undefined {
  const name = optString(body, "name");
  if (name === undefined && !required) return undefined;
  const trimmed = name?.trim() ?? "";
  if (!trimmed) throw new BadRequest("Theme name is required");
  if (trimmed.length > THEME_NAME_MAX) throw new BadRequest(`name must be at most ${THEME_NAME_MAX} characters`);
  return trimmed;
}

export function themeRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db } = ctx;

  const nameTaken = (boardId: number, name: string, exceptId = 0) =>
    db.query("SELECT 1 FROM themes WHERE board_id = ? AND name = ? COLLATE NOCASE AND id != ?").get(boardId, name, exceptId) !== null;

  // Create: from the built-in "light" or "dark" colors (the default), or as a
  // copy of a theme of any board: its colors, and the colors of its palette
  // as the new theme's standard, with nothing changed. colors sent on top
  // replace what it starts from; base replaces the standard, and palette
  // gives the slots changed from it.
  app.post("/api/boards/:id/themes", async (c) => {
    const boardId = Number(c.req.param("id"));
    if (!db.query("SELECT 1 FROM boards WHERE id = ?").get(boardId)) return c.text("Board not found", 404);
    const body = await jsonBody(c);
    const name = themeName(body, true)!;
    const from = body.from ?? "dark";
    let colors: ThemeColors;
    let base: PaletteOverrides = {};
    if (from === "light" || from === "dark") {
      colors = { ...BUILT_IN_COLORS[from] };
    } else if (typeof from === "number" && Number.isInteger(from)) {
      const source = themeRow(db, from);
      if (!source) throw new BadRequest("from is not a theme");
      const copied = themeOut(source);
      colors = copied.colors;
      base = themeSlots(copied);
    } else {
      throw new BadRequest('from must be "light", "dark" or a theme id');
    }
    colors = { ...colors, ...optThemeColors(body) };
    base = optPalette(body, "base") ?? base;
    const palette = changesFrom(optPalette(body) ?? {}, base);
    if (nameTaken(boardId, name)) return c.text("Theme already exists", 409);
    const info = db
      .query("INSERT INTO themes (board_id, name, colors, palette, base) VALUES (?, ?, ?, ?, ?)")
      .run(boardId, name, themeColorsText(colors), JSON.stringify(palette), JSON.stringify(base));
    return c.json(themeOut(themeRow(db, Number(info.lastInsertRowid))!), 201);
  });

  // colors changes the ones sent and keeps the rest; palette (the changed
  // slots) and base (the standard) each replace the whole of theirs. A changed
  // slot the same as the standard is not kept as a change: sending base with
  // a changed slot's color makes it standard.
  app.patch("/api/themes/:id", async (c) => {
    const row = themeRow(db, Number(c.req.param("id")));
    if (!row) return c.text("Theme not found", 404);
    const body = await jsonBody(c);
    const name = themeName(body, false);
    const colors = optThemeColors(body);
    const sentPalette = optPalette(body);
    const sentBase = optPalette(body, "base");
    if (name !== undefined && nameTaken(row.board_id, name, row.id)) return c.text("Theme already exists", 409);
    const current = themeOut(row);
    const base = sentBase ?? current.base;
    const palette = changesFrom(sentPalette ?? current.palette, base);
    db.query("UPDATE themes SET name = ?, colors = ?, palette = ?, base = ? WHERE id = ?").run(
      name ?? row.name,
      themeColorsText({ ...current.colors, ...colors }),
      JSON.stringify(palette),
      JSON.stringify(base),
      row.id,
    );
    return c.json(themeOut(themeRow(db, row.id)!));
  });

  // The board it was active on goes back to Default.
  app.delete("/api/themes/:id", (c) => {
    const row = themeRow(db, Number(c.req.param("id")));
    if (!row) return c.text("Theme not found", 404);
    db.transaction(() => {
      db.query("UPDATE boards SET theme_id = NULL WHERE id = ? AND theme_id = ?").run(row.board_id, row.id);
      db.query("DELETE FROM themes WHERE id = ?").run(row.id);
    })();
    return c.json({ ok: true });
  });
}
