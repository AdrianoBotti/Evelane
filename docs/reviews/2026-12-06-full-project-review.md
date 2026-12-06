# Full-project review — 2026-12-06

Review of the whole Evelane project for card **#68** on the Evelane board ("Full-project review by Opus 5.5: organization, code, production readiness"), done by Claude Opus 5.5 at xhigh effort. The card's notes hold the prompt.

- **Commit reviewed:** `34487ed` ("Archive tags that only archived cards use"). All `file:line` references are at that commit: re-read the code before editing, lines move.
- **Checks at that commit:** `bun run check` passes (214 API and design tests, 1.1 s); `bun run e2e` passes (130 tests, 51 s).
- **How evidence was gathered:** reading the code; requests to the live server on port 4747 (reads only); scripts run against `createApp(createDb(":memory:"))` or the e2e throwaway server on port 4850 ("probes" below). `evelane.db` and `snapshots/` were only observed through `stat`, the API and `git clean -ndX` (a dry run).

## How to work from this file

- Each numbered finding is one task, sized to become one board card. Refer to it as "review 2026-12-06, finding N".
- The owner picks which findings become cards. Until a finding has a card in **To Do**, don't work on it: follow the Board tracking rules in `AGENTS.md`.
- The roadmap (section 4) gives the order and the dependencies between findings. Findings 3 and 5 share one validation helper; findings 1 and 6 share the data folder.
- Each fix keeps the invariants in `AGENTS.md`: tests for every route, a migration plus an old-shape test for schema changes, the skill updated with any API change, e2e for client changes.
- A finding marked *hypothesis* in its evidence wasn't confirmed: confirm it before building on it.

Effort: **S** is under a day, **M** a few days, **L** a week or more.

## 1. Summary

The project is in better shape than most at this size. The conventions are tight, the tests are fast and pass, and the undo journal and snapshots are carefully built. The three things that matter most:

1. **The data and all its backups sit in the repo checkout.** One `git clean -fdX` deletes every board, including Doremi's, and every snapshot.
2. **The API trusts every caller and every input.**
   - Any web page the owner visits can write to it, and with DNS rebinding also read it.
   - A wrong column id is answered with 200 and moves nothing, which breaks "the column is the decision".
3. **As a template, the generic workflow is tangled with Evelane-specific rules.** The board shows where the conventions leak:
   - The `AI Suggestion` tag and the log disagree on who proposed 14 of 34 cards.
   - Two cards were deleted and left no trace.

## 2. Findings

Ranked most important first.

### 1. The database and all its snapshots live in the repo; `git clean -fdX` erases both
Critical · data safety · bug · M

- **Evidence:** `src/main.ts:14,19-20` puts `evelane.db` and `snapshots/` in the repo root (next to the binary when compiled). Both are gitignored, and `git clean -ndX` lists `evelane.db`, `evelane.db-wal` and `snapshots/`. The same server also holds the Doremi board (`GET /api/boards`).
- **Why it matters:** one routine cleanup by the owner or an agent deletes every board and every backup. The snapshots share the database's disk, so they don't protect against losing that disk either.
- **Fix:**
  - Add `EVELANE_DATA_DIR`, defaulting to `$XDG_DATA_HOME/evelane` or `%APPDATA%\Evelane`.
  - On first start, take a snapshot, move the existing database there and log the new path.
  - Update `scripts/server.sh` and `AGENTS.md` to point there.
  - Add an optional `EVELANE_BACKUP_DIR` that receives a copy of each daily snapshot.
  - Card #66 (self-update) needs this too.

### 2. Any website can write to the board, and read it through DNS rebinding
High · security · bug · S

- **Evidence:** nothing in `createApp` checks Host or Origin (`src/server.ts:691-795`). Hono's `c.req.json()` parses a `text/plain` body, so a cross-site "simple" POST goes through without a preflight. Probes:
  - `POST /api/boards/:id/archive` with `Content-Type: text/plain` and `Origin: https://evil.example` returned 200 and archived the column.
  - `GET /api/boards` with `Host: attacker.example` returned 200 with the data.
  - Reachable this way: bulk archive (the default column ids are predictable), split (which deletes the epic by default), undo, and reverting any changeset by its sequential id. With rebinding, snapshot restore is reachable too.
  - Some recent Chromium versions ask before a public site can reach localhost; don't rely on that.
- **Why it matters:** the owner browses on the machine that serves their project history.
- **Fix:** one middleware in front of everything:
  - Reject any Host other than `localhost`, `127.0.0.1`, `[::1]` or the configured `HOST`.
  - On non-GET requests, reject an Origin that isn't the server's own.
  - Require `Content-Type: application/json` on JSON bodies.
  - curl sends no Origin, so agents aren't affected. Add tests for each case.

### 3. Writes that miss their target succeed silently
High · code · bug · S

- **Evidence:**
  - `PATCH /api/cards/:id` with an unknown `column_id` keeps the card where it is (`src/server.ts:1461-1464`). Probe: `"Done"` → 200, the card stayed in `todo`.
  - A non-array `tag_ids` becomes `[]` (`src/server.ts:370`). Probe: `{"tag_ids":"1"}` → 200, every tag removed.
  - Create and split with an unknown column fall back to another column (`src/server.ts:1391`, `1564`). A test asserts that fallback (`src/server.test.ts:232`), and SKILL.md documents it for create.
- **Why it matters:** agents trust the 2xx. A card reported as moved but not moved corrupts the record.
- **Fix:** return 400 for a `column_id` that is present but unknown, and for a malformed `tag_ids`, on every route; an omitted field keeps its default. Update the test, `skills/evelane/SKILL.md` and `reference.md` in the same commit. Uses the same helper as finding 5.

### 4. The generic board workflow is interleaved with Evelane-only rules
High · template · enhancement · M

- **Evidence:**
  - `AGENTS.md` mixes three kinds of rule:
    - codebase rules (Commands, Map, Invariants, Running server)
    - the generic workflow (Board tracking; the kind, source and epic tags)
    - Evelane-only conventions (Dogfooding; `ux`/`mobile`/`desktop` and the 720px breakpoint)
  - `skills/evelane/SKILL.md:73-84` has its own "Suggested workflow", which already differs: step 4 says "tagged however fits (area, phase)", while `AGENTS.md:77` says Backlog only and requires a kind tag.
- **Why it matters:** another project would have to untangle which lines apply, and the two copies will drift.
- **Fix:**
  - Put the generic rules in a single `templates/board-workflow.md` with placeholders for the board name, column table and tag dimensions.
  - `AGENTS.md` includes it verbatim between markers, plus Evelane's own additions.
  - A test, like the skill drift test, fails if the copy differs.
  - SKILL.md's workflow section points to the template instead of restating it. See the starter kit in section 3.

### 5. Malformed JSON or a wrong field type returns 500
Medium · code · bug · S

- **Evidence:** writes call `await c.req.json()` unguarded and `.trim()` fields that are typed only by a cast (e.g. `src/server.ts:974-975`, `1450`). `onError` turns everything into 500 (`src/server.ts:1773`). Probes:
  - A body of `{not json`, `{"name":123}` or `{"notes":{}}` each returned 500.
  - `{"notes":42}` was stored as `"42"`.
- **Why it matters:** agents get "Internal Server Error" instead of the reason, and real 500s get buried in the log.
- **Fix:** a small body-validation helper that returns 400 naming the field, plus a `SyntaxError` → 400 backstop in `onError`.

### 6. `evelane restore` can overwrite a live database, and `server.sh` finds the server by name
Medium · data safety · bug · S

- **Evidence:**
  - `src/main.ts:24-34` runs the restore without checking for a running server.
  - `src/snapshots.ts:209-210` deletes `-wal`/`-shm` and copies over the database in place.
  - `scripts/server.sh:27,58` uses `pgrep`/`pkill -x evelane`, which matches any process called evelane.
- **Why it matters:** the one tool for the worst day can corrupt the database if run in the wrong order.
- **Fix:** a pid/lock file in the data folder. `restore` refuses while it's held, and `server.sh` stops that pid. Copy to a temp file and rename for an atomic swap.

### 7. No schema version, so a newer database is opened without warning
Medium · data safety · enhancement · M

- **Evidence:** `createDb` infers the schema from `PRAGMA table_info` checks (`src/server.ts:481-522`); `PRAGMA user_version` is 0 (probe). The migrations don't share one transaction.
- **Why it matters:** #66's rollback, or a downgraded binary, would run old code on a newer schema without warning.
- **Fix:** numbered migrations keyed on `PRAGMA user_version`, each in a transaction. At start, refuse a database whose version is newer than the binary knows, and name the snapshot to restore. Keep the old-shape tests; add one per migration.

### 8. The journal stores whole rows for every renumbered position
Medium · data safety and performance · enhancement · M

- **Evidence:** the triggers store full before/after JSON of every column (`src/journal.ts:136-149`), and a move renumbers whole columns (`src/server.ts:1480-1499`).
  - Probe with 3,000 cards and ~840-character notes: one move to the top of a 750-card column wrote 1,498 journal rows (3 MiB). Undo took 77 ms.
  - The cap of 100 changesets per board (`src/journal.ts:192-197`) still allows hundreds of MB on such a board, copied into every snapshot.
- **Fix:** journal only the key and the changed columns for updates. Use the existing `REAL` positions to insert between neighbours, renumbering only when gaps run out. Keep the journaled-columns drift test.

### 9. UI failures are silent
Medium · frontend · bug · S

- **Evidence:** these handlers call `write`/`api`, which throw, with no `catch`:
  - board delete (`src/client/index.ts:268-286`)
  - card delete (`1613-1618`)
  - tag delete (`1650-1661`)
  - restore from the archive (`959-966`)
  - split (`2526-2544`)
  - board create (`2742-2756`)
  - drag-and-drop moves (`1342-1355`, which rethrows into `void`)

  There is no `unhandledrejection` handler.
- **Why it matters:** a refused delete or split shows nothing, so the owner may think it happened.
- **Fix:** a global `unhandledrejection` handler that shows the server's message in the toast and reloads the board; local catches where a better message exists. Add an e2e test that fakes a 409 with `route.fulfill` and expects the reason in the toast.

### 10. Nothing forbids deleting cards; two are gone without a trace
Medium · template · enhancement · S

- **Evidence:** card numbers 28 and 65 are missing on the Evelane board (card search with `archived=all`). No log mentions them and no changeset covers them (the journal started on 6 December). `AGENTS.md` only covers archive reasons.
- **Fix:** add a rule to the board rules (and the template from finding 4): "Never delete a card; archive it with a log note on why."

### 11. Split deletes the epic by default
Medium · code · enhancement · S

- **Evidence:** `delete_epic = true` in the API (`src/server.ts:1555`), and the split window's checkbox starts checked (`public/index.html:120`, `src/client/index.ts:2515`). The epic's log goes with it. `AGENTS.md` keeps the epic as the plan; both real splits (#21, #58) kept it.
- **Fix:** default to `false` in the API and the UI. This is an API change, so update `reference.md` and the tests in the same commit.

### 12. Who proposed a card is recorded twice, and the two disagree on 14 of 34 cards
Medium · template · enhancement · S

- **Evidence:** `AGENTS.md:93` says a card without `AI Suggestion` is the user's. The log's creation event records who created it and on whose behalf.
  - Of the 34 cards with a creation event, 14 are logged as created by the agent on its own (no on-behalf) yet have no tag: #23, #24, #35, #36, #43, #44, #45, #56, #57, #58, #59, #66, #67, #68.
  - Of these, #66–#68 were created at the user's request in a planning chat.
- **Why it matters:** neither source answers "what did the agent propose on its own?", so the tag fails `AGENTS.md`'s own keep-rule (a missing tag must be easy to spot).
- **Fix:**
  - Make the log authoritative: an agent creating a card the user asked for sends the `X-Evelane-On-Behalf: user` header (add this to the rule).
  - Keep the tag for filtering.
  - Add `created_by=user|agent|agent-for-user` to card search, so a missing tag is one query away.

### 13. Card search can't filter "without tag", which the tag rules depend on
Medium · template · enhancement · S

- **Evidence:** `AGENTS.md:91-96` relies on "without enhancement, without bug" and "with ux, without mobile, without desktop". Card search only supports `tag` (`src/server.ts:1224-1228`), so agents have to download every card and compute it themselves.
- **Fix:** a repeatable `without_tag` parameter on `GET /api/boards/:id/cards`, documented in SKILL.md.

### 14. The Evelane-only UI reviewer is installed for every project
Medium · template · bug · S

- **Evidence:** `scripts/install-agent-assets.ts:201-206` installs every `agents/*.md` at user level (`~/.claude/agents`, `~/.config/opencode/agents`). `agents/ui-reviewer.md:14-30` depends on `bun run screenshots`, `public/style.css` and `src/design.test.ts`, and its description never mentions Evelane.
- **Why it matters:** in another project, a request for a visual review may be routed to it.
- **Fix:** add a `scope: user|project` field to agent definitions and install project-scoped ones per project. Alternatively, move the design rules to `docs/design-rules.md` and make the reviewer read "the design rules file AGENTS.md names".

### 15. The skill assumes this repo's layout and bash
Medium · template · enhancement · M

- **Evidence:**
  - `skills/evelane/SKILL.md:10` says to start the server via `scripts/server.sh` "two levels up" from the skill folder. That only works for a symlinked dev checkout.
  - Every example uses `EV=(…)` / `"${EV[@]}"` (`SKILL.md:25` and on), which PowerShell can't run, and the project ships a Windows build.
- **Fix:** tell the agent to run `evelane` or ask; show plain curl flags plus a PowerShell variant. Later, an `evelane api METHOD path [json]` subcommand that adds the headers from env would be shell-neutral and use fewer tokens.

### 16. The log can't tell agents apart
Medium · template and agent visibility · enhancement · M

- **Evidence:** `author` is only You or Agent (`src/server.ts:449`, `src/journal.ts:106`). Which tool and session made a change is recorded only in `api_requests`. With both opencode and Claude Code installed, History and the card log say "Agent" for both.
- **Fix:** store `X-Evelane-Agent` and the session on `card_events` and `changesets` (migration plus old-shape test), show it ("Agent · claude-code/opus") in the log and History, and allow filtering by it.

### 17. Nothing runs CI on push
Medium · production · enhancement · S

- **Evidence:** `.github/workflows/release.yml` runs only on `v*` tags. It runs `bun test` on Linux, with no `tsc` and no e2e (`release.yml:21`), and no tests at all on Windows (`release.yml:33-34`).
- **Fix:** a push workflow that runs `bun run check` and the e2e suite (Playwright in CI) on Linux, and `bun test` on Windows.

### 18. Releases carry no version
Medium · production · enhancement · S

- **Evidence:**
  - `package.json:3` says 0.1.0, yet v0.2.0 is tagged and shipped saying 0.1.0 (`git show v0.2.0:package.json`).
  - There is no `--version` and no version endpoint.
  - No checksums are published.
  - The README still says "Dark UI" and omits the `server` and `screenshots` scripts.
- **Fix:**
  - Set the version from the tag with `--define EVELANE_VERSION`.
  - Serve it at `GET /api/version` and `evelane --version`.
  - Publish SHA-256 sums with each release.
  - Update the README.

### 19. `src/server.ts` is 1,780 lines
Medium · organization · enhancement · L

- **Evidence:** schema, migrations, seed, board restore, middleware and about 40 routes sit in one `createApp` closure; `src/server.test.ts` is 3,070 lines. Every agent edit loads about 30k tokens of context.
- **Target layout:**
  - `src/db/{schema,migrations,seed}.ts`
  - `src/snapshots/restore-board.ts` (today's `restoreBoardFrom`)
  - `src/http/{app,guard,body,actor,stats}.ts`
  - `src/http/routes/{boards,columns,cards,events,tags,archive,history,snapshots,changes}.ts`
  - `src/shared/{limits,palette,api-types}.ts`, with the API types shared by the client
- **Order, with tests green at each step:**
  1. Move `createDb` and `seed` to `src/db/`, re-exported from `server.ts`, so tests don't change.
  2. Move `restoreBoardFrom`.
  3. Add `guard.ts` and `body.ts` (findings 2, 3, 5, with tests).
  4. Move route groups into Hono sub-apps one at a time: stats → snapshots/history → events → tags → columns → archive → cards → boards. Run `bun run check` after each.
  5. Split the test file last.

  `createApp`'s signature never changes, so the e2e and screenshot servers keep working.

### 20. `src/client/index.ts` is 2,916 lines
Medium · organization · enhancement · L

- **Evidence:** about 35 module-level variables (`src/client/index.ts:78-130`); HTML strings are rendered first and wired up afterwards by `querySelector`.
- **Target layout** (in `src/client/`):
  - `main.ts`, `api.ts`, `state.ts` (one state object), `dom.ts`
  - `board.ts`, `archive.ts`, `history.ts`, `sidebar.ts`
  - `drawer/{drawer,log,tags,split}.ts`
  - `popover.ts`, `dnd.ts`, `keyboard.ts`, `live.ts`, `theme.ts`, `toast.ts`, `dialog.ts`
- **Order:** leaf utilities first (`dom`, `theme`, `toast`, `dialog`, `api`), then `state.ts` (move the variables, no logic change), then `live.ts`, then popover/dnd/keyboard, then the renderers, then the drawer. Run `bun run e2e` after each step. `bun build` bundles the modules, so the build doesn't change. Keep it vanilla.

### 21. Large boards: every redraw rebuilds everything
Medium · frontend · enhancement · M

- **Evidence:** a redraw replaces all of `innerHTML` and rewires every card (`src/client/index.ts:352-472`). Each keystroke in search triggers one (`2822-2826`), and each change event refetches the whole board, plus the archive while it's open (`1150-1161`). Measured on a throwaway 2,000-card board:
  - first render 0.6 s
  - one redraw 436 ms of main thread
  - an agent's edit takes about 650 ms to appear
  - typing 7 characters in search took 3 s

  The server is fine: `GET` of a 3,000-card board took 12 ms (2.8 MB).
- **Why it matters:** the board stays small because done cards get archived, but the archive only grows (63 cards in 2 days on the Evelane board).
- **Fix:** debounce search (S on its own), update cards by id instead of rebuilding, and window or paginate the archive table.

### 22. The `ux`/platform tags fail AGENTS.md's own keep-rule
Low · template · enhancement · S · owner's decision

- **Evidence:** `AGENTS.md:88` keeps a tag dimension only if a missing tag is impossible or easy to spot. Nothing finds a UI card without `ux`, and #26, #29, #30, #33, #39–#41, #44, #45 and #47 have none.
- **Fix:** drop the dimension, or write it down as best-effort. Ask the owner first.

### 23. Request stats and the log file grow forever
Low · production · enhancement · S

- **Evidence:** `api_requests` has no retention (`src/server.ts:460-479`, `702-744`); it gained 378 rows in 19 hours and is copied into every snapshot. `evelane.log` gets one synchronous line per request and is never rotated (`src/server.ts:680-698`; 226 KB so far).
- **Fix:** prune stats after 90 days on the hourly timer; rotate the log by size.

### 24. Snapshot failures only reach the log, and every restart takes a snapshot
Low · data safety · enhancement · S

- **Evidence:** `src/server.ts:858-865` logs a failed snapshot and carries on, and the UI never shows it. `src/main.ts:37-48` snapshots on every start, so 6 of the 8 snapshots on 2026-12-06 are start snapshots (agents restart after each change).
- **Fix:** show the last snapshot's status in `GET /api/snapshots` and History; skip the start snapshot when nothing changed since the last one.

### 25. No graceful shutdown
Low · production · enhancement · S

- **Evidence:** `src/main.ts` has no signal handling, and the WAL (1.3 MB) is larger than the database (324 KB).
- **Why it matters:** SQLite keeps committed data safe, but #66 needs a clean stop and restart.
- **Fix:** on SIGTERM/SIGINT, stop accepting requests, drain the write queue, run `PRAGMA wal_checkpoint(TRUNCATE)`, then close.

### 26. Security hardening: CSP, headers, escaped ids
Low · security · enhancement · S

- **Evidence:** card text is always escaped (`esc`, `src/client/index.ts:170`), but column ids go into markup raw (e.g. `:573`, `:2513`). A restored snapshot can carry any id (`src/server.ts:623-626`). There's no Content-Security-Policy, `X-Content-Type-Options` or `frame-ancestors` (`src/server.ts:1756-1770`).
- **Fix:** escape the ids too; send a CSP that allows the inline head script by its hash, plus `nosniff`, `frame-ancestors 'none'` and `Referrer-Policy: no-referrer`.

### 27. "Agents can't pose as You" is a convention, not a guarantee
Low · security · bug · S

- **Evidence:** the comment at `src/server.ts:101-103` claims it, but probes showed that any client sending `X-Evelane-Client: web` is logged as You.
- **Fix:** document it as a convention in the skill and `AGENTS.md`. Optionally also require `Sec-Fetch-Site: same-origin` before treating a request as the web UI.

### 28. `HOST=0.0.0.0` exposes an unauthenticated API
Low · security · enhancement · S

- **Evidence:** the README's Configuration table presents it neutrally; there's no auth.
- **Fix:** refuse a non-loopback `HOST` unless `EVELANE_TOKEN` is set (then require the token), or at least warn loudly at start and in the README.

### 29. Search lowercases ASCII only
Low · code · bug · S

- **Evidence:** search uses `instr(lower(…))` (`src/server.ts:1210`). Probe: `q=élan` finds nothing in "Élan perché", while the UI's search uses JavaScript `toLowerCase`, so the two disagree.
- **Fix:** filter in JavaScript (with `toLocaleLowerCase` and normalization), which is fine at board sizes.

### 30. Accessibility gaps
Low · frontend · bug · S

- **Evidence:**
  - The modals set `aria-modal` but don't keep Tab inside.
  - Cards are focusable `div`s with no role, holding buttons (`src/client/index.ts:612`).
  - Three inputs have only a placeholder as a label (`public/index.html:32,76,80`).
  - The sidebar toggle has no `aria-expanded` (`public/index.html:38`).
- **Fix:** use `<dialog>` with `showModal()`, give cards a role, add labels, set `aria-expanded` on the toggle.

### 31. The e2e suite is one serial file
Low · tests · enhancement · M

- **Evidence:** one 2,633-line file (`tests/e2e/board.e2e.ts`), run with 1 worker against a shared server (`playwright.config.ts:11-12`). `cardData` scans every board (`board.e2e.ts:61-68`), and there are 4 fixed waits (e.g. `:1146`).
- **Fix:** split the file by area; one server per worker with `fullyParallel`; read a card with `GET /api/cards/:id`.

## 3. Template verdict

The principles are strong and worth copying:

- facts live in columns and the log
- the on-behalf header records the user's decisions
- reports end with the cards waiting for approval
- compact card search and request stats keep agents' token cost measurable
- the skill drift test keeps the skill honest

The board as of 2026-12-06 follows the rules: 3 cards are on the board, all 66 cards have a kind, and every `ux` card has a platform. The history shows where the rules arrived late or leak:

- Two rejected cards keep their reason in their notes rather than in a log note (#2, #14).
- The two records of who proposed a card disagree (finding 12), and two cards were deleted without a trace (finding 10).
- #2's notes say "#85" when they mean card #14 (85 is its id), which is the id/number trap the skill warns about. Linking "#N" to its card in the UI would help.

**Generic vs. specific:**

- **Carries over unchanged:**
  - `skills/evelane/` and `agents/reviewer.md`
  - the column semantics, including archive reasons
  - on-behalf decisions and the "list In Progress cards" ending
  - feedback rounds reusing the card
  - epics by split plus an epic tag
  - the kind tags and `AI Suggestion` (with finding 12's fix)
- **Evelane-only:** Commands, Map, Invariants, Running server, Dogfooding, `ux`/`mobile`/`desktop`, `agents/ui-reviewer.md` and the screenshot review steps.

**Proposed starter kit:**

- **The `evelane` binary:** one per machine, serving every project (it already serves Doremi and Evelane).
- **User-level agent folders:** `skills/evelane/` (portable after finding 15) and `agents/reviewer.md` (`scope: user`).
- **In each project:**
  - The project's `AGENTS.md` holds the block from `templates/board-workflow.md`, with its placeholders filled in: board name, column table, tag dimensions.
  - Optional project-scoped agents, such as a UI reviewer with that project's own rules.
- **Installed by** `evelane init <dir> --board <name>`, which:
  - creates the board and the `enhancement`/`bug`/`AI Suggestion` tags
  - writes the `AGENTS.md` block, or prints it if the file exists
  - installs the user-level assets
- **Changes needed in this repo:** findings 4, 14 and 15.

**Rules likely to break or cost too much:**

- **"Every decision lands on the board in the same turn"** depends on the agent noticing approval in free text. The closing In Progress line helps.
- **"Give a kind to any card missing one"** costs a full download per check until finding 13 lands.
- **Read-only agents rendered for Claude Code get unrestricted Bash** (`tools: Read, Grep, Glob, Bash`), so read-only is honour-based there.
- **The opencode permission syntax** generated by `scripts/install-agent-assets.ts:62-95` is a *hypothesis* (unverified): check it against current opencode docs.
- **Missing for agents:** a "without tag" filter (finding 13), a creator filter (finding 12), and agent identity in the log (finding 16). The skill should also tell agents to read `GET /api/boards/:id/changesets` at session start to catch up.

## 4. Roadmap

Each phase lists findings by number.

1. **Protect the data:** 1, 2, 3 with 5 (one validation helper), 6, 10, 11.
2. **Release foundation:** 17 first, so everything after is checked. Then 18, 7, 25, 9, 23, 24.
3. **Template and agents:** 4, 12, 13, 15, 14, 16, 22, then `evelane init`.
4. **Structure and scale:** 19 (before #66), 20 (before #67), 8, 21.
5. **Planned features:** #67 as a PWA, then decide webview vs. Tauri, then #66.
6. **Polish:** 26 to 31.

### Card #66: self-update

- **What helps:**
  - the single binary with embedded assets
  - the snapshot taken before migrations at start
  - automatic migrations
  - a release workflow with Bun pinned
  - Bun 1.4.4 verifies Ed25519 with both `node:crypto` and WebCrypto (probed), so signatures need no dependency
- **What's in the way:**
  - data next to the binary (finding 1)
  - no version (finding 18)
  - no schema version for rollback (finding 7)
  - no clean restart (finding 25)
  - no Origin guard on a future "install update" POST (finding 2)
  - the dev binary is built from source by `scripts/server.sh`, so updates must be off when there's no version, or the updater would replace the local build
  - every packaged start opens a browser tab (`src/main.ts:73-75`)
- **Recommended:**
  1. Check GitHub Releases on demand.
  2. Download `evelane.new` with its `.sha256` and `.sig`, and verify them against a key embedded at build time.
  3. Take an "update" snapshot (a new snapshot reason).
  4. Rename the old binary to `evelane.old` (Windows allows renaming a running exe), then `evelane.new` to `evelane`.
  5. Start the new binary with `EVELANE_NO_OPEN=1` and exit.
  6. Provide `evelane rollback`, which refuses if the schema moved.

### Card #67: its own window

- **What helps:** it's already one responsive single-page app, and localhost counts as a secure context.
- **What's in the way:**
  - no manifest and no PNG icons
  - compiled mode serves a hardcoded list of 4 files (`src/server.ts:1756-1766`, `scripts/embed.ts`), so a generic embedded-asset map is needed first
  - two origins in use: `src/main.ts:74` opens `127.0.0.1` while the README and the skill say `localhost`, and an installed PWA is bound to one origin and port
  - nothing starts the server automatically
- **Recommended:**
  - A PWA: manifest, icons generated from the SVG, and a network-only service worker only if the target Chrome version still needs one to install (*hypothesis*).
  - Plus an autostart command: a systemd user unit on Linux, a Startup-folder entry on Windows.
- **Deferred:**
  - webview-bun needs WebKitGTK plus a native library. As a *hypothesis*, its run loop would block Bun's, which means moving the server to a Worker.
  - Tauri needs the Rust toolchain. If chosen, use its updater instead of building #66's swap logic, so make that decision before starting #66.

## 5. What's good (keep it through any refactor)

- **The journal:** TEMP triggers, the write queue that keeps changesets attributable, conflict messages that name who changed what, and the journaled-columns drift test.
- **Snapshots:** taken with `VACUUM INTO`, with retention, a snapshot before migrations, and per-board restore with an id-collision check.
- **Tests:** migration tests that open old-shaped databases, the skill drift test, and design tests with computed WCAG contrast.
- **Request stats** with session and agent headers: rare, and useful for measuring agent cost.
- **Client care:** strong keyboard support, live refresh that waits during drags and renames, saving on `pagehide` with keepalive, drafts that survive redraws, and Undo toasts instead of confirmations.
- **Process:** provider-neutral agent assets with a generator, small well-described commits, fast suites, and a frozen lockfile with Bun pinned in CI.
