// The Themes view, opened from Settings: the open board's themes, one of
// them active (what the theme button shows on Custom), and Default (the
// built-in light and dark colors with the board's own palette). The sidebar
// stays: picking another board shows its themes.
//
// Three parts side by side: the list of themes (with New theme, which starts
// one from any saved theme), the open theme's colors and palette (the color
// picker opens under the one being changed), and a preview drawn with the
// theme's colors, taking most of the room, with the contrast warnings under
// it. Picking an item in the preview shows which setting paints it and opens
// its picker. Every change is saved as it is applied, and undone like any
// other change of the board; the app itself keeps its colors until the view
// closes (theme.ts), so only the preview shows the edits.
import { COLUMN_SLOTS, PALETTE, PALETTE_SLOTS, PaletteOverrides, PaletteSlot, slotColor } from "../palette";
import {
  BUILT_IN_COLORS,
  THEME_COLOR_KEYS,
  THEME_COLOR_LABELS,
  THEME_NAME_MAX,
  contrastIssues,
  paletteColors,
  parseThemeFile,
  themeFile,
  themeFileName,
  themeSlots,
  themeTokens,
  type ContrastIssue,
  type PaintedColor,
  type Theme,
  type ThemeColorKey,
  type ThemeColors,
} from "../themes";
import { ServerError, api, undoChange, write } from "./api";
import { loadBoard } from "./board";
import { closeColorEditor, openColorEditor, restoreColorEditor } from "./color-editor";
import { $, esc } from "./dom";
import { closeDrawer } from "./drawer/drawer";
import { closePopover } from "./popover";
import { closeOverlaySidebar, overlaySidebarOpen } from "./sidebar";
import { state } from "./state";
import { activeTheme, applyTheme, builtInMode, isCustomChosen, showCustom } from "./theme";
import { showToast } from "./toast";
import type { BoardData } from "./types";

const OK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>';
const WARN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></svg>';

const SLOT_NAME = (slot: PaletteSlot) => slot[0]!.toUpperCase() + slot.slice(1);

export async function openThemesView() {
  if (!state.current) return;
  closePopover({ cancel: true });
  if (state.drawer) await closeDrawer();
  // On a phone the sidebar covers the board: out of the way, like picking a board.
  if (overlaySidebarOpen()) closeOverlaySidebar();
  state.themesFrozen = activeTheme();
  state.themeNew = false;
  state.view = "themes";
  await loadBoard(state.current.board.id);
}

export async function closeThemesView() {
  if (!state.current) return;
  closeColorEditor();
  state.view = "board";
  state.themesFrozen = null;
  state.themeNew = false;
  await loadBoard(state.current.board.id); // applies the board's theme as it is now
}

// Every board's themes, to start a new theme from one of another board.
let othersFor = -1;
async function loadOtherThemes(boardId: number) {
  othersFor = boardId;
  const others = state.boards.filter((b) => b.id !== boardId);
  const all = await Promise.all(others.map((b) => api<BoardData>(`/api/boards/${b.id}?cards=0`).catch(() => null)));
  state.otherThemes = all.filter((d): d is BoardData => d !== null && d.themes.length > 0).map((d) => ({ board: d.board.name, themes: d.themes }));
  if (state.view === "themes" && state.current?.board.id === boardId) renderThemes();
}

// The theme open in the view: the one picked, else the active one, else Default.
function openTheme(data: BoardData): Theme | null {
  const picked = state.themeOpen.get(data.board.id) ?? data.board.theme_id ?? "default";
  return picked === "default" ? null : (data.themes.find((t) => t.id === picked) ?? null);
}

// The colors a board paints with that no palette slot gives: its columns' and
// tags' own, which every theme shows as they are.
function ownColors(data: BoardData): PaintedColor[] {
  const slotColors = new Set(PALETTE_SLOTS.flatMap((s) => [PALETTE[s], slotColor(data.board.palette, s)].map((c) => c.toLowerCase())));
  const out: PaintedColor[] = [];
  for (const col of data.columns) if (!slotColors.has(col.color.toLowerCase())) out.push({ label: `column “${col.title}”`, color: col.color });
  for (const tag of data.tags) if (!tag.archived && !slotColors.has(tag.color.toLowerCase())) out.push({ label: `tag “${tag.name}”`, color: tag.color });
  return out;
}

// The palette slot a stored color is, as the board has it (its own palette
// or the standard one); null for a color picked by hand.
function slotOf(data: BoardData, color: string): PaletteSlot | null {
  const c = color.toLowerCase();
  return PALETTE_SLOTS.find((s) => slotColor(data.board.palette, s).toLowerCase() === c || PALETTE[s] === c) ?? null;
}

// The colors the board uses outside its palette, each with the columns and
// tags that use it.
interface ColorUse {
  label: string;
  url: string; // where to change it
}
function additionalColors(data: BoardData): Map<string, ColorUse[]> {
  const out = new Map<string, ColorUse[]>();
  const slotHexes = new Set(PALETTE_SLOTS.flatMap((s) => [PALETTE[s], slotColor(data.board.palette, s)].map((c) => c.toLowerCase())));
  const use = (color: string, u: ColorUse) => {
    const c = color.toLowerCase();
    if (!slotHexes.has(c)) out.set(c, [...(out.get(c) ?? []), u]);
  };
  for (const col of data.columns) use(col.color, { label: `column “${col.title}”`, url: `/api/boards/${data.board.id}/columns/${encodeURIComponent(col.id)}` });
  for (const tag of data.tags) if (!tag.archived) use(tag.color, { label: `tag “${tag.name}”`, url: `/api/tags/${tag.id}` });
  return out;
}

function dots(colors: ThemeColors): string {
  return `<span class="theme-dots" aria-hidden="true">${(["bg-app", "bg-card", "accent"] as const)
    .map((k) => `<span class="theme-dot" style="background:${colors[k]}"></span>`)
    .join("")}</span>`;
}

// ---------- The preview ----------

// A small board drawn with the theme's tokens and only its palette: every tag
// slot on a chip (named after a board tag of that color, else after the
// slot), and the board's first columns, each with its palette color (a column
// with a color of its own takes a slot in turn). Each part says what paints
// it (data-pick): one of the theme's colors or a palette slot. Picking is a
// shortcut for the mouse and touch: every setting it leads to is also in the
// editor, so the preview stays out of the accessibility tree.
function previewHtml(data: BoardData, colors: ThemeColors, palette: PaletteOverrides): string {
  const tokens = themeTokens(colors);
  const style = Object.entries(tokens)
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
  const tagName = (slot: PaletteSlot) => data.tags.find((t) => !t.archived && slotOf(data, t.color) === slot)?.name ?? SLOT_NAME(slot);
  const chip = (slot: PaletteSlot) =>
    `<span class="card-tag" data-pick="slot:${slot}" style="--chip-color:${slotColor(palette, slot)}">${esc(tagName(slot))}</span>`;
  // Four cards carry the six tag slots between them.
  const CARDS: [string, string, PaletteSlot[]][] = [
    ["A card on this board", "Notes in muted text", ["blue", "green"]],
    ["Another card", "", ["amber"]],
    ["Fix the login page", "Steps to reproduce in the notes", ["purple", "pink"]],
    ["Write the release notes", "", ["red"]],
  ];
  const card = ([title, notes, slots]: [string, string, PaletteSlot[]]) => `<div class="pv-card" data-pick="color:bg-card">
      <div class="pv-card-title" data-pick="color:fg">${title}</div>
      ${notes ? `<div class="pv-card-notes" data-pick="color:fg-muted">${notes}</div>` : ""}
      <div class="pv-tags">${slots.map(chip).join("")}</div>
    </div>`;
  const shown = data.columns.slice(0, 2);
  while (shown.length < 2) shown.push({ title: shown.length ? "Done" : "To Do", color: PALETTE.neutral } as (typeof shown)[number]);
  const column = (title: string, color: string, i: number) => {
    const slot = slotOf(data, color) ?? COLUMN_SLOTS[i % COLUMN_SLOTS.length]!;
    return `
    <div class="pv-column" data-pick="color:bg-column" style="--col-color:${slotColor(palette, slot)}">
      <div class="pv-column-title">
        <span class="pv-dot" data-pick="slot:${slot}"></span>
        <span data-pick="color:fg">${esc(title)}</span>
        <span class="pv-count" data-pick="color:fg-muted">2</span>
      </div>
      ${card(CARDS[i * 2]!)}
      ${card(CARDS[i * 2 + 1]!)}
    </div>`;
  };
  return `
    <div class="theme-preview" data-pick="color:bg-app" style="${style}" aria-hidden="true">
      <div class="pv-head" data-pick="color:line">
        <span class="pv-board" data-pick="color:fg">${esc(data.board.name)}</span>
        <span class="pv-muted" data-pick="color:fg-muted">Archive (3)</span>
        <span class="pv-link" data-pick="color:accent">Accent text</span>
      </div>
      <div class="pv-columns">${shown.map((c, i) => column(c.title, c.color, i)).join("")}</div>
      <div class="pv-actions">
        <span class="pv-button" data-pick="color:line">Button</span>
        <span class="pv-button primary" data-pick="color:accent">Primary</span>
      </div>
    </div>`;
}

// What a pick in the preview says about the part picked.
function pickedText(pick: string, editable: boolean): string {
  const [kind, what] = [pick.slice(0, pick.indexOf(":")), pick.slice(pick.indexOf(":") + 1)];
  if (kind === "color") {
    const label = THEME_COLOR_LABELS[what as ThemeColorKey];
    return editable ? `Painted by ${label}.` : `Painted by ${label}: Default's built-in colors don't change; a new theme can.`;
  }
  return `Painted by ${SLOT_NAME(what as PaletteSlot)} in the palette.`;
}

// ---------- The view ----------

export function renderThemes() {
  const data = state.current;
  if (!data) return;
  if (othersFor !== data.board.id) void loadOtherThemes(data.board.id);
  const main = $("#board-content");
  const board = data.board;
  const theme = state.themeNew ? null : openTheme(data);
  const key = theme ? theme.id : "default";
  const active = board.theme_id ?? null;
  const refocus = focusKey(main);
  const nameDraft = main.querySelector<HTMLInputElement>("#theme-name");
  const keepName = nameDraft && document.activeElement === nameDraft && nameDraft.dataset.theme === String(key) ? nameDraft.value : null;

  const builtIn = BUILT_IN_COLORS[builtInMode()];
  const item = (id: number | "default", name: string, colors: ThemeColors) => {
    const isActive = (id === "default" ? null : id) === active;
    const pressed = !state.themeNew && id === key;
    return `<li><button type="button" class="theme-item" data-theme-open="${id}" aria-pressed="${pressed}">
      ${dots(colors)}<span class="theme-item-name">${esc(name)}</span>${isActive ? `<span class="theme-active">Active</span>` : ""}
    </button></li>`;
  };
  const list = `
    <ul class="themes-list" aria-label="Themes of this board">
      ${item("default", "Default", builtIn)}
      ${data.themes.map((t) => item(t.id, t.name, t.colors)).join("")}
      <li><button type="button" class="theme-item theme-item-new" data-theme-new-open aria-pressed="${state.themeNew}">
        <span class="theme-new-icon" aria-hidden="true">+</span><span class="theme-item-name">New theme</span>
      </button></li>
    </ul>`;

  main.innerHTML = `
    <div class="archive-view themes-view">
      <div class="archive-header">
        <h3 id="themes-heading">Themes <span class="count">${data.themes.length + 1}</span></h3>
      </div>
      <div class="themes-layout${state.themeNew ? " themes-layout-new" : ""}">
        <div class="themes-side">${list}</div>
        ${
          state.themeNew
            ? newThemeHtml(data)
            : editorHtml(data, theme, builtIn) +
              `<section class="theme-picker" aria-labelledby="theme-picker-heading"><h4 id="theme-picker-heading" class="section-label">Color picker</h4><div data-color-host="picker"></div></section>` +
              stageHtml(data, theme, builtIn)
        }
      </div>
    </div>`;

  wire(main, data, theme);
  if (keepName !== null) main.querySelector<HTMLInputElement>("#theme-name")!.value = keepName;
  if (refocus) main.querySelector<HTMLElement>(refocus)?.focus();
  if (!state.themeNew) showSelection(main, data, theme);
}

// New theme: it starts from any saved theme, built in or of any board.
function newThemeHtml(data: BoardData): string {
  const option = (from: string, name: string, colors: ThemeColors, origin: string) =>
    `<li><button type="button" class="theme-source" data-theme-from="${from}" data-theme-from-name="${esc(name)}">
      ${dots(colors)}<span class="theme-item-name">${esc(name)}</span><span class="theme-source-origin">${esc(origin)}</span>
    </button></li>`;
  const group = (label: string, items: string) =>
    items ? `<section class="theme-section" aria-label="${esc(label)}"><h4 class="section-label">${esc(label)}</h4><ul class="theme-sources">${items}</ul></section>` : "";
  return `<div class="theme-new-pick">
      <h4 class="theme-name-fixed">New theme</h4>
      <p class="history-hint">Start from a saved theme: the new one copies its colors and palette, and you change it from there.</p>
      ${group(
        "Built in",
        option("light", "Light", BUILT_IN_COLORS.light, "built-in colors") + option("dark", "Dark", BUILT_IN_COLORS.dark, "built-in colors"),
      )}
      <section class="theme-section" aria-label="From a file">
        <h4 class="section-label">From a file</h4>
        <div class="theme-row">
          <button type="button" data-theme-import>Import a theme file…</button>
          <input type="file" id="theme-import-file" class="visually-hidden" accept=".json,application/json" tabindex="-1" aria-hidden="true" />
        </div>
        <p class="history-hint">A file exported from Evelane, from this or another board.</p>
      </section>
      ${group("This board", data.themes.map((t) => option(String(t.id), t.name, t.colors, "this board")).join(""))}
      ${group(
        "Other boards",
        state.otherThemes.flatMap((o) => o.themes.map((t) => option(String(t.id), t.name, t.colors, `from board “${o.board}”`))).join(""),
      )}
    </div>`;
}

function editorHtml(data: BoardData, theme: Theme | null, builtIn: ThemeColors): string {
  const board = data.board;
  const isActive = (theme?.id ?? null) === (board.theme_id ?? null);
  const colors = theme?.colors ?? builtIn;

  const colorRows = `<section class="theme-section" aria-labelledby="theme-colors-heading">
      <h4 id="theme-colors-heading" class="section-label">Colors</h4>
      <ul class="theme-colors">${THEME_COLOR_KEYS.map((k) => {
        const inner = `<span class="theme-color-swatch" style="background:${colors[k]}"></span>
            <span class="theme-color-name">${esc(THEME_COLOR_LABELS[k])}</span>
            <span class="theme-color-hex">${colors[k]}</span>`;
        return `<li class="theme-color" data-color-host="${k}" data-pick-row="color:${k}">${
          theme
            ? `<button type="button" class="theme-color-button" data-swatch="${k}" data-theme-color="${k}" aria-label="${esc(THEME_COLOR_LABELS[k])}: ${colors[k]}. Change">${inner}</button>`
            : `<span class="theme-color-button theme-color-fixed">${inner}</span>`
        }</li>`;
      }).join("")}</ul>
      ${
        theme
          ? ""
          : `<p class="history-hint">The built-in colors: light or dark as the theme button says (System, Light, Dark). Make a new theme to choose colors of your own.</p>`
      }
    </section>`;

  // The palette: the theme's (its standard and the slots changed from it),
  // or for Default the board's own over the standard colors.
  const slots = theme ? themeSlots(theme) : (board.palette ?? {});
  const standard = (s: PaletteSlot) => (theme ? slotColor(theme.base, s) : PALETTE[s]);
  const changed = PALETTE_SLOTS.filter((s) => (theme ? theme.palette[s] !== undefined : board.palette?.[s] !== undefined));
  const paletteRow = `<section class="theme-section" aria-labelledby="theme-palette-heading">
      <h4 id="theme-palette-heading" class="section-label">Tag and column palette</h4>
      <div class="theme-palette" data-color-host="palette">
        <div class="popover-swatches" role="group" aria-label="Palette">${PALETTE_SLOTS.map((s) => {
          const c = slotColor(slots, s);
          const own = changed.includes(s);
          const name = `${SLOT_NAME(s)}: ${c}${own ? ", changed" : ""}`;
          return `<button type="button" class="swatch${own ? " swatch-changed" : ""}" data-swatch="${s}" data-theme-slot="${s}" data-pick-row="slot:${s}" style="background:${c}" title="${esc(name)}. Change it" aria-label="${esc(name)}. Change it"></button>`;
        }).join("")}</div>
      </div>
      ${
        changed.length
          ? `<ul class="theme-changed">${changed
              .map(
                (s) => `<li>
                  <span class="theme-changed-name">${SLOT_NAME(s)}</span>
                  <span class="theme-changed-pair" aria-hidden="true"><span class="theme-dot" style="background:${standard(s)}"></span>→<span class="theme-dot" style="background:${slotColor(slots, s)}"></span></span>
                  <span class="theme-changed-actions">
                    <button type="button" data-theme-slot-reset="${s}">Reset to ${theme ? "the theme's" : "the"} standard</button>
                    ${theme ? `<button type="button" data-theme-slot-standard="${s}">Make it the standard</button>` : ""}
                  </span>
                </li>`,
              )
              .join("")}</ul>`
          : ""
      }
    </section>`;

  // The colors the board uses that no palette slot gives, and where. Each
  // opens the color picker, under the table: the color applied changes on the
  // board, for every column and tag using it (whatever theme shows).
  const additional = additionalColors(data);
  const additionalRow = additional.size
    ? `<section class="theme-section" aria-labelledby="theme-additional-heading">
        <h4 id="theme-additional-heading" class="section-label">Additional board colors</h4>
        <table class="theme-additional">
          <thead><tr><th scope="col">Color</th><th scope="col">Used by</th></tr></thead>
          <tbody>${[...additional]
            .map(
              ([c, uses]) => `<tr data-pick-row="extra:${c}">
                <td class="col-color"><button type="button" class="theme-color-button" data-swatch="extra-${c}" data-theme-extra="${c}" aria-label="${c}, used by ${esc(uses.map((u) => u.label).join(", "))}. Change it on the board"><span class="theme-color-swatch" style="background:${c}"></span><span class="theme-color-hex">${c}</span></button></td>
                <td>${uses.map((u) => esc(u.label)).join(", ")}</td>
              </tr>`,
            )
            .join("")}</tbody>
        </table>
        <div class="theme-additional-editor" data-color-host="extra"></div>
      </section>`
    : "";

  const status = isActive
    ? `<span class="theme-active-note">Active on this board</span>${
        theme && !isCustomChosen() ? `<button type="button" data-theme-show>Show it on Custom</button>` : ""
      }`
    : `<button type="button" class="primary" data-theme-use>Set active</button>`;
  const statusHint = theme ? "" : `<p class="history-hint">With Default active, the theme button's Custom is skipped on this board.</p>`;

  return `<div class="theme-editor">
      <div class="theme-editor-head">
        ${
          theme
            ? `<label class="visually-hidden" for="theme-name">Theme name</label>
               <input id="theme-name" class="popover-name theme-name" data-theme="${theme.id}" maxlength="${THEME_NAME_MAX}" autocomplete="off" spellcheck="false" value="${esc(theme.name)}" />`
            : `<h4 class="theme-name-fixed">Default</h4>`
        }
        <div class="theme-row">${status}</div>
        ${statusHint}
      </div>
      ${colorRows}
      ${paletteRow}
      ${additionalRow}
      ${
        theme
          ? `<div class="theme-row theme-delete-row"><button type="button" data-theme-export>Export to file</button><button type="button" class="danger" data-theme-delete>Delete theme</button></div>`
          : ""
      }
    </div>`;
}

// The colors and palette the preview draws: the theme's, with the color
// being made in the picker in place of the selected one.
function previewColors(data: BoardData, theme: Theme | null, builtIn: ThemeColors): { colors: ThemeColors; slots: PaletteOverrides } {
  const colors = { ...(theme?.colors ?? builtIn) };
  const slots = { ...(theme ? themeSlots(theme) : (data.board.palette ?? {})) };
  const sel = currentSelection(data, theme);
  if (sel && liveHex) {
    if (sel.pick.startsWith("color:")) colors[sel.pick.slice(6) as ThemeColorKey] = liveHex;
    else if (sel.pick.startsWith("slot:")) slots[sel.pick.slice(5) as PaletteSlot] = liveHex;
  }
  return { colors, slots };
}

function stageHtml(data: BoardData, theme: Theme | null, builtIn: ThemeColors): string {
  const colors = theme?.colors ?? builtIn;
  const slots = theme ? themeSlots(theme) : (data.board.palette ?? {});
  const issues = contrastIssues(colors, [...paletteColors(slots), ...ownColors(data)]);
  const shown = previewColors(data, theme, builtIn);
  return `<div class="theme-stage">
      <section class="theme-preview-box" aria-labelledby="theme-preview-heading">
        <h4 id="theme-preview-heading" class="section-label">Interactive preview</h4>
        ${previewHtml(data, shown.colors, shown.slots)}
        <p class="history-hint pv-picked" aria-live="polite"></p>
      </section>
      ${contrastHtml(issues, theme)}
    </div>`;
}

function contrastHtml(issues: ContrastIssue[], theme: Theme | null): string {
  const canApply = (i: ContrastIssue) => i.suggestion !== undefined && (i.target?.kind === "slot" || (i.target?.kind === "color" && theme !== null));
  const rows = issues
    .map(
      (i, n) => `<tr>
        <td class="col-problem">${esc(i.what)}</td>
        <td class="col-ratio"><span class="theme-ratio-badge">${i.ratio.toFixed(1)}:1</span><span class="theme-ratio">needs ${i.needs}:1</span></td>
        <td class="col-fix">${esc(i.fix)}</td>
        <td class="col-apply">${
          canApply(i)
            ? `<button type="button" class="theme-fix" data-theme-fix="${n}"><span class="theme-dot" style="background:${i.suggestion}" aria-hidden="true"></span>Use ${i.suggestion}</button>`
            : ""
        }</td>
      </tr>`,
    )
    .join("");
  return `<section class="theme-section theme-contrast" aria-labelledby="theme-contrast-heading">
      <h4 id="theme-contrast-heading" class="section-label">Contrast</h4>
      ${
        issues.length
          ? `<p class="theme-contrast-status warn">${WARN_ICON}${issues.length} ${issues.length === 1 ? "problem" : "problems"} below WCAG AA${theme ? "" : ` (in the ${builtInMode()} colors)`}: hard to read.</p>
             <table class="theme-warnings">
               <thead><tr><th scope="col">Problem</th><th scope="col">Contrast</th><th scope="col">Solution</th><th scope="col"><span class="visually-hidden">Apply</span></th></tr></thead>
               <tbody>${rows}</tbody>
             </table>`
          : `<p class="theme-contrast-status ok theme-ok">${OK_ICON}Every pair reads well (WCAG AA).</p>`
      }
    </section>`;
}

// ---------- Selecting and the picker ----------
//
// One thing is selected at a time: a color row, a palette swatch, an
// additional board color, or a part of the preview (which selects the setting
// that paints it). On wide screens the picker stays open in its own column and
// changes what is selected, the preview following live; before anything is
// selected it shows white, inactive. Narrower, it opens under the row it
// changes. Cancel, Escape, another theme, or a press on empty space clears the
// selection; Apply saves and, on wide screens, keeps it.

interface Selection {
  scope: string; // the board and theme it belongs to
  pick: string; // "color:<key>", "slot:<slot>" or "extra:<hex>"
  index: number | null; // the preview part picked, when picked there
}
let selection: Selection | null = null;
let liveHex: string | null = null; // the color being made in the picker
let focusPicker = false; // the next drawing of the picker takes the focus
const widePicker = matchMedia("(min-width: 1500px)");
const IDLE_PICKER = "theme-picker-idle";
const IDLE_COLOR = BUILT_IN_COLORS.light["bg-card"]; // white, until something is selected

const scopeOf = (data: BoardData, theme: Theme | null) => `${data.board.id}-${theme ? theme.id : "default"}`;

function currentSelection(data: BoardData, theme: Theme | null): Selection | null {
  return selection && selection.scope === scopeOf(data, theme) ? selection : null;
}

function select(data: BoardData, theme: Theme | null, pick: string, index: number | null) {
  closeColorEditor();
  selection = { scope: scopeOf(data, theme), pick, index };
  liveHex = null;
  focusPicker = true;
  renderThemes();
}

function clearSelection() {
  if (!selection) return;
  closeColorEditor();
  selection = null;
  liveHex = null;
  renderThemes();
}

// A press on empty space (not on a control, the picker or the preview) clears it.
document.addEventListener("pointerdown", (e) => {
  if (state.view !== "themes" || !selection) return;
  const target = e.target as Element | null;
  if (target?.closest("button, input, select, textarea, a, label, .color-editor, .theme-preview, #popover")) return;
  clearSelection();
});

interface PickTarget {
  title: string;
  color: string;
  editable: boolean;
  host: string; // where the picker opens on narrower screens
  save: (hex: string) => Promise<unknown>;
}

// What a selection changes, and how it is saved.
function pickTarget(data: BoardData, theme: Theme | null, pick: string): PickTarget | null {
  const boardId = data.board.id;
  const colon = pick.indexOf(":");
  const [kind, what] = [pick.slice(0, colon), pick.slice(colon + 1)];
  if (kind === "color") {
    const k = what as ThemeColorKey;
    const label = THEME_COLOR_LABELS[k];
    return {
      title: theme ? `Change ${label}` : `${label}: built in, not changed here`,
      color: (theme?.colors ?? BUILT_IN_COLORS[builtInMode()])[k],
      editable: theme !== null,
      host: `[data-color-host="${k}"]`,
      save: (hex) => change(boardId, `/api/themes/${theme!.id}`, "PATCH", { colors: { [k]: hex } }, "Could not change the color"),
    };
  }
  if (kind === "slot") {
    const slot = what as PaletteSlot;
    const slots = theme ? themeSlots(theme) : (data.board.palette ?? {});
    const changes = theme ? theme.palette : (data.board.palette ?? {});
    return {
      title: `Change ${SLOT_NAME(slot)}`,
      color: slotColor(slots, slot),
      editable: true,
      host: '[data-color-host="palette"]',
      save: (hex) =>
        theme
          ? change(boardId, `/api/themes/${theme.id}`, "PATCH", { palette: { ...changes, [slot]: hex } }, "Could not change the palette")
          : change(boardId, `/api/boards/${boardId}`, "PATCH", { palette: { ...changes, [slot]: hex } }, "Could not change the palette"),
    };
  }
  if (kind === "extra") {
    const uses = additionalColors(data).get(what);
    if (!uses) return null;
    return { title: `Change ${what} on the board`, color: what, editable: true, host: '[data-color-host="extra"]', save: (hex) => recolor(boardId, uses, hex) };
  }
  return null;
}

// The selection drawn after a redraw: marked in the editor and the preview,
// and the picker open on it (or idle).
function showSelection(main: HTMLElement, data: BoardData, theme: Theme | null) {
  const sel = currentSelection(data, theme);
  const target = sel ? pickTarget(data, theme, sel.pick) : null;
  if (sel && !target) selection = null; // what it pointed at is gone
  if (sel && target) {
    main.querySelector(`[data-pick-row="${CSS.escape(sel.pick)}"]`)?.classList.add("theme-highlight");
    if (sel.index !== null) {
      const part = pickParts(main)[sel.index];
      if (part?.dataset.pick === sel.pick) part.classList.add("pv-selected");
      const line = main.querySelector<HTMLElement>(".pv-picked");
      if (line) line.textContent = pickedText(sel.pick, theme !== null);
    }
  }
  const wide = widePicker.matches;
  const host = wide ? main.querySelector<HTMLElement>('[data-color-host="picker"]') : target ? main.querySelector<HTMLElement>(target.host) : null;
  const focus = focusPicker;
  focusPicker = false;
  if (!host) return;
  const editorId = sel && target?.editable ? editorKey(theme ? theme.id : "default", sel.pick) : IDLE_PICKER;
  if (restoreColorEditor(host, editorId)) return;
  if (sel && target?.editable) {
    const opener = sel.pick.startsWith("slot:") ? sel.pick.slice(5) : sel.pick.startsWith("extra:") ? `extra-${sel.pick.slice(6)}` : sel.pick.slice(6);
    openColorEditor(host, editorId, opener, target.title, target.color, (hex) => void target.save(hex), {
      focus,
      onInput: (hex) => {
        liveHex = hex;
        refreshPreview(main, data, theme);
      },
      onClose: (applied) => {
        liveHex = null;
        // Applied on a wide screen: it stays selected, the picker on the new color.
        if (applied && wide) return;
        selection = null;
        renderThemes();
      },
    });
  } else if (wide) {
    openColorEditor(host, IDLE_PICKER, "", target ? target.title : "Select a color to change", target?.color ?? IDLE_COLOR, () => {}, { inactive: true });
  }
}

// The preview drawn again with the color being made, keeping what is marked.
function refreshPreview(main: HTMLElement, data: BoardData, theme: Theme | null) {
  const old = main.querySelector(".theme-preview");
  if (!old) return;
  const { colors, slots } = previewColors(data, theme, BUILT_IN_COLORS[builtInMode()]);
  const tpl = document.createElement("template");
  tpl.innerHTML = previewHtml(data, colors, slots).trim();
  const marked = pickParts(main).findIndex((el) => el.classList.contains("pv-selected"));
  old.replaceWith(tpl.content.firstElementChild!);
  if (marked >= 0) pickParts(main)[marked]?.classList.add("pv-selected");
}

const pickParts = (main: HTMLElement) => [...main.querySelectorAll<HTMLElement>(".theme-preview, .theme-preview [data-pick]")];

const editorKey = (theme: number | "default", what: string) => `theme-${theme}-${what}`;

// The control that had the focus, to give it back after a redraw.
function focusKey(main: HTMLElement): string | null {
  const el = document.activeElement as HTMLElement | null;
  if (!el || !main.contains(el) || el.closest(".color-editor")) return null;
  if (el.id) return `#${CSS.escape(el.id)}`;
  for (const name of el.getAttributeNames()) {
    if (name.startsWith("data-theme")) return `[${name}="${CSS.escape(el.getAttribute(name) ?? "")}"]`;
  }
  return null;
}

function wire(main: HTMLElement, data: BoardData, theme: Theme | null) {
  const boardId = data.board.id;

  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-theme-open]")) {
    b.addEventListener("click", () => {
      const v = b.dataset.themeOpen!;
      closeColorEditor();
      selection = null;
      liveHex = null;
      state.themeNew = false;
      state.themeOpen.set(boardId, v === "default" ? "default" : Number(v));
      renderThemes();
      main.querySelector<HTMLElement>(`[data-theme-open="${CSS.escape(v)}"]`)?.focus();
    });
  }
  main.querySelector("[data-theme-new-open]")?.addEventListener("click", () => {
    closeColorEditor();
    selection = null;
    liveHex = null;
    state.themeNew = true;
    renderThemes();
    main.querySelector<HTMLElement>("[data-theme-new-open]")?.focus();
  });
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-theme-from]")) {
    b.addEventListener("click", () => {
      const from = b.dataset.themeFrom!;
      const sourceName = b.dataset.themeFromName!;
      const id = Number(from);
      const own = data.themes.some((t) => t.id === id);
      const name = Number.isInteger(id) ? (own ? `${sourceName} copy` : sourceName) : "New theme";
      void createTheme(data, { from: Number.isInteger(id) ? id : from }, name);
    });
  }
  const importFile = main.querySelector<HTMLInputElement>("#theme-import-file");
  main.querySelector("[data-theme-import]")?.addEventListener("click", () => importFile?.click());
  importFile?.addEventListener("change", () => {
    const file = importFile.files?.[0];
    importFile.value = ""; // the same file again fires change again
    if (file) void importTheme(data, file);
  });
  if (state.themeNew) return;

  main.querySelector("[data-theme-use]")?.addEventListener("click", () => {
    void change(boardId, `/api/boards/${boardId}`, "PATCH", { theme_id: theme?.id ?? null }, "Could not change the board's theme").then((ok) => {
      // Picking a theme means wanting to see it: the app shows it now, and
      // the button goes to Custom.
      if (!ok) return;
      state.themesFrozen = activeTheme();
      if (theme) showCustom();
      else applyTheme();
      renderThemes();
    });
  });
  main.querySelector("[data-theme-show]")?.addEventListener("click", () => {
    state.themesFrozen = activeTheme();
    showCustom();
    renderThemes();
  });

  if (theme) {
    const name = main.querySelector<HTMLInputElement>("#theme-name")!;
    const commit = () => {
      const next = name.value.trim();
      if (!next || next === theme.name) {
        name.value = theme.name;
        return;
      }
      void change(boardId, `/api/themes/${theme.id}`, "PATCH", { name: next }, "Could not rename the theme").then((ok) => {
        if (!ok) name.value = theme.name;
      });
    };
    name.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        name.value = theme.name;
        name.blur();
      }
    });
    name.addEventListener("blur", commit);

    for (const b of main.querySelectorAll<HTMLButtonElement>("[data-theme-color]")) {
      b.addEventListener("click", () => toggle(`color:${b.dataset.themeColor}`));
    }
    main.querySelector("[data-theme-export]")?.addEventListener("click", () => exportTheme(theme));
    main.querySelector("[data-theme-delete]")?.addEventListener("click", () => {
      void change(boardId, `/api/themes/${theme.id}`, "DELETE", undefined, "Could not delete the theme", `Deleted theme “${theme.name}”`).then((ok) => {
        if (ok) state.themeOpen.delete(boardId);
      });
    });
  }
  // A row's control selects it; pressed again while selected, it lets go.
  function toggle(pick: string) {
    if (currentSelection(data, theme)?.pick === pick) clearSelection();
    else select(data, theme, pick, null);
  }
  const saveColors = (colors: Partial<ThemeColors>) => change(boardId, `/api/themes/${theme!.id}`, "PATCH", { colors }, "Could not change the color");

  // The palette: the theme's changes over its standard, or for Default the board's own.
  const slots = theme ? themeSlots(theme) : (data.board.palette ?? {});
  const changes = theme ? theme.palette : (data.board.palette ?? {});
  const savePalette = (next: PaletteOverrides, base?: PaletteOverrides, toast?: string) =>
    theme
      ? change(boardId, `/api/themes/${theme.id}`, "PATCH", { palette: next, ...(base ? { base } : {}) }, "Could not change the palette", toast)
      : change(boardId, `/api/boards/${boardId}`, "PATCH", { palette: next }, "Could not change the palette", toast);
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-theme-slot]")) {
    b.addEventListener("click", () => toggle(`slot:${b.dataset.themeSlot}`));
  }
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-theme-slot-reset]")) {
    const slot = b.dataset.themeSlotReset as PaletteSlot;
    b.addEventListener("click", () => {
      const { [slot]: _gone, ...rest } = changes;
      void savePalette(rest, undefined, `${SLOT_NAME(slot)} back to the standard`);
    });
  }
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-theme-slot-standard]")) {
    const slot = b.dataset.themeSlotStandard as PaletteSlot;
    b.addEventListener("click", () => {
      if (!theme) return;
      const { [slot]: color, ...rest } = theme.palette;
      void savePalette(rest, { ...theme.base, [slot]: color! }, `${SLOT_NAME(slot)} is the theme's standard now`);
    });
  }

  // Additional board colors: a new color for every column and tag using one.
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-theme-extra]")) {
    b.addEventListener("click", () => toggle(`extra:${b.dataset.themeExtra}`));
  }

  // Contrast fixes: the suggested color, applied where the issue points.
  const colors = theme?.colors ?? BUILT_IN_COLORS[builtInMode()];
  const issues = contrastIssues(colors, [...paletteColors(slots), ...ownColors(data)]);
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-theme-fix]")) {
    const issue = issues[Number(b.dataset.themeFix)];
    b.addEventListener("click", () => {
      if (!issue?.target || !issue.suggestion) return;
      if (issue.target.kind === "color") void saveColors({ [issue.target.key]: issue.suggestion });
      else void savePalette({ ...changes, [issue.target.slot]: issue.suggestion });
    });
  }

  // Picking in the preview: the innermost part that says what paints it
  // (on the box, as live changes draw the preview again).
  main.querySelector(".theme-preview-box")?.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".theme-preview [data-pick], .theme-preview");
    if (!el) return;
    select(data, theme, el.dataset.pick!, pickParts(main).indexOf(el));
    main.querySelector(".theme-highlight")?.scrollIntoView({ block: "nearest" });
  });}

// A write from this view: on success the board is read again (the toast, if
// any, offers Undo); a refusal shows the server's reason. Returns success.
async function change(boardId: number, url: string, method: string, body: unknown, failure: string, toast?: string): Promise<boolean> {
  let id: number | null;
  try {
    id = await write(url, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (!(e instanceof ServerError)) throw e;
    showToast(`${failure}: ${e.message}`);
    return false;
  }
  await loadBoard(boardId);
  if (toast) showToast(toast, undoChange(id, boardId));
  return true;
}

// Every column and tag in `uses` takes `color`: changes to the board's own
// data, each undone like any other (History lists them).
async function recolor(boardId: number, uses: ColorUse[], color: string) {
  closeColorEditor();
  try {
    for (const u of uses) {
      await write(u.url, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ color }) });
    }
  } catch (e) {
    if (!(e instanceof ServerError)) throw e;
    showToast(`Could not change the color: ${e.message}`);
  }
  await loadBoard(boardId);
}

// The theme as a file the browser downloads.
function exportTheme(theme: Theme) {
  const blob = new Blob([JSON.stringify(themeFile(theme), null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = themeFileName(theme.name);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  showToast(`Exported theme “${theme.name}”`);
}

// A theme file loaded as a new theme of the board.
async function importTheme(data: BoardData, file: File) {
  let theme: ReturnType<typeof parseThemeFile>;
  try {
    theme = parseThemeFile(await file.text());
  } catch (e) {
    showToast(`Could not import ${file.name}: ${(e as Error).message}`);
    return;
  }
  await createTheme(data, { from: "dark", colors: theme.colors, base: theme.base, palette: theme.palette }, theme.name);
}

// A new theme, named after `base` with a number if the name is taken; it
// opens in the editor. `body` says what it starts from (POST /api/boards/:id/themes).
async function createTheme(data: BoardData, body: Record<string, unknown>, base: string) {
  const taken = new Set(data.themes.map((t) => t.name.toLowerCase()));
  let name = base.slice(0, THEME_NAME_MAX);
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base.slice(0, THEME_NAME_MAX - 4)} ${n}`;
  try {
    const theme = await api<Theme>(`/api/boards/${data.board.id}/themes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, name }),
    });
    state.themeOpen.set(data.board.id, theme.id);
    state.themeNew = false;
  } catch (e) {
    if (!(e instanceof ServerError)) throw e;
    showToast(`Could not add the theme: ${e.message}`);
  }
  closeColorEditor();
  await loadBoard(data.board.id);
  document.querySelector<HTMLInputElement>("#theme-name")?.focus();
}
