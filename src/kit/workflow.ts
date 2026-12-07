// The board workflow block of a project's AGENTS.md: templates/board-workflow.md
// with the project's values filled in, between two markers. The begin marker
// carries the values as JSON, so the block can be rendered again (by
// `evelane init`, or this repo's drift test) and compared or replaced.
//
//   <!-- evelane:board-workflow {"board":"MyProject","backlog":"Backlog",...} -->
//   ## Board workflow
//   ...
//   <!-- /evelane:board-workflow -->

export const BEGIN_MARK = "<!-- evelane:board-workflow ";
export const END_MARK = "<!-- /evelane:board-workflow -->";

// The values a block is rendered with: the board's name, and the titles of the
// four columns the workflow names by role.
export interface WorkflowValues {
  board: string;
  backlog: string;
  todo: string;
  doing: string;
  done: string;
}

const FIELDS = ["board", "backlog", "todo", "doing", "done"] as const;

export class WorkflowError extends Error {}

// Text with LF line endings. The functions here work on LF text: a CRLF file
// (a Windows checkout) is converted first, and back when it is written.
export const toLf = (text: string) => text.replace(/\r\n/g, "\n");

// Fills the template's {{placeholders}}; {{board_query}} is the board name as
// a URL query value. An unknown placeholder is an error, not left in.
export function renderTemplate(template: string, values: WorkflowValues): string {
  const all: Record<string, string> = { ...values, board_query: encodeURIComponent(values.board) };
  return toLf(template).replace(/\{\{([a-z_]+)\}\}/g, (_, name: string) => {
    if (!(name in all)) throw new WorkflowError(`unknown placeholder {{${name}}} in the board workflow template`);
    return all[name]!;
  });
}

// The block: begin marker with the values, the rendered template, end marker.
// `>` is escaped in the JSON so a value can't end the HTML comment early.
export function renderBlock(template: string, values: WorkflowValues): string {
  const json = JSON.stringify(Object.fromEntries(FIELDS.map((f) => [f, values[f]]))).replace(/>/g, "\\u003e");
  return `${BEGIN_MARK}${json} -->\n${renderTemplate(template, values).trimEnd()}\n${END_MARK}\n`;
}

export interface FoundBlock {
  start: number; // index of the begin marker
  end: number; // index just past the end marker's line
  values: WorkflowValues;
  text: string; // the whole block, markers included
}

// The block in a file, or null when it has none. A begin marker without an end
// marker, two blocks, or values that don't parse are errors: refuse rather
// than guess where the block ends.
export function findBlock(file: string): FoundBlock | null {
  const start = file.indexOf(BEGIN_MARK);
  if (start < 0) {
    if (file.includes(END_MARK)) throw new WorkflowError("found the end marker of the board workflow block but not its begin marker");
    return null;
  }
  if (file.indexOf(BEGIN_MARK, start + 1) >= 0) throw new WorkflowError("found two board workflow blocks; keep one");
  const lineEnd = file.indexOf("\n", start);
  const markerLine = file.slice(start, lineEnd < 0 ? file.length : lineEnd);
  const m = markerLine.match(/^<!-- evelane:board-workflow (\{.*\}) -->\s*$/);
  if (!m) throw new WorkflowError("the board workflow block's begin marker is malformed");
  let parsed: unknown;
  try {
    parsed = JSON.parse(m[1]!);
  } catch {
    throw new WorkflowError("the values in the board workflow block's begin marker are not valid JSON");
  }
  const values = parsed as Record<string, unknown>;
  for (const f of FIELDS) {
    if (typeof values[f] !== "string" || !(values[f] as string).trim()) {
      throw new WorkflowError(`the board workflow block's begin marker lacks "${f}"`);
    }
  }
  const endAt = file.indexOf(END_MARK, start);
  if (endAt < 0) throw new WorkflowError("the board workflow block has no end marker");
  let end = endAt + END_MARK.length;
  if (file[end] === "\n") end++;
  return {
    start,
    end,
    values: Object.fromEntries(FIELDS.map((f) => [f, values[f] as string])) as unknown as WorkflowValues,
    text: file.slice(start, end),
  };
}

// The file with its block replaced by `block`.
export function replaceBlock(file: string, found: FoundBlock, block: string): string {
  return file.slice(0, found.start) + block + file.slice(found.end);
}
