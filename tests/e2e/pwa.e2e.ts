import { expect, test } from "./fixtures";
import { setup, open } from "./helpers";

// The installable app (public/manifest.webmanifest): what Chromium-based
// browsers (Brave, Chrome, Edge) need to offer "Install".

// A PNG's width and height, from its IHDR chunk.
const pngSize = (b: Buffer) => [b.readUInt32BE(16), b.readUInt32BE(20)];

test.describe("installable app", () => {
  test("the manifest is served, valid, and its icons exist at their sizes", async ({ request }) => {
    const r = await request.get("/manifest.webmanifest");
    expect(r.status()).toBe(200);
    expect(r.headers()["content-type"]).toContain("application/manifest+json");
    const m = (await r.json()) as {
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      icons: { src: string; sizes: string; type: string; purpose: string }[];
    };
    expect(m.name).toBe("Evelane");
    expect(m.short_name).toBe("Evelane");
    expect(m.start_url).toBe("/");
    expect(m.scope).toBe("/");
    expect(m.display).toBe("standalone");
    for (const want of [
      { sizes: "192x192", purpose: "any" },
      { sizes: "512x512", purpose: "any" },
      { sizes: "512x512", purpose: "maskable" },
    ]) {
      expect(m.icons.some((i) => i.sizes === want.sizes && i.purpose === want.purpose && i.type === "image/png")).toBe(true);
    }
    for (const icon of m.icons.filter((i) => i.type === "image/png")) {
      const res = await request.get(icon.src);
      expect(res.status(), icon.src).toBe(200);
      expect(res.headers()["content-type"]).toBe("image/png");
      expect(pngSize(await res.body()).join("x")).toBe(icon.sizes);
    }
  });

  // Chromium's own installability check (Page.getInstallabilityErrors) is not
  // used: headless Chromium reports no errors even for a page without a
  // manifest. What is checked is that it loads and parses the manifest.
  test("Chromium loads and parses the manifest under the CSP; no service worker", async ({ page, request }) => {
    const violations: string[] = [];
    page.on("console", (m) => {
      if (/Content Security Policy/i.test(m.text())) violations.push(m.text());
    });
    const f = await setup(request, []);
    const doc = page.waitForResponse((r) => new URL(r.url()).pathname === "/");
    await open(page, f.boardId);
    expect((await doc).headers()["content-security-policy"]).toContain("manifest-src 'self'");
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
    const cdp = await page.context().newCDPSession(page);
    const got = (await cdp.send("Page.getAppManifest")) as {
      errors: unknown[];
      url: string;
      manifest?: { name?: string; display?: string; startUrl?: string; icons?: { url: string; purpose?: string[] }[] };
    };
    expect(got.url).toContain("/manifest.webmanifest");
    expect(got.errors).toEqual([]);
    const origin = new URL(page.url()).origin;
    expect(got.manifest?.name).toBe("Evelane");
    expect(got.manifest?.display).toBe("kStandalone");
    expect(got.manifest?.startUrl).toBe(`${origin}/`);
    expect(got.manifest?.icons?.map((i) => i.url)).toContain(`${origin}/icons/maskable-512.png`);
    expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))).toBe(0);
    expect(violations).toEqual([]);
  });
});
