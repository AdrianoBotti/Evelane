# Evelane board — reference

The less common parts of the API. The everyday parts, and the identity headers every request must carry (`"${EV[@]}"` below), are in [SKILL.md](SKILL.md).

## Boards

- `POST /api/boards` — create `{name}` → `{id, name}`; the board gets the starter columns
- `PATCH /api/boards/:id` — rename `{name}`
- `DELETE /api/boards/:id` — delete the board with its columns, cards and tags
- `PUT /api/boards/:id/filters` — replace the saved tag filter `{with?: number[], without?: number[]}` (tag ids); the UI shows cards having any `with` tag and hides cards having a `without` tag. It is a view setting: the API always returns every card. The current filter is `filters` in `GET /api/boards/:id`

## Columns

- `POST /api/boards/:id/columns` — create `{title, color?, position?}`; titles are unique per board (case-insensitive, 409); `color` is hex `#rrggbb`; `position` is a 0-based index, default last
- `PATCH /api/boards/:id/columns/:colId` — `{title?, color?, position?}`; `position` moves the column
- `DELETE /api/boards/:id/columns/:colId` — only when the column is empty and is not the board's last column (409 otherwise)

## Splitting an epic

- `POST /api/cards/:id/split` — `{tasks: string[], column_id?, delete_epic?}` → `{tags, tasks: [{id, number, title}]}`; creates one card per task (default: the epic's column); new cards inherit the epic's tags, or a tag named after the epic is created when it has none; `delete_epic` defaults to `true`

## Archive

Archiving takes a card off the board without deleting it: it keeps its column, number, tags, notes and log, can still be edited and logged, and can be restored at any time. An archived card cannot be moved or split (409) until it is restored; a column whose only cards are archived can still be deleted, and its archived cards then belong to the board's first column. To find an archived card, use card search with `archived=1` or `archived=all` (SKILL.md) rather than the full list.

- `PATCH /api/cards/:id {archived: true}` — archive one card. `{archived: false}` restores it to the end of its column; add `column_id` and/or `position` to restore it elsewhere
- `GET /api/boards/:id/archived` — every archived card of the board with its notes, most recently archived first; each card has `archived_at` (UTC ISO 8601) and `tag_ids`
- `POST /api/boards/:id/archive` — bulk archive `{tag_id?, column_id?}` (at least one; both means cards with the tag in that column) → `{ids}` of the cards archived
- `POST /api/boards/:id/restore` — bulk restore `{card_ids}` → `{ids}` of the cards restored, in their old order at the end of their columns; ids that are not archived cards of this board (already restored, deleted) are skipped. Use it to undo a bulk archive

Archiving the user's cards is the user's decision: do it when asked (with the on-behalf header), not to tidy up on your own.

## Snapshots

Point-in-time copies of the whole database, for recovering from a bad mistake. The server takes one at start, hourly when something changed, and before deleting a board, a column or a tag and before a bulk archive. Every snapshot is kept for 2 days, then the newest of each day for 30 days.

- `GET /api/snapshots` — newest first: `[{id, created_at, reason, size, boards: [{id, name, cards}]}]`; `reason` is `start`, `hourly`, `manual`, `delete-board`, `delete-column`, `delete-tag`, `archive`, `restore` or `cli-restore`; `cards` counts the cards on the board, archived ones left out. A board deleted since is still listed in the snapshots that hold it. An empty list if the server keeps no snapshots
- `POST /api/snapshots` — take one now → the snapshot, 201
- `POST /api/snapshots/:id/restore` — `{board_id}` → `{board: {id, name}, snapshot}`: replaces that one board (columns, tags, cards, archived cards, filters, logs) with its copy in the snapshot; other boards and request stats are untouched; a board deleted since comes back. A snapshot of the present is taken first and returned as `snapshot`: restore it to undo. Each card's log gets a `snapshot_restored` entry saying who restored. 404 if the snapshot doesn't hold the board

Restoring a board throws away every change made to it since the snapshot, so it is the user's decision: do it when asked (with the on-behalf header). When the server won't start, the whole database can be restored from the command line instead: `bun run server restore <snapshot id or file>` in the Evelane repo (it keeps the replaced database as a `cli-restore` snapshot).

## Card log details

Entry fields: `kind` is `note` for manual entries, otherwise `created`, `moved`, `title`, `notes`, `tags`, `split`, `archived`, `restored` (from the archive) or `snapshot_restored` (the whole board went back to a snapshot). `edited_at` and `edited_by` (`You` or `Agent`, set like `author`) are null until the entry is edited; `on_behalf_of` and `edited_on_behalf_of` are `You` when the change was made on the user's behalf, else null. Notes edits are logged without the text itself; reordering within a column is not logged; deleting a card deletes its log.

- `PATCH /api/cards/:id/events/:eventId` — edit a manual entry's text `{text}`; the entry keeps its author and `created_at` and gets `edited_at` and `edited_by` (unchanged text is not an edit); automatic events cannot be edited (409)
- `DELETE /api/cards/:id/events/:eventId` — delete a manual entry; automatic events are permanent (409)

## Change feed

- `GET /api/changes` — a server-sent events stream (`text/event-stream`). It sends `event: change` with `data: {"version": n}` once on connect, then again after every successful write (any non-GET `/api` request that doesn't fail), from any client, on any board. `version` is a counter that starts at 0 when the server starts, so it only tells you that something changed: re-read what you care about. Comment lines (`: ping`) keep the connection open. The web UI uses it to refresh the board on its own; you rarely need it

## Request stats

The server records each agent request (not the web UI's, not the change feed, not these routes) in its database: time, `X-Evelane-Session`, `X-Evelane-Agent`, `User-Agent`, method, route pattern, board and card it touched, status, request and response size, duration. It keeps full paths and query strings, search text included. Use it when the user asks how agents use the board or what it costs them.

- `GET /api/stats/requests` — raw rows, newest first: `{requests: [{id, at, session, agent, user_agent, method, route, path, query, board_id, card_id, on_behalf, status, req_bytes, res_bytes, duration_ms}], next_before}`; `route` is the pattern (`/api/cards/:id`) or `(no route)`; `at` is UTC ISO 8601; `limit` 1–1000 (default 100); for the next page pass `before=<next_before>` (null on the last page)
- `GET /api/stats/summary` — `{group_by, totals, groups}`; `group_by` is a comma list of `route` (default), `method`, `session`, `agent`, `user_agent`, `board`, `card`, `status`, `on_behalf`, `day`, `hour`; each group and `totals` has `calls, errors, req_bytes, res_bytes, est_tokens, avg_res_bytes, max_res_bytes, avg_ms, first_at, last_at`, and `totals` also `sessions` (distinct); groups are sorted by `est_tokens`, a rough estimate: (request + response bytes) / 4. It counts only what crosses the API, not the skill text or the command around a request
- `DELETE /api/stats` — forget all recorded requests, or with `?before=<time>` those older than it → `{deleted}`

Both reads take the same filters: `since`, `until` (ISO 8601 date or time, e.g. `2026-12-01` or `2026-12-01T09:00:00Z`; `since` inclusive, `until` exclusive), `session`, `agent`, `route`, `method`, `board`, `card`, `status`, `errors=1|0` (status ≥ 400 or not). Invalid values are rejected (400).

```sh
# Which routes cost agents the most this week, and which sessions
EV=(-H 'X-Evelane-Session: <id>' -H 'X-Evelane-Agent: <tool>/<model>' -H 'Content-Type: application/json')
curl -s "${EV[@]}" 'http://localhost:4747/api/stats/summary?since=2026-12-01'
curl -s "${EV[@]}" 'http://localhost:4747/api/stats/summary?group_by=session,agent&board=<board-id>'

# Split an epic into tasks
EV=(-H 'X-Evelane-Session: <id>' -H 'X-Evelane-Agent: <tool>/<model>' -H 'Content-Type: application/json')
curl -s "${EV[@]}" -X POST http://localhost:4747/api/cards/<card-id>/split -d '{"tasks":["A","B"]}'
```
