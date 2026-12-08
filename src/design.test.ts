import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { COLUMN_PALETTE, mutedTextReads } from "./palette";
import { BUILT_IN_COLORS, THEME_COLOR_KEYS, TINT_CARD, TINT_CHIP, contrast as hexContrast, themeTokens } from "./themes";

// The design rules that a machine can check. The stylesheet's tokens live in
// :root (dark theme, sizes, type, ...) and in the light theme block; every
// other rule must use them. agents/ui-reviewer.md holds the rules this file
// can't check.

const root = join(import.meta.dir, "..");
const css = await Bun.file(join(root, "public", "style.css")).text();
const html = await Bun.file(join(root, "public", "index.html")).text();

// The light theme's colors: a block of its own, on the attribute the page sets
// from the theme button or, by default, the system setting.
const LIGHT_SELECTOR = ':root[data-theme="light"]';

// ---------- A small CSS reader ----------

interface Decl {
  prop: string;
  value: string;
  line: number;
  selector: string; // the rule's selector
  atRules: string[]; // enclosing @media, @keyframes, ... outermost first
}

function parseCss(src: string): Decl[] {
  // Blank out comments, keeping newlines so line numbers stay right.
  const text = src.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
  const decls: Decl[] = [];
  const stack: string[] = [];
  let buf = "";
  let bufLine = 1;
  let line = 1;
  const flushDecl = () => {
    const s = buf.trim();
    buf = "";
    if (!s) return;
    const i = s.indexOf(":");
    if (i < 0) throw new Error(`style.css:${bufLine}: cannot read "${s}"`);
    const selector = stack[stack.length - 1] ?? "";
    decls.push({
      prop: s.slice(0, i).trim(),
      value: s.slice(i + 1).trim(),
      line: bufLine,
      selector,
      atRules: stack.filter((x) => x.startsWith("@")),
    });
  };
  for (const ch of text) {
    if (ch === "{") {
      stack.push(buf.trim().replace(/\s+/g, " "));
      buf = "";
    } else if (ch === "}") {
      flushDecl();
      stack.pop();
    } else if (ch === ";") {
      flushDecl();
    } else {
      if (!buf.trim() && ch.trim()) bufLine = line;
      buf += ch;
    }
    if (ch === "\n") line++;
  }
  return decls;
}

const decls = parseCss(css);
const at = (d: Decl) => `style.css:${d.line} (${d.selector} { ${d.prop}: ${d.value} })`;

const isDarkTokens = (d: Decl) => d.selector === ":root" && d.atRules.length === 0;
const isLightTokens = (d: Decl) =>
  d.selector === LIGHT_SELECTOR && d.atRules.length === 0;
const isReducedMotion = (d: Decl) =>
  d.selector === ":root" && d.atRules.some((a) => /prefers-reduced-motion:\s*reduce/.test(a));
const isTokenBlock = (d: Decl) => isDarkTokens(d) || isLightTokens(d) || isReducedMotion(d);

const darkTokens = new Map(decls.filter((d) => isDarkTokens(d) && d.prop.startsWith("--")).map((d) => [d.prop, d.value]));
const lightTokens = new Map(decls.filter((d) => isLightTokens(d) && d.prop.startsWith("--")).map((d) => [d.prop, d.value]));
const styles = decls.filter((d) => !isTokenBlock(d));

// ---------- Colors ----------

type RGBA = [number, number, number, number]; // 0-255, alpha 0-1

function splitArgs(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function parseColor(value: string, tokens: Map<string, string>, depth = 0): RGBA | null {
  const v = value.trim();
  if (depth > 20) return null;
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (m) {
    const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(1) as RGBA;
  }
  m = /^rgba?\((.*)\)$/i.exec(v);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.some(Number.isNaN)) return null;
    return [parts[0], parts[1], parts[2], parts[3] ?? 1];
  }
  if (v === "transparent") return [0, 0, 0, 0];
  m = /^var\((--[\w-]+)\)$/.exec(v);
  if (m) {
    const t = tokens.get(m[1]);
    return t === undefined ? null : parseColor(t, tokens, depth + 1);
  }
  m = /^color-mix\(in srgb,(.*)\)$/i.exec(v);
  if (m) {
    const [a, b] = splitArgs(m[1]);
    if (!a || !b) return null;
    const pa = /^(.*?)\s+([\d.]+)%$/.exec(a);
    const pb = /^(.*?)\s+([\d.]+)%$/.exec(b);
    const ca = parseColor(pa ? pa[1] : a, tokens, depth + 1);
    const cb = parseColor(pb ? pb[1] : b, tokens, depth + 1);
    if (!ca || !cb) return null;
    const wa = pa ? Number(pa[2]) / 100 : pb ? 1 - Number(pb[2]) / 100 : 0.5;
    return mix(ca, cb, wa);
  }
  return null;
}

// color-mix in srgb: premultiplied by alpha, as browsers do.
function mix(a: RGBA, b: RGBA, wa: number): RGBA {
  const wb = 1 - wa;
  const alpha = a[3] * wa + b[3] * wb;
  if (alpha === 0) return [0, 0, 0, 0];
  const ch = (i: number) => (a[i] * a[3] * wa + b[i] * b[3] * wb) / alpha;
  return [ch(0), ch(1), ch(2), alpha];
}

// A color with alpha, painted over an opaque one.
function over(top: RGBA, bottom: RGBA): RGBA {
  const a = top[3];
  return [0, 1, 2].map((i) => top[i] * a + bottom[i] * (1 - a)).concat(1) as RGBA;
}

function luminance([r, g, b]: RGBA): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: RGBA, b: RGBA): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const hex = (c: RGBA) => "#" + c.slice(0, 3).map((x) => Math.round(x).toString(16).padStart(2, "0")).join("");

// ---------- Themes ----------

interface Theme {
  name: string;
  tokens: Map<string, string>; // the dark tokens with the theme's own on top
}
const themes: Theme[] = [
  { name: "dark", tokens: darkTokens },
  { name: "light", tokens: new Map([...darkTokens, ...lightTokens]) },
];

const isColorToken = (name: string, tokens: Map<string, string>) => parseColor(`var(${name})`, tokens) !== null;
const darkColorTokens = [...darkTokens.keys()].filter((n) => isColorToken(n, darkTokens));
const named = (prefix: string) => darkColorTokens.filter((n) => n.startsWith(prefix));

function color(theme: Theme, name: string): RGBA {
  const c = parseColor(`var(${name})`, theme.tokens);
  if (!c) throw new Error(`${theme.name}: ${name} is not a color`);
  return c;
}

// ---------- Tokens ----------

describe("design tokens", () => {
  test("the token blocks exist", () => {
    expect(darkTokens.size).toBeGreaterThan(0);
    expect(lightTokens.size).toBeGreaterThan(0);
  });

  test("the light theme sets every color token, and only colors", () => {
    expect([...lightTokens.keys()].sort()).toEqual([...darkColorTokens].sort());
  });

  test("colors are only set by the themes", () => {
    // Size, type, ... tokens are shared; a color in them would skip the light theme.
    const sharedColors = [...darkTokens.keys()].filter(
      (n) => isColorToken(n, darkTokens) && !lightTokens.has(n),
    );
    expect(sharedColors).toEqual([]);
  });

  test("reduced motion turns every duration off", () => {
    const durations = [...darkTokens.keys()].filter((n) => n.startsWith("--duration"));
    expect(durations.length).toBeGreaterThan(0);
    const reduced = new Map(decls.filter(isReducedMotion).map((d) => [d.prop, d.value]));
    for (const d of durations) expect(`${d}: ${reduced.get(d)}`).toBe(`${d}: 0ms`);
  });

  test("the root size scales between HD and 2K", () => {
    const rule = decls.find((d) => d.selector === "html" && d.prop === "font-size");
    expect(rule?.value).toBe("var(--root-size)");
    expect(darkTokens.get("--root-size")).toMatch(/^clamp\(/);
  });

  test("every var() is defined, and every token is used", () => {
    const defined = new Set(decls.filter((d) => d.prop.startsWith("--")).map((d) => d.prop));
    // Set by the client on elements, from data.
    for (const runtime of ["--col-color", "--chip-color", "--col-share", "--col-count"]) defined.add(runtime);
    const undefinedRefs: string[] = [];
    const used = new Set<string>();
    for (const d of decls) {
      for (const m of d.value.matchAll(/var\((--[\w-]+)/g)) {
        used.add(m[1]);
        if (!defined.has(m[1])) undefinedRefs.push(`${at(d)}: ${m[1]}`);
      }
    }
    expect(undefinedRefs).toEqual([]);
    const unused = [...darkTokens.keys()].filter((n) => !used.has(n));
    expect(unused).toEqual([]);
  });
});

// ---------- Rules outside the tokens ----------

// Words allowed in a color-bearing property besides var(): keywords, not colors.
const NON_COLOR_WORDS = new Set([
  "var", "calc", "color-mix", "in", "srgb", "transparent", "currentcolor", "inherit", "initial", "unset",
  "none", "solid", "dashed", "dotted", "inset", "padding-box", "border-box", "content-box", "auto",
  "thin", "line-through", "underline",
]);
const COLOR_PROPS = /^(color|background(-color)?|border(-(top|right|bottom|left))?(-color)?|outline(-color)?|box-shadow|caret-color|scrollbar-color|text-decoration(-color)?|fill|stroke|accent-color|-webkit-text-fill-color|-webkit-box-shadow|--[\w-]+)$/;

describe("styles use the tokens", () => {
  test("no raw colors", () => {
    const bad: string[] = [];
    for (const d of styles.map((d) => ({ ...d, value: d.value.replace(/\s*!important$/, "") }))) {
      if (/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/i.test(d.value)) bad.push(at(d));
      else if (COLOR_PROPS.test(d.prop)) {
        const words = d.value.replace(/var\([^)]*\)/g, " ").match(/[a-z][a-z-]*/gi) ?? [];
        if (words.some((w) => !NON_COLOR_WORDS.has(w.toLowerCase()))) bad.push(at(d));
      }
    }
    expect(bad).toEqual([]);
  });

  test("no px or other absolute units: rem, em, %, vw/vh, fr", () => {
    const bad = styles.filter((d) => /\d(px|pt|pc|cm|mm|in|q)\b/i.test(d.value)).map(at);
    expect(bad).toEqual([]);
  });

  const onlyTokens = (props: RegExp, token: RegExp, allowed: RegExp) => () => {
    const bad: string[] = [];
    for (const d of styles) {
      if (!props.test(d.prop)) continue;
      // Each term is a token, an allowed keyword, or calc() over tokens.
      const terms = d.value.replace(/calc\(((?:[^()]|\([^()]*\))*)\)/g, (_, inner: string) =>
        inner.replace(/(^|\s)([-+*/]|-?\d+(\.\d+)?)(?=\s|$)/g, " ").trim().replace(/\s+/g, "§"),
      ).split(/\s+/);
      for (const term of terms) {
        const parts = term.split("§");
        if (!parts.every((p) => token.test(p) || allowed.test(p))) bad.push(at(d));
      }
    }
    expect([...new Set(bad)]).toEqual([]);
  };

  test("spacing comes from the --space tokens",
    onlyTokens(/^(padding|margin)(-(top|right|bottom|left|inline|block))?$|^(row-|column-)?gap$/,
      /^var\(--space-\d+\)$/, /^(0|auto)$/));

  test("radii come from the --radius tokens",
    onlyTokens(/^border(-(top|bottom)-(left|right))?-radius$/, /^var\(--radius(-[\w]+)?\)$/, /^(0|50%)$/));

  test("font sizes come from the --text tokens",
    onlyTokens(/^font-size$/, /^var\(--(text-[\w]+|root-size)\)$/, /^inherit$/));

  test("the font shorthand and families come from the tokens", () => {
    const bad = styles
      .filter((d) => (d.prop === "font" && d.value !== "inherit" && !/var\(--font-/.test(d.value)) ||
        (d.prop === "font-family" && !/^var\(--font-[\w-]+\)$/.test(d.value)))
      .map(at);
    expect(bad).toEqual([]);
  });

  test("palette tints come from the --tint tokens", () => {
    const bad = styles.filter((d) => /color-mix\(.*\d%/.test(d.value)).map(at);
    expect(bad).toEqual([]);
  });

  test("durations come from the --duration tokens", () => {
    const bad = styles
      .filter((d) => /^(transition|animation)(-duration)?$/.test(d.prop) && /\b\d*\.?\d+m?s\b/.test(d.value))
      .map(at);
    expect(bad).toEqual([]);
  });

  test("shadows come from the tokens", () => {
    // A shadow is a token (elevation, mostly), or a hard ring (0 0 0 <width>), a border.
    const bad = styles
      .map((d) => ({ ...d, value: d.value.replace(/\s*!important$/, "") }))
      .filter((d) => /box-shadow$/.test(d.prop) && !/^(none|var\(--[\w-]+\))$/.test(d.value))
      .filter((d) => !/^(inset\s+)?0 0 0 var\(--border-[\w]+\) var\(--[\w-]+\)( inset)?$/.test(d.value))
      .map(at);
    expect(bad).toEqual([]);
  });

  test("the page's head script and the client read the theme from the same key", () => {
    const client = readFileSync(join(root, "src", "client", "theme.ts"), "utf8");
    const key = client.match(/const PREF_THEME = "([^"]+)"/)?.[1];
    expect(key).toBeTruthy();
    expect(html).toContain(`localStorage.getItem("${key}")`);
  });

  test("the page and the client carry no colors or inline styles of their own", () => {
    expect(html.match(/#[0-9a-f]{3,8}\b|style="/gi) ?? []).toEqual([]);
    const clientDir = join(root, "src", "client");
    for (const f of readdirSync(clientDir, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"))) {
      const src = readFileSync(join(clientDir, f), "utf8");
      expect(`${f}: ${src.match(/["'`]#[0-9a-f]{3}([0-9a-f]{3})?["'`]/gi) ?? []}`).toBe(`${f}: `);
    }
  });
});

// ---------- Custom themes (src/themes.ts) ----------

describe("custom themes", () => {
  test.each(themes)("a new theme starts from the $name theme's colors", (theme) => {
    for (const key of THEME_COLOR_KEYS) {
      expect([key, BUILT_IN_COLORS[theme.name as "light" | "dark"][key]]).toEqual([key, theme.tokens.get(`--${key}`)!]);
    }
  });

  test("the tints the contrast warnings use are the stylesheet's", () => {
    expect(darkTokens.get("--tint-bg-card")).toBe(`${TINT_CARD * 100}%`);
    expect(darkTokens.get("--tint-bg-chip")).toBe(`${TINT_CHIP * 100}%`);
  });

  test("a theme sets every color token a theme changes", () => {
    // The light block overrides each themed color; a custom theme sets the same
    // ones, except those the stylesheet derives from them itself.
    const themed = [...lightTokens.keys()].filter((n) => n !== "--bg-state-selected").sort();
    const set = Object.keys(themeTokens(BUILT_IN_COLORS.dark)).filter((n) => n.startsWith("--")).sort();
    expect(set).toEqual(themed);
  });

  test.each(["light", "dark"] as const)("the colors derived from the %s theme's read", (name) => {
    const t = themeTokens(BUILT_IN_COLORS[name]);
    expect(t["color-scheme"]).toBe(name);
    const bad: string[] = [];
    for (const bg of Object.keys(t).filter((k) => k.startsWith("--bg-"))) {
      for (const fg of ["--fg", "--fg-muted", "--fg-accent", "--fg-danger", "--fg-ok"]) {
        const c = hexContrast(t[fg]!, t[bg]!);
        if (c < TEXT) bad.push(`${fg} on ${bg}: ${c.toFixed(2)}`);
      }
    }
    for (const fill of ["--fill-accent", "--fill-accent-hover"]) {
      const c = hexContrast(t["--on-fill"]!, t[fill]!);
      if (c < TEXT) bad.push(`--on-fill on ${fill}: ${c.toFixed(2)}`);
    }
    expect(bad).toEqual([]);
  });
});

// ---------- Contrast (WCAG 2.2 AA) ----------

const TEXT = 4.5; // normal text
const GRAPHIC = 3; // UI parts and graphics, such as a column's color dot

describe.each(themes)("contrast, $name theme", (theme) => {
  const bgs = named("--bg-");
  const fgs = named("--fg");

  test("the roles exist", () => {
    expect(bgs.length).toBeGreaterThan(0);
    expect(fgs.length).toBeGreaterThan(0);
    expect(named("--fill-").length).toBeGreaterThan(0);
  });

  test("every text color on every background", () => {
    const bad: string[] = [];
    for (const bg of bgs) {
      const b = color(theme, bg);
      for (const fg of fgs) {
        const c = contrast(over(color(theme, fg), b), b);
        if (c < TEXT) bad.push(`${fg} on ${bg}: ${c.toFixed(2)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  test("text on filled buttons", () => {
    const bad: string[] = [];
    for (const fill of named("--fill-")) {
      const c = contrast(color(theme, "--on-fill"), color(theme, fill));
      if (c < TEXT) bad.push(`--on-fill on ${fill}: ${c.toFixed(2)}`);
    }
    expect(bad).toEqual([]);
  });

  test("palette colors stand out from every background", () => {
    const bad: string[] = [];
    for (const p of COLUMN_PALETTE) {
      const pc = parseColor(p, theme.tokens)!;
      for (const bg of bgs.filter((n) => !n.startsWith("--bg-state-"))) {
        const c = contrast(pc, color(theme, bg));
        if (c < GRAPHIC) bad.push(`${p} on ${bg}: ${c.toFixed(2)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  test("tinted surfaces use only the text colors checked on tints", () => {
    const tinted = /\.(card|card-title|card-notes|card-id|card-tag|count|tag-chip|tag-name|tag-count)(?![\w-])/;
    const bad = styles
      .filter((d) => d.prop === "color" && tinted.test(d.selector.split(",").pop()!.trim().split(" ").pop()!))
      .filter((d) => !/^(var\(--fg(-muted)?\)|inherit)$/.test(d.value))
      .filter((d) => !/(delete|archive)/.test(d.selector)) // icons: graphics, not text
      .map(at);
    expect(bad).toEqual([]);
  });

  test("text on palette tints", () => {
    // Cards and chips are tinted with their column's or tag's color; a chip
    // sits on a card, so the tints add up. Check every step of the stack.
    // A card is tinted with its column's color and carries text and muted text;
    // a chip is tinted with its tag's color and carries text, on a card (tag on
    // card) or on a column (count). Any column color meets any tag color.
    const declared = [...theme.tokens.keys()].filter((n) => n.startsWith("--tint-bg-")).sort();
    expect(declared).toEqual(["--tint-bg-card", "--tint-bg-chip"]);
    const pct = (n: string) => Number(theme.tokens.get(n)!.replace("%", "")) / 100;
    const [cardT, chipT] = [pct("--tint-bg-card"), pct("--tint-bg-chip")];
    // Selection states (--bg-state-*) never hold cards.
    const bases = bgs.filter((n) => !n.startsWith("--bg-state-"));
    const bad: string[] = [];
    const check = (fg: string, surface: RGBA, what: string) => {
      const c = contrast(color(theme, fg), surface);
      if (c < TEXT) bad.push(`${fg} on ${what} (${hex(surface)}): ${c.toFixed(2)}`);
    };
    for (const bg of bases) {
      const base = color(theme, bg);
      for (const col of COLUMN_PALETTE) {
        const card = mix(parseColor(col, theme.tokens)!, base, cardT);
        for (const fg of ["--fg", "--fg-muted"]) check(fg, card, `card ${col} over ${bg}`);
        // A count on a column, and a tag chip (name and muted count) on any background.
        const chip = mix(parseColor(col, theme.tokens)!, base, chipT);
        check("--fg", chip, `count or chip ${col} over ${bg}`);
        check("--fg-muted", chip, `chip count ${col} over ${bg}`);
        for (const tag of COLUMN_PALETTE) {
          check("--fg", mix(parseColor(tag, theme.tokens)!, card, chipT), `chip ${tag} on card ${col} over ${bg}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test("text on the tint of any color a board picks", () => {
    // A board's palette and an item's own color can be anything. The main text
    // reads on any tint; muted text (a tag chip's count) only where
    // mutedTextReads says so, and the chip shows its count in --fg otherwise.
    const steps = [0, 24, 48, 72, 96, 120, 144, 168, 192, 216, 240, 255];
    const any = steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join(""))));
    const pct = (n: string) => Number(theme.tokens.get(n)!.replace("%", "")) / 100;
    const [cardT, chipT] = [pct("--tint-bg-card"), pct("--tint-bg-chip")];
    const bad: string[] = [];
    const check = (fg: string, surface: RGBA, what: string) => {
      const c = contrast(color(theme, fg), surface);
      if (c < TEXT) bad.push(`${fg} on ${what} (${hex(surface)}): ${c.toFixed(2)}`);
    };
    for (const bg of bgs.filter((n) => !n.startsWith("--bg-state-"))) {
      const base = color(theme, bg);
      for (const hexColor of any) {
        const c = parseColor(hexColor, theme.tokens)!;
        const card = mix(c, base, cardT);
        for (const fg of ["--fg", "--fg-muted"]) check(fg, card, `card ${hexColor} over ${bg}`);
        const chip = mix(c, base, chipT);
        check("--fg", chip, `chip ${hexColor} over ${bg}`);
        const reads = mutedTextReads(hexColor)[theme.name as "dark" | "light"];
        check(reads ? "--fg-muted" : "--fg", chip, `chip count ${hexColor} over ${bg}`);
        // A tag chip on a card of any column color: the default ones, or this one.
        check("--fg", mix(c, mix(c, base, cardT), chipT), `chip ${hexColor} on card ${hexColor} over ${bg}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
