# Evelane board — reference

The less common parts of the API. The everyday parts, and the identity headers every request must carry (`evelane api` sends them), are in [SKILL.md](SKILL.md).

## Boards

- `POST /api/boards` — create `{name}` → `{id, name}`; the board gets the starter columns
- `PATCH /api/boards/:id` — `{name?, palette?, theme_id?}`, at least one → `{id, name, palette, theme_id}`. `palette` is the board's own colors for the swatches the UI offers: an object of slots (`neutral`, `blue`, `green`, `amber`, `purple`, `pink`, `red`) to hex `#rrggbb`, replacing the board's palette whole (`{}` puts the defaults back; a slot set to its default is dropped). New tags and columns without a color pick from it; tags and columns keep the color they have. An unknown slot or a bad color is a 400 naming it. `GET /api/boards/:id` returns it as `board.palette`. `theme_id` is the board's active theme (below), one of its own, or `null` for Default; `GET /api/boards/:id` returns it as `board.theme_id`
- `DELETE /api/boards/:id` — delete the board with its columns, cards, tags and themes
- `PUT /api/boards/:id/filters` — replace the saved filter `{with?: number[], without?: number[], created_by?: string}` (tag ids, and a `created_by` value as card search takes it, SKILL.md); the UI shows cards having any `with` tag, hides cards having a `without` tag, and shows only cards created as `created_by` says. The whole filter is replaced: a field left out is cleared. It is a view setting: the API always returns every card. The current filter is `filters` in `GET /api/boards/:id`, `{with, without, created_by}` (`created_by` null when unset)

## Themes

A board's themes are what the UI's theme button shows on Custom (the person's choice, saved in the browser); Default is the built-in light and dark colors with the board's palette. `GET /api/boards/:id` lists them as `themes`, each `{id, name, colors, base, palette}`: `colors` holds 7 hex `#rrggbb` values (`bg-app` page background, `bg-column`, `bg-card`, `fg` text, `fg-muted` muted text, `accent`, `line`; the UI derives every other color from them). The theme's palette has two layers, each in the same shape as the board's palette: `base` is its standard (the slot colors it started with, or made standard since) and `palette` the slots changed from it; a slot's color is the one in `palette`, else in `base`, else the default. Themes are a person's taste: change them only when asked.

- `POST /api/boards/:id/themes` — create `{name, from?, colors?, base?, palette?}` → the theme, 201. `from` is where it starts: `"dark"` (the default) or `"light"` for the built-in colors with the default palette, or a theme id of any board, copying its colors, with its palette's colors as the new theme's `base` and nothing changed; `colors` (some of the 7) sent on top replace what it starts from, `base` replaces the standard, and `palette` gives the changed slots. Names are unique per board, case ignored (409), at most 100 characters
- `PATCH /api/themes/:id` — `{name?, colors?, base?, palette?}` → the theme; `colors` changes the ones sent and keeps the others; `palette` and `base` each replace the whole of theirs (`palette: {}` puts every slot back to the standard). A changed slot equal to the standard is dropped, so sending `base` with a changed slot's color makes that color the standard
- `DELETE /api/themes/:id` — deletes it; a board it was active on goes back to Default

A bad field is a 400 naming it. Theme changes are journaled like the board's: undo, redo and History cover them.

## Columns

- `POST /api/boards/:id/columns` — create `{title, color?, position?}`; titles are unique per board (case-insensitive, 409); `color` is hex `#rrggbb`; `position` is a 0-based index, default last
- `PATCH /api/boards/:id/columns/:colId` — `{title?, color?, position?, width?, minified?}`; `position` moves the column; `width` is the column's share of the row as a weight (default 1; 3 and 1 make 75% and 25%), from 0.02 to 50, rounded to 3 decimals; `minified` (true or false) shows the column's cards as title only by default. Columns come back with `width` and `minified`. `minified` is a view setting: kept out of undo and History
- `PATCH /api/boards/:id/columns` — `{widths: {<column id>: <width>, ...}}`: several column widths at once (as `width` above), one change for undo and History; an unknown column or a width out of range is a 400 and nothing changes → the board's columns
- `DELETE /api/boards/:id/columns/:colId` — only when the column is empty and is not the board's last column (409 otherwise)

## Splitting an epic

- `POST /api/cards/:id/split` — `{tasks: string[], column_id?, delete_epic?}` → `{tags, tasks: [{id, number, title}]}`; creates one card per task (default: the epic's column; an unknown `column_id` is refused, 400); new cards inherit the epic's tags, or a tag named after the epic is created when it has none; `delete_epic` defaults to `false` (the epic stays as the plan); `true` deletes it with its log

## Archive

Archiving takes a card off the board without deleting it: it keeps its column, number, tags, notes and log, can still be edited and logged, and can be restored at any time. An archived card cannot be moved or split (409) until it is restored; a column whose only cards are archived can still be deleted, and its archived cards then belong to the board's first column. To find an archived card, use card search with `archived=1` or `archived=all` (SKILL.md) rather than the full list.

- `PATCH /api/cards/:id {archived: true}` — archive one card. `{archived: false}` restores it to the end of its column; add `column_id` and/or `position` to restore it elsewhere
- `GET /api/boards/:id/archived` — every archived card of the board with its notes, most recently archived first; each card has `archived_at` (UTC ISO 8601) and `tag_ids`
- `POST /api/boards/:id/archive` — bulk archive `{tag_id?, column_id?}` (at least one; both means cards with the tag in that column) → `{ids}` of the cards archived
- `POST /api/boards/:id/restore` — bulk restore `{card_ids}` → `{ids}` of the cards restored, in their old order at the end of their columns; ids that are not archived cards of this board (already restored, deleted) are skipped. Use it to undo a bulk archive

Archiving the user's cards is the user's decision: do it when asked (with the on-behalf header), not to tidy up on your own.

## Undo, redo and history

The server journals every write that changes something (saved filters, settings, snapshots and request stats aside) as a **changeset**: the rows it changed, who made it and a one-line summary. The response to such a write carries its id in the `X-Evelane-Changeset` header. Reverting a changeset puts its rows back as they were; it is refused (409, with the reason and who changed what since) when a field it changed has been changed again since, or something it needs was deleted. A revert is a changeset of its own (`kind` `undo`, or `redo` when it reverts an undo), so reverting it again redoes the change. Each card it touched gets an automatic `undone` or `redone` log entry; automatic events are never removed. A board keeps its newest 100 changesets, none older than 30 days; snapshots cover older ones.

- `GET /api/boards/:id/changesets` — the board's changesets, newest first: `{changesets: [{id, board_id, at, author_kind, author, session, on_behalf_of, kind, summary, reverts, reverted_by}], next_before}`; who made it is set as in the card log; `kind` is `change`, `undo` or `redo`; `reverts` is the changeset an undo or redo reverted, `reverted_by` the one that reverted this one (null if none); `limit` 1–500 (default 50), next page with `before=<next_before>`. Still answers for a deleted board, so its deletion can be undone
- `POST /api/changesets/:id/revert` — revert one changeset, anyone's → `{changeset, reverted}`: the new changeset and the id reverted; 409 if it was already reverted or something changed since
- `POST /api/boards/:id/undo` — revert your own latest change on the board not yet undone (an agent's own are those sent with its `X-Evelane-Session`; agents that send none share one stack; the web UI's are every human change, whatever name it was made under) → same as revert; 409 `Nothing to undo`. If that change can't be reverted, undo stops there (409 with the reason) instead of skipping it: revert older changes one by one by id
- `POST /api/boards/:id/redo` — revert your own latest undo, unless you made a new change on the board since → same as revert; 409 `Nothing to redo`

Undoing someone else's change, or anything the user asked for, is the user's decision: revert when asked, with the on-behalf header.

## Snapshots

Point-in-time copies of the whole database, for recovering from a bad mistake. The server takes one at start (always before upgrading the database to a newer schema, otherwise only when something changed since the latest snapshot, request stats aside), hourly when something changed, and before deleting a board, a column or a tag and before a bulk archive. Every snapshot is kept for 2 days, then the newest of each day for 30 days.

- `GET /api/snapshots` — `{snapshots, last_attempt}`. `snapshots`, newest first: `[{id, created_at, reason, size, boards: [{id, name, cards}]}]`; `reason` is `start`, `migrate` (at start, before upgrading the database), `hourly`, `manual`, `delete-board`, `delete-column`, `delete-tag`, `archive`, `restore`, `cli-restore`, `move` (before an older database moved into the data folder) or `update` (before installing a new version); `cards` counts the cards on the board, archived ones left out. A board deleted since is still listed in the snapshots that hold it. An empty list if the server keeps no snapshots. `last_attempt` is the server's latest try at taking one since it started, `{at, reason, id, error}`: `error` is null and `id` the snapshot when it worked, `id` null and `error` the reason when it failed (History then shows a warning; tell the user); null before any try
- `POST /api/snapshots` — take one now → the snapshot, 201
- `POST /api/snapshots/:id/restore` — `{board_id}` → `{board: {id, name}, snapshot}`: replaces that one board (columns, tags, cards, archived cards, filters, logs) with its copy in the snapshot; other boards and request stats are untouched; a board deleted since comes back. A snapshot of the present is taken first and returned as `snapshot`: restore it to undo. Each card's log gets a `snapshot_restored` entry saying who restored. 404 if the snapshot doesn't hold the board

- `GET /api/version` — `{version, schema_version}`: the running Evelane's version (`dev` unless it is a release build, whose version comes from its git tag) and the newest database schema it knows. A server refuses to start on a database written by a newer Evelane, naming the snapshot to restore to go back
- `GET /api/info` — where the server keeps its data: `{data_dir, snapshot_dir, backup_dir}`; each is a path, or null when the server has none (`backup_dir` is the setting below)

Restoring a board throws away every change made to it since the snapshot, so it is the user's decision: do it when asked (with the on-behalf header). When the server won't start, the whole database can be restored from the command line instead: `bun run server restore <snapshot id or file>` in the Evelane repo, or `evelane restore <snapshot id or file>` with the server stopped (it refuses while one runs on the same data folder, and keeps the replaced database as a `cli-restore` snapshot).

## Settings

App-wide settings, saved in the database (not journaled: no undo, no History; a whole-database restore brings back the snapshot's). The user sets them in the web UI's Settings; change one only when asked (with the on-behalf header).

- `GET /api/settings` — `{person_name, backup_dir, controls_always, show_created_by}`: `person_name` is the name the person using the web UI goes by in the log and History, and the person `X-Evelane-On-Behalf` names (default `You`); `backup_dir` is a folder (another disk, a NAS, a synced folder) that gets a copy of the latest snapshot of each day, kept for 30 days, or null for none (the default); `controls_always` shows the column and card controls (move, minify, archive, delete) at all times instead of only on hover (default false); `show_created_by` shows the filter bar's "Created by" row at all times instead of only while it filters (default false)
- `PATCH /api/settings` — `{person_name?, backup_dir?, controls_always?, show_created_by?}` → the settings; `controls_always` and `show_created_by` are true or false; `person_name` is trimmed, 1–100 characters; `backup_dir` is an absolute path, created if missing, and the latest snapshot is copied there at once; it is refused (400, nothing saved) when it is relative, the snapshots folder, or can't be created or written. `null` or `""` turns the copies off

## Updates

Evelane updates itself only when asked: nothing contacts GitHub on its own. Installing replaces the program and restarts the server, so it is the user's decision: do it only when asked (with the on-behalf header). Both routes refuse with 409 on development builds (version `dev`), on builds without an update key, and on systems without a release build.

- `GET /api/update` — asks GitHub Releases for the latest version → `{current, latest, available, notes_url}`; 502 when GitHub can't be reached or answers with an error
- `POST /api/update` — downloads the latest release for this system, checks it against its `.sha256` and its Ed25519 signature (over the release tag, the asset name and the SHA-256; refused unless signed with the key built into this program), runs it once with `--version`, takes an `update` snapshot, puts the new program in place of the running one (kept as `evelane.old`) → 202 `{version, snapshot, restarting: true}`; the server then stops and starts again as the new version (poll `GET /api/version`). 409 when already up to date, snapshots are off, or an update is already installed and the server is restarting, 502 when the download or a check fails (nothing is replaced). `evelane rollback`, with the server stopped, swaps back; it refuses when the new version has upgraded the database, naming the snapshot to restore first

## Card log details

Entry fields: `kind` is `note` for manual entries, otherwise `created`, `moved`, `title`, `notes`, `tags`, `split`, `archived`, `restored` (from the archive), `snapshot_restored` (the whole board went back to a snapshot), `undone` or `redone` (a change was reverted; see Undo, redo and history). Who made it: `author_kind` is `human` (the web UI) or `agent` (any other client); `author` is the person's name (the `person_name` setting at the time) or the agent's `X-Evelane-Agent`, null for an agent that sent none; `session` is the agent's `X-Evelane-Session` (null for a person); `on_behalf_of` is the person's name when an agent made the change on their behalf, else null. Names are recorded as they were then: renaming the person doesn't rewrite the log, and entries from before names were recorded say `You` (human) or have a null `author` (agent). `edited_at`, `edited_by_kind`, `edited_by`, `edited_session` and `edited_on_behalf_of` say the same about the last edit of a manual entry, null until it is edited (`edited_by_kind` also null for edits made before it was recorded). Notes edits are logged without the text itself; reordering within a column is not logged; deleting a card deletes its log.

- `PATCH /api/cards/:id/events/:eventId` — edit a manual entry's text `{text}`; the entry keeps its author and `created_at` and gets `edited_at` and the `edited_*` fields (unchanged text is not an edit); automatic events cannot be edited (409)
- `DELETE /api/cards/:id/events/:eventId` — delete a manual entry; automatic events are permanent (409)

## Change feed

- `GET /api/changes` — a server-sent events stream (`text/event-stream`). It sends `event: change` with `data: {"version": n}` once on connect, then again after every successful write (any non-GET `/api` request that doesn't fail), from any client, on any board. `version` is a counter that starts at 0 when the server starts. A write that touched only cards (create, edit, move, tag, archive, delete, log) adds `cards`: the ids of the cards touched since the previous event (writes that come together are one event); without `cards`, anything may have changed, so re-read what you care about. Comment lines (`: ping`) keep the connection open. The web UI uses it to refresh the board on its own; you rarely need it

## Request stats

The server records each agent request (not the web UI's, not the change feed, not these routes) in its database: time, `X-Evelane-Session`, `X-Evelane-Agent`, `User-Agent`, method, route pattern, board and card it touched, status, request and response size, duration. It keeps full paths and query strings, search text included. Use it when the user asks how agents use the board or what it costs them.

- `GET /api/stats/requests` — raw rows, newest first: `{requests: [{id, at, session, agent, user_agent, method, route, path, query, board_id, card_id, on_behalf, status, req_bytes, res_bytes, duration_ms}], next_before}`; `route` is the pattern (`/api/cards/:id`) or `(no route)`; `at` is UTC ISO 8601; `limit` 1–1000 (default 100); for the next page pass `before=<next_before>` (null on the last page)
- `GET /api/stats/summary` — `{group_by, totals, groups}`; `group_by` is a comma list of `route` (default), `method`, `session`, `agent`, `user_agent`, `board`, `card`, `status`, `on_behalf`, `day`, `hour`; each group and `totals` has `calls, errors, req_bytes, res_bytes, est_tokens, avg_res_bytes, max_res_bytes, avg_ms, first_at, last_at`, and `totals` also `sessions` (distinct); groups are sorted by `est_tokens`, a rough estimate: (request + response bytes) / 4. It counts only what crosses the API, not the skill text or the command around a request
- `DELETE /api/stats` — forget all recorded requests, or with `?before=<time>` those older than it → `{deleted}`

Both reads take the same filters: `since`, `until` (ISO 8601 date or time, e.g. `2026-12-01` or `2026-12-01T09:00:00Z`; `since` inclusive, `until` exclusive), `session`, `agent`, `route`, `method`, `board`, `card`, `status`, `errors=1|0` (status ≥ 400 or not). Invalid values are rejected (400).

```sh
# Which routes cost agents the most this week, and which sessions
evelane api GET '/api/stats/summary?since=2026-12-01'
evelane api GET '/api/stats/summary?group_by=session,agent&board=<board-id>'

# Split an epic into tasks
evelane api POST /api/cards/<card-id>/split '{"tasks":["A","B"]}'
```

## Refused requests

The server keeps other websites out, since the browser that shows the board also visits them:

- 403 when the `Host` header isn't `localhost`, `127.0.0.1`, `[::1]` (any port) or the server's `HOST` setting: use `http://localhost:4747`, not another name for the machine. A server started with `HOST=0.0.0.0` accepts any name
- 403 for a write (`POST`, `PUT`, `PATCH`, `DELETE`) whose `Origin` header is another site's. Clients that send no `Origin`, like curl, pass
- 415 for an `/api` write with a body that isn't sent as `Content-Type: application/json`
