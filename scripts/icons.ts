// Renders the app icons for the web app manifest (public/manifest.webmanifest)
// from public/favicon.svg, with the Chromium Playwright already uses for the
// e2e suite, so no image library is needed. The PNGs are committed: run this
// again (`bun run icons`) only after changing the SVG.
//
//   public/icons/icon-192.png, icon-512.png   the mark as drawn, corners transparent
//   public/icons/maskable-512.png             full-bleed background, the mark inside
//                                             the safe zone (the middle 80%), for
//                                             systems that crop icons to a shape
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const root = join(import.meta.dir, "..");
const svg = readFileSync(join(root, "public", "favicon.svg"), "utf8");
// The mark's own background (its first <rect>), for the maskable icon's bleed.
const background = /<rect[^>]*fill="(#[0-9a-fA-F]{3,8})"/.exec(svg)?.[1];
if (!background) throw new Error("favicon.svg: no background <rect> fill found");
const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

const icons = [
  { file: "icon-192.png", size: 192, maskable: false },
  { file: "icon-512.png", size: 512, maskable: false },
  { file: "maskable-512.png", size: 512, maskable: true },
];

const browser = await chromium.launch();
try {
  for (const { file, size, maskable } of icons) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    const inner = maskable ? Math.round(size * 0.8) : size;
    await page.setContent(
      `<html><body style="margin:0;width:${size}px;height:${size}px;display:grid;place-items:center;background:${maskable ? background : "transparent"}">` +
        `<img src="${dataUrl}" width="${inner}" height="${inner}"></body></html>`,
    );
    await page.screenshot({ path: join(root, "public", "icons", file), omitBackground: !maskable });
    await page.close();
    console.log(`public/icons/${file}`);
  }
} finally {
  await browser.close();
}
