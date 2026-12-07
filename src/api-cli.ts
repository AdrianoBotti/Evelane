// `evelane api`: calls the local server's HTTP API with the identification
// headers, the same in any shell (no quoting of headers or JSON bodies).
// Pure apart from the injected fetch and stdin, so it can be tested.

import { NEXT_OFFSET_HEADER } from "./limits";

export const API_USAGE = `usage: evelane api [--on-behalf] [--file <path> | --stdin] <METHOD> <path> [json]
  the body is the [json] argument, or the contents of --file, or of stdin (--stdin)
  env: EVELANE_SESSION, EVELANE_AGENT (sent as X-Evelane-Session / X-Evelane-Agent),
       PORT / HOST (default 127.0.0.1:4747)
  --on-behalf  sends X-Evelane-On-Behalf: user (the user's own decision, carried out by you)`;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

export type ApiIO = {
  env: Record<string, string | undefined>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  readFile: (path: string) => Promise<string>;
  readStdin: () => Promise<string>;
};

export type ApiResult = { code: number; out: string; err: string };

export async function runApi(args: string[], io: ApiIO): Promise<ApiResult> {
  let onBehalf = false;
  let file: string | null = null;
  let stdin = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--on-behalf") onBehalf = true;
    else if (a === "--stdin") stdin = true;
    else if (a === "--file") {
      const v = args[++i];
      if (v === undefined) return fail("--file needs a path");
      file = v;
    } else if (a === "-h" || a === "--help") return { code: 0, out: API_USAGE + "\n", err: "" };
    else if (a.startsWith("--")) return fail(`unknown option ${a}`);
    else pos.push(a);
  }
  const method = pos[0]?.toUpperCase();
  const path = pos[1];
  if (!method || !METHODS.includes(method)) return fail(`METHOD must be one of ${METHODS.join(", ")}`);
  if (!path || !path.startsWith("/")) return fail("path must start with / (e.g. /api/boards)");
  if (pos.length > 3) return fail("too many arguments: quote the JSON body as one argument");
  const sources = [pos[2] !== undefined, file !== null, stdin].filter(Boolean).length;
  if (sources > 1) return fail("give the body once: as an argument, --file or --stdin");

  let body: string | undefined;
  try {
    if (file !== null) body = await io.readFile(file);
    else if (stdin) body = await io.readStdin();
    else body = pos[2];
  } catch (e) {
    return fail(`cannot read the body: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (body === "") body = undefined;
  if (body !== undefined && method === "GET") return fail("a GET request has no body");

  const headers: Record<string, string> = {};
  const missing = ["EVELANE_SESSION", "EVELANE_AGENT"].filter((v) => !io.env[v]);
  const warn = missing.length
    ? `evelane api: ${missing.join(" and ")} not set: the request can't be attributed in the board's stats\n`
    : "";
  if (io.env.EVELANE_SESSION) headers["X-Evelane-Session"] = io.env.EVELANE_SESSION;
  if (io.env.EVELANE_AGENT) headers["X-Evelane-Agent"] = io.env.EVELANE_AGENT;
  if (onBehalf) headers["X-Evelane-On-Behalf"] = "user";
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const url = `${serverUrl(io.env)}${path}`;
  let res: Response;
  try {
    res = await io.fetch(url, { method, headers, body });
  } catch (e) {
    return { ...fail(`cannot reach ${url}: ${e instanceof Error ? e.message : String(e)}`), err: warn + fail(`cannot reach ${url}: ${e instanceof Error ? e.message : String(e)}`).err };
  }
  const text = await res.text();
  if (!res.ok) return { code: 1, out: "", err: warn + `HTTP ${res.status}: ${text.trim()}\n` };
  // Card search pages its rows: say where the next page starts (stderr, so
  // the JSON on stdout stays parseable).
  const next = res.headers.get(NEXT_OFFSET_HEADER);
  const more = next ? `evelane api: more rows match: add offset=${next} for the next page\n` : "";
  return { code: 0, out: text && !text.endsWith("\n") ? text + "\n" : text, err: warn + more };
}

// The local server's base URL from PORT / HOST, as the server reads them; a
// wildcard HOST is reached on 127.0.0.1.
export function serverUrl(env: Record<string, string | undefined>): string {
  const host = !env.HOST || env.HOST === "0.0.0.0" || env.HOST === "::" ? "127.0.0.1" : env.HOST;
  const hostPart = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${hostPart}:${env.PORT || 4747}`;
}

function fail(msg: string): ApiResult {
  return { code: 2, out: "", err: `evelane api: ${msg}\n${API_USAGE}\n` };
}
