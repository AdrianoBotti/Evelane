import { describe, expect, test } from "bun:test";
import { FilterError, compileFilter, type FilterCard } from "./filter";
import { foldText } from "./text";

const ctx = {
  tags: [
    { id: 1, name: "ux" },
    { id: 2, name: "mobile" },
    { id: 3, name: "desktop" },
    { id: 4, name: "Phase 1 — Core" },
  ],
  columns: [
    { id: "todo", title: "To Do" },
    { id: "doing", title: "In Progress" },
  ],
};
const card = (o: Partial<FilterCard> = {}): FilterCard => ({
  number: 1,
  column_id: "todo",
  title: "Login page",
  notes: "Élan perché",
  archived: false,
  tag_ids: [],
  ...o,
});
const run = (expr: string, c: FilterCard) => compileFilter(expr, ctx).test(c);

describe("foldText", () => {
  test("ignores case and accents", () => {
    expect(foldText("Élan Perché")).toBe("elan perche");
  });
});

describe("filter expressions", () => {
  test("empty matches everything", () => expect(run("  ", card())).toBe(true));
  test("words search title and notes, accents folded, ANDed", () => {
    expect(run("login", card())).toBe(true);
    expect(run("elan", card())).toBe(true);
    expect(run("login elan", card())).toBe(true);
    expect(run("login nothing", card())).toBe(false);
    expect(run('"login page"', card())).toBe(true);
    expect(run('"page login"', card())).toBe(false);
  });
  test("tag by name or id, quoted names, negation", () => {
    const c = card({ tag_ids: [1, 4] });
    expect(run("tag:ux", c)).toBe(true);
    expect(run("tag:UX", c)).toBe(true);
    expect(run("tag:1", c)).toBe(true);
    expect(run('tag:"Phase 1 — Core"', c)).toBe(true);
    expect(run("-tag:mobile", c)).toBe(true);
    expect(run("tag:ux -tag:mobile -tag:desktop", c)).toBe(true);
    expect(run("tag:ux -tag:mobile -tag:desktop", card({ tag_ids: [1, 2] }))).toBe(false);
  });
  test("column by id or title, number, archived", () => {
    expect(run("column:todo", card())).toBe(true);
    expect(run('column:"to do"', card())).toBe(true);
    expect(run('column:"In Progress"', card())).toBe(false);
    expect(run("number:1", card())).toBe(true);
    expect(run("number:#2", card())).toBe(false);
    expect(run("archived:1", card())).toBe(false);
    expect(run("archived:0", card())).toBe(true);
    expect(run("archived:all", card({ archived: true }))).toBe(true);
    expect(compileFilter("archived:1", ctx).mentionsArchived).toBe(true);
    expect(compileFilter("login", ctx).mentionsArchived).toBe(false);
  });
  test("OR, AND, parentheses and negated groups", () => {
    const c = card({ tag_ids: [2] });
    expect(run("tag:ux OR tag:mobile", c)).toBe(true);
    expect(run("tag:ux OR tag:desktop", c)).toBe(false);
    expect(run("(tag:ux OR tag:mobile) column:todo", c)).toBe(true);
    expect(run("(tag:ux OR tag:mobile) AND column:doing", c)).toBe(false);
    expect(run("tag:ux OR tag:mobile column:doing", c)).toBe(false); // AND binds tighter
    expect(run("-(tag:ux OR tag:mobile)", c)).toBe(false);
    expect(run("-(tag:ux OR tag:desktop)", c)).toBe(true);
    expect(run("-login", c)).toBe(false);
  });
  test("invalid input names the problem", () => {
    const bad = (expr: string, part: string) => {
      try {
        compileFilter(expr, ctx);
        throw new Error("did not throw: " + expr);
      } catch (e) {
        expect(e).toBeInstanceOf(FilterError);
        expect((e as Error).message).toContain(part);
      }
    };
    bad("tag:nope", "Unknown tag in filter: nope");
    bad("column:nope", "Unknown column in filter: nope");
    bad("color:red", "Unknown predicate");
    bad("number:x", "number:");
    bad("archived:maybe", "archived:");
    bad("(tag:ux", "missing )");
    bad("tag:ux)", "unexpected )");
    bad("tag:ux OR", "empty side");
    bad("OR tag:ux", "empty side");
    bad('"open', "quote");
    bad("tag:", "needs a value");
    bad("()", "empty side");
  });
});
