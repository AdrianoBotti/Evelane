import { Database } from "bun:sqlite";
import { Context } from "hono";
import { Actor } from "../journal";
import { getSettings } from "../settings";

// The web UI sends this header (`web`) on its requests. It is a label, not
// proof: anything can send it. A request counts as the web UI only when the
// browser also vouches that it comes from Evelane's own page (see
// isWebClient); agents must never send it.
export const CLIENT_HEADER = "X-Evelane-Client";
// An agent sends `X-Evelane-On-Behalf: user` when the user told it to make
// the change (e.g. "approved, move it to Done"); the log names the person by
// the person_name setting. The server still decides the author, so an agent
// can't pose as the person; the web UI's own changes ignore it.
export const ON_BEHALF_HEADER = "X-Evelane-On-Behalf";
// Headers an agent sends so its changes and requests can be told apart: an id
// for its conversation, and which tool/model it is (its name in the log).
export const SESSION_HEADER = "X-Evelane-Session";
export const AGENT_HEADER = "X-Evelane-Agent";
// Every write that changed something answers with the id of its changeset
// (see src/journal.ts), which POST /api/changesets/:id/revert takes.
export const CHANGESET_HEADER = "X-Evelane-Changeset";
export const STATS_LABEL_MAX = 100;

export function isOnBehalfOfUser(header: string | undefined): boolean {
  return header?.trim().toLowerCase() === "user";
}

export function badOnBehalf(header: string | undefined): boolean {
  return header !== undefined && !isOnBehalfOfUser(header);
}

// The web UI: the X-Evelane-Client: web header and Sec-Fetch-Site:
// same-origin, which browsers set themselves (a page's script can't) and other
// clients don't send. An agent sending only the header stays an agent, so it
// can't be logged as the person by mistake. This is not authentication: any
// client outside a browser (curl, an agent) can send both headers. Browsers
// send Sec-Fetch-Site only to HTTPS or loopback addresses, so the UI opened
// from another machine over plain HTTP (a non-loopback HOST) is an agent.
export function isWebClient(c: Context): boolean {
  return (
    c.req.header(CLIENT_HEADER)?.trim().toLowerCase() === "web" &&
    c.req.header("Sec-Fetch-Site")?.trim().toLowerCase() === "same-origin"
  );
}

// Who is making the request: the web UI is the person, by the person_name
// setting; any other client is an agent, named by its X-Evelane-Agent and told
// apart from other agents by its X-Evelane-Session.
export function actorOf(db: Database, c: Context): Actor {
  if (isWebClient(c)) return { kind: "human", name: getSettings(db).person_name, session: null, onBehalfOf: null };
  const forUser = isOnBehalfOfUser(c.req.header(ON_BEHALF_HEADER));
  return {
    kind: "agent",
    name: statsLabel(c.req.header(AGENT_HEADER)),
    session: statsLabel(c.req.header(SESSION_HEADER)),
    onBehalfOf: forUser ? getSettings(db).person_name : null,
  };
}

// Writes that are not journaled: request stats, snapshots (they have their own
// undo), app settings and the saved filter, which stay out of the undo stack.
export function isJournaled(method: string, path: string): boolean {
  if (isStatsPath(path) || path === "/api/snapshots" || path.startsWith("/api/snapshots/")) return false;
  if (path === "/api/settings") return false;
  return !(method === "PUT" && /^\/api\/boards\/\d+\/filters$/.test(path));
}

export function isStatsPath(path: string): boolean {
  return path === "/api/stats" || path.startsWith("/api/stats/");
}

// A stats header value: trimmed and capped; empty or missing is null.
export function statsLabel(value: string | undefined): string | null {
  const v = value?.trim().slice(0, STATS_LABEL_MAX);
  return v ? v : null;
}
