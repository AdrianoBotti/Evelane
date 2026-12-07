import { Database } from "bun:sqlite";
import { Context, Hono } from "hono";
import { matchedRoutes } from "hono/route";
import type { Logger } from "../log";
import { AGENT_HEADER, isOnBehalfOfUser, isStatsPath, isWebClient, ON_BEHALF_HEADER, SESSION_HEADER, STATS_LABEL_MAX, statsLabel } from "./actor";
import { AppEnv, Ctx } from "./context";

// The board and card a request is about, read from its path.
export function requestTarget(db: Database, path: string): { boardId: number | null; cardId: number | null } {
  const m = /^\/api\/(boards|cards|tags)\/(\d+)(?:\/|$)/.exec(path);
  if (!m) return { boardId: null, cardId: null };
  const id = Number(m[2]);
  if (m[1] === "boards") return { boardId: id, cardId: null };
  const table = m[1] === "cards" ? "cards" : "tags";
  const row = db.query(`SELECT board_id FROM ${table} WHERE id = ?`).get(id) as { board_id: number } | undefined;
  return { boardId: row?.board_id ?? null, cardId: m[1] === "cards" ? id : null };
}

// Dimensions /api/stats/summary can group by, and the SQL for each.
export const STATS_GROUPS: Record<string, string> = {
  route: "route",
  method: "method",
  session: "session",
  agent: "agent",
  user_agent: "user_agent",
  board: "board_id",
  card: "card_id",
  status: "status",
  on_behalf: "on_behalf",
  day: "substr(at, 1, 10)",
  hour: "substr(at, 1, 13)",
};

// est_tokens is a rough estimate: bytes sent plus bytes received, over 4.
export const STATS_METRICS = `COUNT(*) AS calls,
  COALESCE(SUM(status >= 400), 0) AS errors,
  COALESCE(SUM(req_bytes), 0) AS req_bytes,
  COALESCE(SUM(res_bytes), 0) AS res_bytes,
  CAST(ROUND(COALESCE(SUM(req_bytes + res_bytes), 0) / 4.0) AS INTEGER) AS est_tokens,
  CAST(ROUND(COALESCE(AVG(res_bytes), 0)) AS INTEGER) AS avg_res_bytes,
  COALESCE(MAX(res_bytes), 0) AS max_res_bytes,
  CAST(ROUND(COALESCE(AVG(duration_ms), 0)) AS INTEGER) AS avg_ms,
  MIN(at) AS first_at,
  MAX(at) AS last_at`;

// An ISO 8601 time as stored in api_requests.at, or null if it doesn't parse.
export function isoTime(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value)) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export function whereSql(where: string[]): string {
  return where.length ? `WHERE ${where.join(" AND ")}` : "";
}

// The filters both stats reads take; an error message if one is invalid.
export function statsFilter(c: Context): { where: string[]; args: (string | number)[] } | string {
  const where: string[] = [];
  const args: (string | number)[] = [];
  for (const [param, op] of [
    ["since", ">="],
    ["until", "<"],
  ] as const) {
    const value = c.req.query(param);
    if (value === undefined) continue;
    const at = isoTime(value);
    if (!at) return `${param} must be an ISO 8601 time`;
    where.push(`at ${op} ?`);
    args.push(at);
  }
  for (const param of ["session", "agent", "route"] as const) {
    const value = c.req.query(param);
    if (value === undefined) continue;
    where.push(`${param} = ?`);
    args.push(param === "route" ? value : value.trim().slice(0, STATS_LABEL_MAX)); // as stored
  }
  const method = c.req.query("method");
  if (method !== undefined) {
    where.push("method = ?");
    args.push(method.toUpperCase());
  }
  for (const [param, column] of [
    ["board", "board_id"],
    ["card", "card_id"],
    ["status", "status"],
  ] as const) {
    const value = c.req.query(param);
    if (value === undefined) continue;
    if (!/^\d+$/.test(value)) return `${param} must be a number`;
    where.push(`${column} = ?`);
    args.push(Number(value));
  }
  const errors = c.req.query("errors");
  if (errors !== undefined) {
    if (errors !== "0" && errors !== "1") return "errors must be 0 or 1";
    where.push(errors === "1" ? "status >= 400" : "status < 400");
  }
  return { where, args };
}

// Request stats are kept this long; older rows are deleted at start and hourly.
export const STATS_RETENTION_DAYS = 90;

export function pruneRequestStats(db: Database, now = new Date()): number {
  const cutoff = new Date(now.getTime() - STATS_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return db.query("DELETE FROM api_requests WHERE at < ?").run(cutoff).changes;
}

export function recordRequests(app: Hono<AppEnv>, db: Database, log: Logger) {
  // Request stats (see api_requests). Registered before the other /api
  // middleware so rejected requests (bad header, 404) are recorded too.
  const recordRequest = db.query(
    `INSERT INTO api_requests (at, session, agent, user_agent, method, route, path, query, board_id,
       card_id, on_behalf, status, req_bytes, res_bytes, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  app.use("/api/*", async (c, next) => {
    const path = c.req.path;
    if (isWebClient(c) || path === "/api/changes" || isStatsPath(path)) return next();
    const at = new Date().toISOString();
    const start = performance.now();
    // Resolve the board before the handler runs, so a deleted card still counts for its board.
    const target = requestTarget(db, path);
    const method = c.req.method;
    const reqBytes = method === "GET" || method === "HEAD" ? 0 : (await c.req.raw.clone().arrayBuffer()).byteLength;
    await next();
    // Stats are best-effort: a failure here must not fail a request that already ran.
    try {
      const durationMs = Math.round(performance.now() - start);
      const resBytes = (await c.res.clone().arrayBuffer()).byteLength;
      // The route the request was for, even when a middleware answered it first.
      const handler = matchedRoutes(c).findLast((r) => r.method !== "ALL" && !r.path.includes("*"));
      const route = handler?.path ?? "(no route)";
      recordRequest.run(
        at,
        statsLabel(c.req.header(SESSION_HEADER)),
        statsLabel(c.req.header(AGENT_HEADER)),
        statsLabel(c.req.header("User-Agent")),
        method,
        route,
        path,
        new URL(c.req.url).search.slice(1),
        target.boardId,
        target.cardId,
        isOnBehalfOfUser(c.req.header(ON_BEHALF_HEADER)) ? 1 : 0,
        c.res.status,
        reqBytes,
        resBytes,
        durationMs,
      );
    } catch (err) {
      log("error", `request stats not recorded: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

export function statsRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { db } = ctx;

  // Raw rows, newest first; page with `before` (the last id you got).
  app.get("/api/stats/requests", (c) => {
    const filter = statsFilter(c);
    if (typeof filter === "string") return c.text(filter, 400);
    const limit = c.req.query("limit") === undefined ? 100 : Number(c.req.query("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return c.text("limit must be 1-1000", 400);
    const before = c.req.query("before");
    const where = [...filter.where];
    const args = [...filter.args];
    if (before !== undefined) {
      if (!/^\d+$/.test(before)) return c.text("before must be a request id", 400);
      where.push("id < ?");
      args.push(Number(before));
    }
    const rows = db
      .query(
        `SELECT id, at, session, agent, user_agent, method, route, path, query, board_id, card_id,
           on_behalf, status, req_bytes, res_bytes, duration_ms
         FROM api_requests ${whereSql(where)} ORDER BY id DESC LIMIT ?`,
      )
      .all(...args, limit) as { id: number; on_behalf: number }[];
    return c.json({
      requests: rows.map((r) => ({ ...r, on_behalf: r.on_behalf === 1 })),
      next_before: rows.length === limit ? rows[rows.length - 1].id : null,
    });
  });

  // Aggregates over the filtered rows, grouped by one or more dimensions.
  app.get("/api/stats/summary", (c) => {
    const filter = statsFilter(c);
    if (typeof filter === "string") return c.text(filter, 400);
    const groupBy = (c.req.query("group_by") ?? "route")
      .split(",")
      .map((g) => g.trim())
      .filter(Boolean);
    const unknown = groupBy.filter((g) => !(g in STATS_GROUPS));
    if (unknown.length) {
      return c.text(`group_by must be any of ${Object.keys(STATS_GROUPS).join(", ")}`, 400);
    }
    const where = whereSql(filter.where);
    const totals = db
      .query(`SELECT ${STATS_METRICS}, COUNT(DISTINCT session) AS sessions FROM api_requests ${where}`)
      .get(...filter.args);
    const keys = [...new Set(groupBy)];
    const groups = keys.length
      ? db
          .query(
            `SELECT ${keys.map((k) => `${STATS_GROUPS[k]} AS ${k}`).join(", ")}, ${STATS_METRICS}
             FROM api_requests ${where}
             GROUP BY ${keys.map((k) => STATS_GROUPS[k]).join(", ")}
             ORDER BY est_tokens DESC, calls DESC`,
          )
          .all(...filter.args)
      : [];
    return c.json({ group_by: keys, totals, groups });
  });

  // Forget recorded requests: all of them, or those before a time.
  app.delete("/api/stats", (c) => {
    const before = c.req.query("before");
    if (before === undefined) {
      const info = db.query("DELETE FROM api_requests").run();
      return c.json({ deleted: info.changes });
    }
    const at = isoTime(before);
    if (!at) return c.text("before must be an ISO 8601 time", 400);
    const info = db.query("DELETE FROM api_requests WHERE at < ?").run(at);
    return c.json({ deleted: info.changes });
  });
}
