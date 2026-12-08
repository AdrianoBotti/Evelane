import { describe, expect, test } from "bun:test";
import { BUILT_IN_COLORS, contrast, contrastIssues, paletteColors, parseThemeFile, themeFile, themeFileName, themeMode, themeTokens } from "./themes";

describe("theme contrast warnings", () => {
  test("the built-in colors with the standard palette read well", () => {
    for (const mode of ["light", "dark"] as const) {
      expect(contrastIssues(BUILT_IN_COLORS[mode], paletteColors({}))).toEqual([]);
    }
  });

  test("a faint text color is one issue naming every background, not again on every tint, with a fix that reads", () => {
    const colors = { ...BUILT_IN_COLORS.light, "fg-muted": "#cccccc" };
    const issues = contrastIssues(colors, paletteColors({}));
    expect(issues.map((i) => i.what)).toEqual(["Muted text on Page background, Column and Card"]);
    const [muted] = issues;
    expect(muted).toMatchObject({ target: { kind: "color", key: "fg-muted" }, fix: expect.stringContaining("Make Muted text darker") });
    for (const bg of [colors["bg-app"], colors["bg-column"], colors["bg-card"]]) expect(contrast(muted!.suggestion!, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastIssues({ ...colors, "fg-muted": muted!.suggestion! }, paletteColors({}))).toEqual([]);
  });

  test("a palette color that vanishes on the backgrounds, and a column's own color", () => {
    const issues = contrastIssues(BUILT_IN_COLORS.dark, [...paletteColors({ blue: "#20202a" }), { label: "column “Done”", color: "#1a1a1f" }]);
    const blue = issues.find((i) => i.what === "Blue on Column and Card");
    expect(blue).toMatchObject({ needs: 3, target: { kind: "slot", slot: "blue" }, fix: expect.stringContaining("Make Blue lighter in the palette") });
    const done = issues.find((i) => i.what.startsWith("column “Done” on"));
    expect(done).toMatchObject({ target: undefined, fix: expect.stringContaining("the column's color, on the board") });
  });

  test("light or dark follows the page background; button text picks what reads on the accent", () => {
    expect(themeMode(BUILT_IN_COLORS.light)).toBe("light");
    expect(themeMode({ ...BUILT_IN_COLORS.light, "bg-app": "#202020" })).toBe("dark");
    expect(themeTokens({ ...BUILT_IN_COLORS.dark, accent: "#f0e060" })["--on-fill"]).toBe("#000000");
    expect(themeTokens(BUILT_IN_COLORS.dark)["--on-fill"]).toBe("#ffffff");
  });
});

describe("theme files", () => {
  const theme = { name: "Sea", colors: BUILT_IN_COLORS.light, base: { blue: "#112233" }, palette: { red: "#aabbcc" } };

  test("a theme reads back from its file", () => {
    expect(parseThemeFile(JSON.stringify(themeFile(theme)))).toEqual(theme);
  });

  test("anything else is refused, saying why", () => {
    expect(() => parseThemeFile("not json")).toThrow("It isn't an Evelane theme file");
    expect(() => parseThemeFile(JSON.stringify({ name: "x" }))).toThrow("It isn't an Evelane theme file");
    const file = themeFile(theme);
    expect(() => parseThemeFile(JSON.stringify({ ...file, version: 2 }))).toThrow("newer Evelane");
    expect(() => parseThemeFile(JSON.stringify({ ...file, name: " " }))).toThrow("no name");
    expect(() => parseThemeFile(JSON.stringify({ ...file, colors: [] }))).toThrow("no colors");
    expect(() => parseThemeFile(JSON.stringify({ ...file, colors: { ...file.colors, fg: "red" } }))).toThrow("colors.fg");
    expect(() => parseThemeFile(JSON.stringify({ ...file, palette: { nope: "#000000" } }))).toThrow('unknown color "nope"');
  });

  test("the file name drops characters file systems refuse", () => {
    expect(themeFileName('My/theme: "dark"')).toBe("My theme dark.evelane-theme.json");
    expect(themeFileName("???")).toBe("theme.evelane-theme.json");
  });
});
