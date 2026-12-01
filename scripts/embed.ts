// Generates src/assets.ts with the built client inlined as string constants,
// so the server can be compiled into a single self-contained binary.
// Run via `bun scripts/embed.ts` (or as part of `bun run build:client`).

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

const files: [name: string, rel: string][] = [
  ["INDEX_HTML", "public/index.html"],
  ["STYLE_CSS", "public/style.css"],
  ["INDEX_JS", "public/index.js"],
  ["FAVICON_SVG", "public/favicon.svg"],
];

const lines = [
  "// GENERATED FILE — do not edit. Regenerate with `bun scripts/embed.ts`.",
  "",
];

for (const [name, rel] of files) {
  const content = readFileSync(join(root, rel), "utf8");
  lines.push(`export const ${name} = ${JSON.stringify(content)};`);
}

writeFileSync(join(root, "src", "assets.ts"), lines.join("\n") + "\n");
console.log("embedded assets -> src/assets.ts");
