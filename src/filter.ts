// Card search filter expressions, e.g.
//   tag:ux -tag:mobile -tag:desktop
//   (tag:bug OR tag:enhancement) column:"In Progress" login
// Terms are ANDed (AND is optional), OR groups, parentheses nest, a leading
// - negates a term or a group. Predicates: tag:, column:, number:, archived:,
// created_by: (see parseCreatedBy); anything else is a word searched in title and notes (case and accents
// ignored). Values with spaces are quoted.

import { foldText } from "./text";

export class FilterError extends Error {}

export const MAX_FILTER_LENGTH = 2000;
export const MAX_FILTER_DEPTH = 50;

export type FilterCard = {
  number: number;
  column_id: string;
  title: string;
  notes: string;
  archived: boolean;
  tag_ids: number[];
  // Who created the card (its created or split log event); null when its log
  // has no such event (cards from before the log). Filled in only when the
  // filter uses created_by:.
  creator?: Creator | null;
};

export type Creator = { kind: "human" | "agent"; name: string | null; on_behalf_of: string | null };

// A created_by value: who created a card.
//   human, human:<name>         a person, in the web UI (that person)
//   agent, agent:<name>         an agent (that agent), on its own or for a person
//   agent-for, agent-for:<name> an agent on behalf of a person (that person)
//   agent-own                   an agent on its own, on behalf of no one
// Names are matched whole, case and accents ignored.
export const CREATED_BY_VALUES = "human, human:<name>, agent, agent:<name>, agent-for, agent-for:<name> or agent-own";

export function parseCreatedBy(value: string): (creator: Creator | null | undefined) => boolean {
  const colon = value.indexOf(":");
  const what = colon < 0 ? value : value.slice(0, colon);
  const name = colon < 0 ? null : foldText(value.slice(colon + 1).trim());
  if (name === "") throw new FilterError(`created_by ${what}: needs a name after the colon`);
  const named = (n: string | null) => name === null || (n !== null && foldText(n) === name);
  switch (what) {
    case "human":
      return (c) => c?.kind === "human" && named(c.name);
    case "agent":
      return (c) => c?.kind === "agent" && named(c.name);
    case "agent-for":
      return (c) => c?.kind === "agent" && c.on_behalf_of !== null && named(c.on_behalf_of);
    case "agent-own":
      if (name !== null) break;
      return (c) => c?.kind === "agent" && c.on_behalf_of === null;
  }
  throw new FilterError(`created_by must be ${CREATED_BY_VALUES}, got ${value}`);
}
export type FilterContext = {
  tags: { id: number; name: string }[];
  columns: { id: string; title: string }[];
};

type Token = { kind: "(" | ")" | "-" | "OR" | "AND" | "term"; key?: string; value?: string };
type Node =
  | { op: "and"; items: Node[] }
  | { op: "or"; items: Node[] }
  | { op: "not"; item: Node }
  | { op: "term"; key: string | null; value: string };

function tokenize(input: string): Token[] {
  if (input.length > MAX_FILTER_LENGTH) {
    throw new FilterError(`Filter is longer than ${MAX_FILTER_LENGTH} characters`);
  }
  const out: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) i++;
    else if (ch === "(" || ch === ")") {
      out.push({ kind: ch });
      i++;
    } else if (ch === "-" && i + 1 < input.length && !/\s/.test(input[i + 1]!)) {
      out.push({ kind: "-" });
      i++;
    } else {
      // key:value, "quoted", or a bare word; a quoted part may follow "key:"
      let key: string | undefined;
      const m = /^([A-Za-z_]+):/.exec(input.slice(i));
      if (m) {
        key = m[1]!.toLowerCase();
        i += m[0].length;
      }
      let value = "";
      if (input[i] === '"') {
        const end = input.indexOf('"', i + 1);
        if (end < 0) throw new FilterError("Unbalanced quote in filter");
        value = input.slice(i + 1, end);
        i = end + 1;
      } else {
        const start = i;
        while (i < input.length && !/[\s()]/.test(input[i]!)) i++;
        value = input.slice(start, i);
        if (!key && (value === "OR" || value === "AND")) {
          out.push({ kind: value });
          continue;
        }
      }
      if (value === "") throw new FilterError(key ? `Filter ${key}: needs a value` : "Empty term in filter");
      out.push({ kind: "term", key, value });
    }
  }
  return out;
}

function parse(tokens: Token[]): Node | null {
  let pos = 0;
  let depth = 0;
  const peek = () => tokens[pos];
  function parseOr(): Node {
    const items = [parseAnd()];
    while (peek()?.kind === "OR") {
      pos++;
      items.push(parseAnd());
    }
    return items.length === 1 ? items[0]! : { op: "or", items };
  }
  function parseAnd(): Node {
    const items: Node[] = [];
    for (;;) {
      const t = peek();
      if (t?.kind === "AND") {
        pos++;
        continue;
      }
      if (!t || t.kind === "OR" || t.kind === ")") break;
      items.push(parseUnary());
    }
    if (items.length === 0) throw new FilterError("Filter has an empty side next to OR or a parenthesis");
    return items.length === 1 ? items[0]! : { op: "and", items };
  }
  function parseUnary(): Node {
    const t = tokens[pos++]!;
    if (t.kind === "-" || t.kind === "(") {
      if (++depth > MAX_FILTER_DEPTH) throw new FilterError(`Filter is nested deeper than ${MAX_FILTER_DEPTH}`);
      try {
        if (t.kind === "-") {
          if (pos >= tokens.length) throw new FilterError("Filter ends after -");
          return { op: "not", item: parseUnary() };
        }
        const inner = parseOr();
        if (peek()?.kind !== ")") throw new FilterError("Unbalanced parentheses in filter: missing )");
        pos++;
        return inner;
      } finally {
        depth--;
      }
    }
    if (t.kind === "term") return { op: "term", key: t.key ?? null, value: t.value! };
    throw new FilterError(`Unexpected ${t.kind} in filter`);
  }
  if (tokens.length === 0) return null;
  const node = parseOr();
  if (pos < tokens.length) throw new FilterError("Unbalanced parentheses in filter: unexpected )");
  return node;
}

export type CompiledFilter = {
  test: (card: FilterCard) => boolean;
  mentionsArchived: boolean;
  // what the test reads, so the caller fetches only that
  usesText: boolean;
  usesTags: boolean;
  usesCreator: boolean;
};

// Folded title and notes, computed at most once per card object.
const folded = new WeakMap<object, { title?: string; notes?: string }>();
export function textMatches(card: { title: string; notes: string }, foldedWord: string): boolean {
  let f = folded.get(card);
  if (!f) folded.set(card, (f = {}));
  f.title ??= foldText(card.title);
  if (f.title.includes(foldedWord)) return true;
  f.notes ??= foldText(card.notes);
  return f.notes.includes(foldedWord);
}

// Parses and resolves names to ids; an unknown tag, column or predicate is an
// error naming it. An empty expression matches every card.
export function compileFilter(input: string, ctx: FilterContext): CompiledFilter {
  const root = parse(tokenize(input));
  let mentionsArchived = false;
  let usesText = false;
  let usesTags = false;
  let usesCreator = false;
  function build(n: Node): (c: FilterCard) => boolean {
    if (n.op === "and") {
      const fs = n.items.map(build);
      return (c) => fs.every((f) => f(c));
    }
    if (n.op === "or") {
      const fs = n.items.map(build);
      return (c) => fs.some((f) => f(c));
    }
    if (n.op === "not") {
      const f = build(n.item);
      return (c) => !f(c);
    }
    const { key, value } = n;
    if (key === null) {
      usesText = true;
      const word = foldText(value);
      return (c) => textMatches(c, word);
    }
    if (key === "tag") {
      // a name wins over an id, so a tag named "2024" is not shadowed by tag 2024
      const byName = ctx.tags.find((t) => foldText(t.name) === foldText(value));
      const tag = byName ?? (/^\d+$/.test(value) ? ctx.tags.find((t) => t.id === Number(value)) : undefined);
      if (!tag) throw new FilterError(`Unknown tag in filter: ${value}`);
      usesTags = true;
      return (c) => c.tag_ids.includes(tag.id);
    }
    if (key === "column") {
      const col =
        ctx.columns.find((x) => x.id === value) ??
        ctx.columns.find((x) => foldText(x.title) === foldText(value));
      if (!col) throw new FilterError(`Unknown column in filter: ${value}`);
      return (c) => c.column_id === col.id;
    }
    if (key === "number") {
      if (!/^#?\d+$/.test(value)) throw new FilterError(`number: in filter needs a card number, got ${value}`);
      const num = Number(value.replace("#", ""));
      return (c) => c.number === num;
    }
    if (key === "archived") {
      if (!["0", "1", "all"].includes(value)) throw new FilterError("archived: in filter must be 0, 1 or all");
      mentionsArchived = true;
      return (c) => value === "all" || c.archived === (value === "1");
    }
    if (key === "created_by") {
      const matches = parseCreatedBy(value);
      usesCreator = true;
      return (c) => matches(c.creator);
    }
    throw new FilterError(`Unknown predicate in filter: ${key}:`);
  }
  const test = root ? build(root) : () => true;
  return { test, mentionsArchived, usesText, usesTags, usesCreator };
}
