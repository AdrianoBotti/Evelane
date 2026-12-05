# Design rules

Temporary: a working aid for the UI/UX redesign epic, removed when the epic ends (#42). Every rule a machine can check is checked by `src/design.test.ts` in `bun run check`; this file holds the rest.

## Tokens

The tokens are at the top of `public/style.css`, in `:root`. Every other rule uses them, and the test enforces it:

- **Colors** are roles, named by what they paint: `--bg-*` backgrounds, `--fg-*` text, `--fill-*` filled buttons with `--on-fill` text, `--line-*` borders. `--accent` and `--danger` are for rings, borders and tints. Each theme sets every color role; the light theme is the `:root` block inside `@media (prefers-color-scheme: light)`, so the app follows the system setting. Every `--fg-*` must reach 4.5:1 on every `--bg-*`, and `--on-fill` on every `--fill-*`. A new role is checked as soon as it exists.
- **Column and tag colors** are data: the defaults are in `src/palette.ts`, shared by server and client. Each palette color must reach 3:1 against the backgrounds, and the text on its tints (`--tint-bg-*`) 4.5:1, in both themes.
- **Phone layout** starts below 720px (`@media (max-width: 720px)`): the sidebar slides over the board, toolbar actions take their own row, a column takes most of the width. The client uses the same breakpoint (`overlaySidebar` in `src/client/index.ts`); change both together.
- **Sizes** are in rem. The root size scales from 16px at HD (1920×1080, the reference) to 2K (2560×1440), by the smaller side of the screen. Smaller screens keep 16px and reflow instead of shrinking. px is allowed only inside the tokens.
- **Spacing** (`--space-N`, N = px at the reference), **type** (`--text-*`, `--font-*`), **radius** (`--radius-*`), **borders** (`--border-*`), **elevation** (`--elevation-*`) and **motion** (`--duration`, `--ease`) come from the tokens only.

## Rules a test can't check

1. **As few windows as possible.** A window (modal) only to confirm what can't be undone, plus split; both share one layout (title, a line of text, Cancel then the action). Everything else happens in place: rename a column or start a new one inline; pick a color or a tag's actions in a popover anchored to its control (no backdrop, Escape or a press outside closes it). Undoable actions such as archiving don't confirm: the toast offers Undo. No windows inside the drawer.
2. **Every action is reachable by mouse, keyboard and touch.** Nothing only on hover: a control that appears on hover also appears while its item (card, column header, board, tag) has keyboard focus (`:focus-visible`, not mouse focus) and is always shown on touch screens (`@media (hover: none)`). Cards and archive rows take focus; Enter or Space opens them, and Esc gives focus back. Focus shows with one ring, `--focus-ring` on `:focus-visible`, never a per-control style. Esc closes the innermost thing open (a field's edit, the tag picker, a popover, a window, the drawer); Enter confirms (Ctrl+Enter where Enter starts a new line).
3. **One primary button per surface.**
4. **Data is never truncated.** Titles, tag names and column names wrap; long notes may be clamped on the board only where the drawer shows them whole.
5. **Motion is 150 ms** and turns off under `prefers-reduced-motion` (the tokens do this).
6. **Same look and proportions** at HD, 2K and on a standard smartphone (390×844). Mobile must not break; it doesn't get heavy testing.
7. **Look:** fresh, lean, not cold. A light theme that follows the system setting.
8. **New features** found during the redesign go to the Backlog and come after it.

## Known limits

- The root size is in px (16px floor), so it ignores the browser's default font size; page zoom still works.
- The checks cover `style.css`, `index.html` and the client's code. `public/favicon.svg` keeps its own colors, and px in `@media` conditions (breakpoints) is allowed.

Review the result with `bun run screenshots` (every screen and state at the three sizes).
