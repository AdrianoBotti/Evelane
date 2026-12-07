// Response headers that limit what a page of Evelane can do if something
// slips past the escaping in the client: a Content-Security-Policy that runs
// only Evelane's own scripts (and the inline theme script in index.html, by
// its hash), no framing by other sites, no MIME sniffing, no referrer.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { MiddlewareHandler } from "hono";

// The sha256 CSP sources of the inline <script> elements in an HTML page
// (those without src), computed from the page itself so they can't drift.
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const m of html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
    if (/\ssrc\s*=/i.test(m[1] ?? "")) continue;
    hashes.push(`'sha256-${createHash("sha256").update(m[2], "utf8").digest("base64")}'`);
  }
  return hashes;
}

export function contentSecurityPolicy(html: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${inlineScriptHashes(html).join(" ")}`.trim(),
    // Stylesheets only from Evelane; style attributes stay allowed, since the
    // client sets the column and tag colors with them (--col-color, --chip-color).
    // style-src is the fallback for browsers without the -elem/-attr directives
    // (before Firefox 108, Safari 15.4), which would otherwise drop the colors;
    // newer browsers use the two specific directives and block inline <style>.
    "style-src 'self' 'unsafe-inline'",
    "style-src-elem 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self'",
    "connect-src 'self'",
    // The web app manifest (public/manifest.webmanifest), for installing the app.
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

// `html` is the embedded page (the compiled binary); without it the page is
// read from ./public/index.html, as it's served, so an edit while developing
// is picked up.
export function securityHeaders(html?: string): MiddlewareHandler {
  const fixed = html !== undefined ? contentSecurityPolicy(html) : null;
  const noInline = contentSecurityPolicy("");
  return async (c, next) => {
    await next();
    let csp = fixed;
    if (csp === null && !c.res.headers.get("Content-Type")?.startsWith("text/html")) csp = noInline;
    if (csp === null) {
      try {
        csp = contentSecurityPolicy(readFileSync("./public/index.html", "utf8"));
      } catch {
        csp = contentSecurityPolicy("");
      }
    }
    const h = c.res.headers;
    h.set("Content-Security-Policy", csp);
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "no-referrer");
  };
}
