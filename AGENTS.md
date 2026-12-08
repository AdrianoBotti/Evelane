# Evelane

Self-hosted Kanban board: one board per project, per-board columns, cards with tags, single binary. Bun + Hono + SQLite backend, vanilla TypeScript frontend. Evelane tracks its own development on its board named **Evelane** (currently id 6).

<!-- evelane:board-workflow {"board":"Evelane","backlog":"Backlog","todo":"To Do","doing":"In Progress","done":"Done"} -->
## Board workflow

How this project tracks its work on its Evelane board. This section is generated from Evelane's board workflow template, between its markers: regenerate it rather than editing it here, and keep project-specific rules outside it. The `evelane` skill carries a minimal copy of it as the default for projects without their own rules.

### Board tracking

Track work on the project's board using the `evelane` skill. This project's board is **Evelane**: find it with `GET /api/boards?name=Evelane`.

Each fact lives where it cannot go missing: where a card stands, decisions included, is its column (every card is in exactly one); who decided is the log (the server writes it); classification is tags, under the rules in **Tags**. The conversation happens in chat; the board is the durable record.

| Column | Means |
|---|---|
| **Backlog** | proposed, not agreed |
| **To Do** | agreed, not started |
| **In Progress** | being worked on, or finished and waiting for the user's approval |
| **Done** | approved by the user |
| archived from any column but **Done** | rejected or dropped; the reason is in a log note |

- Create cards only in **Backlog**, including the card for a task the user asks for right now. A card the user asked for is created with the `X-Evelane-On-Behalf: user` header; one you propose on your own is created without it. The log's creation event is then the record of whose idea a card was: card search `created_by=agent-own` lists your own proposals, and the UI's filter "Created by" does the same.
- Pick work only from **To Do**, or from **Backlog** when the user explicitly names the card.
- Every decision the user makes about a card, in any words, lands on the board in the same turn, sent with the `X-Evelane-On-Behalf: user` header (see the skill) so the log shows it was theirs: agreed → **To Do**; "work on #N" → **In Progress**; approved → **Done**; rejected or dropped → archived, with a log note on why. Never make one of these moves on your own judgment, and don't ask again once the user has decided.
- Never send the `X-Evelane-Client` header: it marks the web UI, the person's own requests, and is not for agents. The on-behalf header is how a change is attributed to the user.
- Never delete a card. To drop one (a duplicate or a mistake included), archive it with a log note on why. (An agent rule only: the UI keeps its delete.)
- Starting a task: move its card to **In Progress** and leave it there until the user approves.
- Feedback rounds reuse the existing card. Genuinely new tasks get a new card.
- After a split, the epic card's own task is the plan: it waits in **In Progress** for the user's approval like any task, and the epic's tag carries the membership from then on.
- No gate cards and no "awaiting approval" text in notes: a card in **In Progress** is already waiting for the user.
- Update the board before reporting work as done, and end the report with one line listing the cards waiting in **In Progress** (`#number title`, the card's per-board number), so the user can approve several at once.

### Tags

Tags classify cards, for searching and filtering. They never record status or decisions: that is the column's and the log's job. Every dimension has a rule an agent can apply when tagging; where a missing tag can be detected (a card with no kind, for one), check it.

| Dimension | Tags | Rule |
|---|---|---|
| kind | `enhancement`, `bug` | exactly one on every card. A card with neither is a mistake: the board filter "without enhancement, without bug" lists them; card search `filter=-tag:enhancement -tag:bug` finds them |
| epic | `Phase N — …`, or a split epic's tag | the tag is the membership: a card is in the phase or epic exactly when it has the tag |

- Tag the kind on every card you create, and give a kind to any card missing one whenever you read the board (read it lean with `GET /api/boards/:id?cards=0`; the user may create cards in the UI without tags). Classifying is yours; it is not a decision.
- Mind the limit of 10 tags per card.
- Project-specific tag dimensions go in a section of their own, outside this one. A tag described in neither has no agreed meaning: ask the user before relying on it, and add it to the project's section once agreed.
<!-- /evelane:board-workflow -->

## Evelane-specific

### Commands

- `bun run dev` — build the client and run the server with hot reload (http://localhost:4747)
- `bun run check` — build the client (which generates `src/assets.ts`), typecheck and tests; must pass before reporting work as done
- `bun test` — server/API tests only
- `bun run e2e` — Playwright UI suite (`tests/e2e/*.e2e.ts`, headless Chromium); runs 4 parallel workers, each with its own throwaway server (ports 4850 and up, in-memory database), never the real one; `E2E_WORKERS` changes the count. First time on a machine: `bunx playwright install chromium`
- `bun run screenshots` — capture every screen and state of the UI at HD, 2K and phone size for design review (`tests/screenshots/`, same throwaway server as e2e, port 4849). Output in `screenshots/<set>/<size>-<theme>/` (gitignored) with a `manifest.json` describing each shot; `SHOTS_SET` names the set (default `current`)
- `bun run bundle` / `bun run bundle:win` — single Linux / Windows executable
- `bun run icons` — render `public/icons/*.png` from `public/favicon.svg` (only after changing the SVG)
- `bun run install-agent-assets` — install `skills/` and `agents/` into local agent tools: user level, and this checkout's gitignored `.claude/agents/` / `.opencode/agents/` for `scope: project` agents; `--dry-run` to preview
- `bun scripts/sync-workflow.ts` — render the board workflow block of this file again from `templates/board-workflow.md` (after editing the template)
- `bun run api GET /api/...` — the `evelane api` subcommand from source, for the board (see the skill); the compiled binary has `evelane api` (`src/api-cli.ts`)
- `bun run server start|stop|restart|status` — control the local server (`scripts/server.sh`)
- `bun run server restore <snapshot id or file>` — replace the whole database with a snapshot, for when the server won't start (keeps the replaced one as a snapshot; refused while a server runs on the data folder). To undo a mistake on one board, restore just that board from the UI's History or the API instead

### Running server

The board everyone uses is the compiled `./evelane` binary from this repo, serving http://localhost:4747 with its data (`evelane.db`, `snapshots/`, `evelane.log`, `evelane.pid`) in the per-user data folder, `~/.local/share/evelane` (`./evelane data-dir` prints it). Manage it yourself; don't ask the user to start or restart it.

- Not running (e.g. the board API doesn't answer): `bun run server start` (here, rather than the skill's generic `evelane --no-open`: it runs this checkout's `./evelane`, building it if missing).
- After changing server or client code, once `bun run check` passes: `bun run server restart`. It rebuilds the binary from source and restarts it; the data is kept.
- `bun run dev` serves the same data folder on the same port, so stop the binary first if you need the dev server (it refuses to start while the binary holds the folder), and start it again when done.

### Map

- `src/server.ts` — only re-exports the entry points (`createApp`, `createDb`, `seed`, `createLogger`, header names); the code is in the modules below
- `src/http/app.ts` — `createApp`: the middleware (request log, guard, stats, on-behalf check, change feed, journal/write queue) and the registration of the route modules; `context.ts` (`Ctx`, options, `AppEnv`) is what the modules share
- `src/http/routes/` — the routes, one module per group: `boards`, `columns`, `cards` (search, create, patch, split, delete), `archive` (bulk), `tags`, `themes` (a board's themes), `events` (card log), `history` (changesets, undo/redo), `snapshots`, `system` (version, info, settings), `update` (self-update), `feed` (`/api/changes`); find a route with `grep -rn '"/api/...' src/http/routes`
- `src/http/stats.ts` (request stats: recording, routes, pruning), `actor.ts` (headers, who is acting), `helpers.ts` (shared queries), `snapshot-service.ts` (taking, backing up and hourly snapshots)
- `src/db/` — `schema.ts`, `migrations.ts`, `create.ts` (`createDb`), `seed.ts`, `rows.ts` (row types), `queries.ts`, `restore-board.ts` (per-board restore); `src/log.ts` — the file logger
- `src/db/schema.ts` — the schema as migration 1 creates it; `src/db/migrations.ts` — numbered migrations on `PRAGMA user_version`, refusing a database from a newer Evelane
- `src/server.test.ts` — API tests, including migrations and the skill drift test
- `src/main.test.ts` — the server process: `--version`, snapshots at start, refusing a newer database, graceful stop
- `tests/e2e/` — Playwright UI tests and their throwaway server; config in `playwright.config.ts`
- `src/client/` — the frontend, vanilla TypeScript, bundled from `main.ts` to `public/index.js`. `state.ts` holds all mutable state in one `state` object and `types.ts` the shared types; `api.ts` (requests), `dom.ts` (helpers), `prefs.ts`, `theme.ts`, `toast.ts`, `dialog.ts`, `popover.ts` and `settings.ts` are the leaf pieces; `board.ts`, `filters.ts`, `columns.ts`, `tags.ts`, `archive.ts`, `history.ts`, `themes.ts` (the Themes view, from Settings) and `sidebar.ts` the screens; `drawer/` the card drawer (`drawer.ts`, `log.ts`, `tags.ts`, `split.ts`); `dnd.ts` dragging (a list, or a grid in a wide column), `keyboard.ts` undo/redo and key moves, `layout.ts` column widths and minified cards, `live.ts` live refresh; `main.ts` wires events and starts
- `public/` — `index.html`, `style.css` (design tokens at the top), `manifest.webmanifest` (the installable app), icons (`icons/*.png` rendered from `favicon.svg` by `scripts/icons.ts`, `bun run icons`; committed)
- `src/palette.ts` — default column and tag colors, shared by server and client
- `src/themes.ts` — a board's themes (the theme button's Custom): the 7 colors a theme stores, every other color token derived from them, and the contrast warnings; shared by server and client
- `src/limits.ts` — limits shared by server and client (tags per card, changesets kept per board, card search's default and maximum `limit` and its `X-Evelane-Next-Offset` header)
- `src/design.test.ts` — design checks: styles use the tokens, WCAG AA contrast in both themes
- `src/main.ts` — entry point: env config, data folder lock, embedded assets when compiled, snapshot at start (before a migration, or when something changed), graceful stop on SIGTERM/SIGINT, `evelane restore`, `evelane rollback`, `evelane autostart`, `evelane init`, `evelane data-dir`, `evelane --version`; opens `http://localhost:PORT` (one origin for the installed app)
- `src/version.ts` — the version: `dev`, or the release tag's set by `--define EVELANE_VERSION` in `release.yml`
- `src/datadir.ts` — the per-user data folder, and moving an older database from next to the program into it
- `src/lock.ts` — one server per data folder: an exclusive SQLite lock on `evelane.lock`, the pid in `evelane.pid`
- `src/http/guard.ts` — keeps other websites out: Host and Origin checks, JSON-only writes
- `src/http/body.ts` — request body validation: a field sent but invalid is a 400 naming it
- `src/settings.ts` — app-wide settings saved in the database (the person's name, the backup folder), set from the UI's Settings in the sidebar
- `src/filter.ts` — card search filter expressions (`tag:`, `column:`, `created_by:`…)
- `src/journal.ts` — the change journal behind undo, redo and History's Revert: TEMP triggers record each write request's row changes as a changeset; reverting refuses when a changed field was changed again since
- `src/snapshots.ts` — database snapshots in `snapshots/` next to the database: taking (`VACUUM INTO`), listing, retention, whole-database restore; per-board restore is `restoreBoardFrom` in `src/db/restore-board.ts`
- `scripts/embed.ts` — generates `src/assets.ts` (gitignored) for the single binary: every file in `public/` by its served path, binary files as base64
- `src/autostart.ts` — `evelane autostart on|off`: a systemd user unit on Linux, a Startup-folder shortcut on Windows; all system access injected (tests in `src/autostart.test.ts`)
- `src/update.ts` — the self-update (on demand, GitHub Releases, Ed25519 signatures with the public key from `--define EVELANE_UPDATE_KEY`) and `evelane rollback`; network and file access injected, fakes in `src/update-fakes.ts`. `scripts/update-keygen.ts` makes the key pair, `scripts/sign-release.ts` signs release binaries (`release.yml`)
- `skills/evelane/` — the agent skill: how to use the board over HTTP; `SKILL.md` is the everyday core, `reference.md` the rest
- `agents/*.md` — tool-neutral subagent definitions (`model_tier`, `read_only`, `scope`: `user` by default, `project` for this repo's own development tools, which all of them are); `src/kit/agents.ts` renders each tool's own format from them for `scripts/install-agent-assets.ts`; `evelane init` installs none
- `templates/board-workflow.md` — the generic board workflow with `{{placeholders}}`; this file's **Board workflow** section is it rendered for this board, between markers (`src/kit/workflow.ts`); `src/kit/kit.test.ts` fails when they drift
- `src/cli.ts` — the command line's own description: `evelane help`, `<command> --help`, unknown commands refused (exit 2) before a server could start. A new command goes in its `COMMANDS` table and the README's "Command line" section; `src/cli.test.ts` fails otherwise
- `src/init.ts` — `evelane init <dir> --board <name>`: the board and kind tags via the server's API, the workflow block in the project's `AGENTS.md`, the skill from the copy embedded in the binary (`src/kit/embedded.ts`; init installs no agents)
- `scripts/sync-workflow.ts` — renders this file's **Board workflow** block again from `templates/board-workflow.md`
- `agents/implementer.md` — the batch implementer: builds agreed cards from a short handoff, without committing or reviewing
- `agents/ui-reviewer.md` — the visual reviewer; it also holds the design rules the checks can't enforce
- `docs/releasing.md` — for maintainers: tagging a release, what it publishes, the signing key setup
- `.github/workflows/ci.yml` — CI on every push and pull request: `bun run check` and `bun run e2e` on Linux, `bun test` on Windows; `release.yml` runs it before building a release

### Invariants

- Every API route has tests in `src/server.test.ts`.
- A change to client behavior (`src/client/`, `public/`) gets an e2e test, and its e2e tests must pass before reporting it done (see **Running tests** below). Before changing the UI, read the design rules in `agents/ui-reviewer.md`. Drag-and-drop tests move the mouse in small steps (see the `drag` helper).
- A schema change is a new numbered migration appended to `src/db/migrations.ts` (never edit one that has shipped), plus a test that opens a database in the old shape.
- The **Board workflow** section of this file is generated: change `templates/board-workflow.md`, then run `bun scripts/sync-workflow.ts`; a file added to `skills/evelane/` or `agents/` is also listed in `src/kit/embedded.ts` (a test checks both).
- An API change updates the skill (`skills/evelane/`: `SKILL.md` for everyday routes, `reference.md` for the rest) in the same commit. A test fails if a route is not documented in one of its `.md` files.
- Styles use the tokens at the top of `public/style.css`: no raw colors, px, radii, font sizes, spacing or durations elsewhere, and colors that pass WCAG AA in both themes. `src/design.test.ts` enforces it; follow the design rules in `agents/ui-reviewer.md` for the rest.
- Column names and ids are data, not code: nothing outside a board's own seed may assume them.
- Never edit `evelane.db` by hand; use the API.

### Running tests

Run what the change can affect, not everything every time.

- While iterating, run only the tests for the files and features touched: `bun test <file>` for the server, `bunx playwright test tests/e2e/<file>.e2e.ts -g "<name>"` for the UI.
- The full suite (`bun run check`, `bun run e2e`) is for changes whose reach isn't known for sure: shared code (`public/style.css`, `src/client/dom.ts`, `state.ts`, `api.ts`, `tests/e2e/helpers.ts`, the server's middleware, the schema), or a change that touches many screens. Run it once, before reporting done or committing, not after every edit.
- A change confined to known files (a test, one screen, one route) needs only its own tests and `bun run check`'s typecheck; CI runs the full suites on every push.

### Provider neutrality

This repo works with any agent tool and model. Instructions live in this file, not in tool-specific files (no `CLAUDE.md`, `.cursorrules`, etc.). Shared agent assets live in `skills/` (plain `SKILL.md` folders) and `agents/` (neutral subagent definitions) and must not depend on one tool. Tool-specific formats are generated at install time, never committed: into the user-level folders of each tool, or for `scope: project` agents into this checkout's gitignored `.claude/agents/` and `.opencode/agents/`.

### Review

Call the `reviewer` subagent **only when the user asks for a review**, never on your own initiative. When asked: make sure `bun run check` passes, then hand off the intent of the change, the files touched, known risks, and the round number ("round 1 of 2"). Fix findings or reject them with a reason. After round 2, report anything unresolved to the user.

The same goes for the `ui-reviewer` subagent and a **visual review**: only when the user asks. Run `bun run screenshots` (use `SHOTS_SET` to keep an earlier set), then hand off the set's folder and what changed. Relay its numbered findings to the user without fixing them; each finding the user picks becomes a Backlog card.

### Evelane board tags

On top of the generic tags, this board uses:

| Dimension | Tags | Rule |
|---|---|---|
| area | `ux` | on every card that changes how the UI looks or behaves |
| platform | `mobile`, `desktop` | on every `ux` card, at least one: `mobile` for the phone layout (below 720px), `desktop` for wider screens, both when it affects both. The filter "with ux, without mobile, without desktop" lists the misses; card search `filter=tag:ux -tag:mobile -tag:desktop` finds them |

### Dogfooding

You use Evelane while developing it. When an idea comes up for improving the board from a user's point of view (friction, a missing feature, a confusing behavior), add a card to the **Backlog** column of the Evelane board tagged with its kind and created without the on-behalf header (so the log shows it as your own proposal), with a short note on what you hit and why it matters. Don't implement it unless asked.
