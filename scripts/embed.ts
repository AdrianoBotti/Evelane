// Generates src/assets.ts: every file in public/ (the built client included),
// keyed by the path it is served at, so the server can be compiled into a
// single self-contained binary. Text files are inlined as strings, the rest
// as base64. A file with an extension missing from TYPES stops the build, so
// nothing ships with a wrong Content-Type.
// Run via `bun scripts/embed.ts` (or as part of `bun run build:client`).

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, sep } from "node:path";

const root = join(import.meta.dir, "..");
const publicDir = join(root, "public");

const TYPES: Record<string, { type: string; text: boolean }> = {
  ".html": { type: "text/html; charset=utf-8", text: true },
  ".css": { type: "text/css; charset=utf-8", text: true },
  ".js": { type: "application/javascript; charset=utf-8", text: true },
  ".svg": { type: "image/svg+xml; charset=utf-8", text: true },
  ".webmanifest": { type: "application/manifest+json; charset=utf-8", text: true },
  ".png": { type: "image/png", text: false },
  ".ico": { type: "image/x-icon", text: false },
};

const files = readdirSync(publicDir, { recursive: true })
  .map(String)
  .filter((rel) => !rel.split(sep).some((part) => part.startsWith(".")))
  .filter((rel) => statSync(join(publicDir, rel)).isFile())
  .sort();

const lines = [
  "// GENERATED FILE — do not edit. Regenerate with `bun scripts/embed.ts`.",
  "",
  "const bin = (b64: string) => new Uint8Array(Buffer.from(b64, \"base64\"));",
  "",
  "// The files of public/, by the path they are served at.",
  "export const ASSETS: Record<string, { type: string; body: string | Uint8Array }> = {",
];

for (const rel of files) {
  const kind = TYPES[extname(rel).toLowerCase()];
  if (!kind) throw new Error(`public/${rel}: no Content-Type known for "${extname(rel)}"; add it to TYPES in scripts/embed.ts`);
  const path = "/" + rel.split(sep).join("/");
  const content = readFileSync(join(publicDir, rel));
  const body = kind.text ? JSON.stringify(content.toString("utf8")) : `bin(${JSON.stringify(content.toString("base64"))})`;
  lines.push(`  ${JSON.stringify(path)}: { type: ${JSON.stringify(kind.type)}, body: ${body} },`);
}
lines.push("};");

writeFileSync(join(root, "src", "assets.ts"), lines.join("\n") + "\n");
console.log(`embedded ${files.length} files -> src/assets.ts`);
