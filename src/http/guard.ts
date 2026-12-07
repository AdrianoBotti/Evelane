// Keeps other websites out of the API. The server listens on the loopback
// address, but the browser that shows the board also visits other sites, and
// those can send it requests:
// - a write from another site's page: a text/plain POST needs no preflight,
//   so the browser sends it; refused by its Origin and by the content type;
// - DNS rebinding: a site's name re-pointed at 127.0.0.1 makes the page
//   same-origin with the server, so it can read every board; refused because
//   the Host header names that site instead of this server.
// Clients that aren't browsers (curl, agents) send no Origin and pass.
import type { MiddlewareHandler } from "hono";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// A HOST that listens on every address: the server is reachable under any
// name, so the Host header can't be checked.
const WILDCARD = new Set(["0.0.0.0", "::", "[::]"]);
const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Whether a HOST setting listens on the loopback address only, so nothing
// else on the network can reach the server. The API has no authentication:
// any other address lets the whole network read and change every board.
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

// "localhost:4747" -> "localhost", "[::1]:4747" -> "[::1]".
export function hostnameOf(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.split(":")[0];
}

// `host` is the address the server listens on (its HOST setting), accepted
// besides the loopback names.
export function requestGuard(host?: string): MiddlewareHandler {
  const configured = host ? hostnameOf(host.includes(":") && !host.startsWith("[") ? `[${host}]` : host) : null;
  const anyHost = configured !== null && WILDCARD.has(configured);
  return async (c, next) => {
    const hostHeader = c.req.header("Host") ?? new URL(c.req.url).host;
    const hostname = hostnameOf(hostHeader);
    if (!anyHost && !LOOPBACK.has(hostname) && hostname !== configured) {
      return c.text("Unknown Host: open Evelane at http://localhost", 403);
    }
    const method = c.req.method;
    if (!WRITES.has(method)) return next();
    const origin = c.req.header("Origin");
    if (origin !== undefined && !sameHost(origin, hostHeader)) {
      return c.text("Writes from another site are refused", 403);
    }
    if (c.req.path.startsWith("/api/")) {
      const type = c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase();
      if (type !== "application/json" && (await c.req.raw.clone().arrayBuffer()).byteLength > 0) {
        return c.text("Send the body as JSON, with Content-Type: application/json", 415);
      }
    }
    return next();
  };
}

function sameHost(origin: string, host: string): boolean {
  try {
    return new URL(origin).host === host.trim().toLowerCase();
  } catch {
    return false; // "null" (a sandboxed frame, a file) or garbage
  }
}
