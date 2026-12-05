---
name: evelane
description: Use the Evelane Kanban board over its HTTP API — find a project's board, read its columns, and create, move, reorder, split and tag cards. Load when a project tracks its work on Evelane or the user mentions its board.
---

# Evelane board

Evelane is a local, self-hosted Kanban board. Each project usually has its own board. The board is a tool: how a project uses it (which columns, which workflow) is up to that project and its user.

- Server: `http://localhost:4747` by default (`PORT` / `HOST` env vars). If it doesn't answer, start it yourself: this skill folder lives in the Evelane repo (it is usually installed as a symlink), so resolve the folder's real path and run `scripts/server.sh start` from the repo root two levels up. Ask the user only if that fails.
- Data: `evelane.db` next to the server. Never edit it directly; always go through the API.
- Requests and responses are JSON. Errors come back as plain text with status 400 (invalid input), 404 (not found) or 409 (conflict).

## Finding the board

A project names its board in its own instructions (AGENTS.md or similar). Look it up by name:

- `GET /api/boards?name=<name>` → array of `{id, name}`; case-insensitive exact match. Names are not unique: if more than one board matches, ask the user which one.
- If the project gives a board id instead, use it directly.

If no board exists and the user wants one, create it with `POST /api/boards`.

## Columns are per board

Do **not** assume column names or ids. Every board defines its own columns, and users rename, add, reorder and delete them. New boards get a starter set, but nothing should depend on it.

Read the columns from `GET /api/boards/:id` → `columns`, ordered by `position`. Each has an `id` (opaque string — use it in `column_id` fields), a `title` and a `color`. Pick a column by the role the project describes ("the in-progress column", "the review column"), matching on `title`. If the right column is unclear, ask.

## Identify your requests

Send two headers on every request, so the board's request stats can tell sessions and tools apart (see Request stats):

- `X-Evelane-Session: <id>` — one id for the whole conversation: your tool's session id if you know it, else a short random string you pick at the start and reuse.
- `X-Evelane-Agent: <tool>/<model>` — e.g. `opencode/some-model`.

Both are optional, free text up to 100 characters, and never change what a request does.

## Endpoints

Boards
- `GET /api/boards` — list boards `[{id, name}]`; optional `?name=` filter (see above)
- `POST /api/boards` — create `{name}` → `{id, name}`; the board gets the starter columns
- `GET /api/boards/:id` — `{board, columns, cards, tags, filters}`; cards are ordered by column, then position, and each has `number` and `tag_ids`; archived cards are left out (see Archive) and counted in `archived_count`; tag `count`s include only cards on the board; `filters` is the board's saved tag filter `{with, without}` (tag ids)
- `PUT /api/boards/:id/filters` — replace the saved tag filter `{with?: number[], without?: number[]}`; the UI shows cards having any `with` tag and hides cards having a `without` tag. It is a view setting: the API always returns every card
- `PATCH /api/boards/:id` — rename `{name}`
- `DELETE /api/boards/:id` — delete the board with its columns, cards and tags

Columns
- `POST /api/boards/:id/columns` — create `{title, color?, position?}`; titles are unique per board (case-insensitive, 409); `color` is hex `#rrggbb`; `position` is a 0-based index, default last
- `PATCH /api/boards/:id/columns/:colId` — `{title?, color?, position?}`; `position` moves the column
- `DELETE /api/boards/:id/columns/:colId` — only when the column is empty and is not the board's last column (409 otherwise)

Cards

Each card has two identifiers. `id` is global and is what every `/api/cards/:id` route takes. `number` is the card's number on its own board (1, 2, 3...; never reused after a delete): the UI shows it as `#number`, and that is what the user means by "#12". Map a number to an `id` with the board's `cards` list; never send a number where an `id` is expected.

- `POST /api/boards/:id/cards` — create `{title, notes?, column_id?, tag_ids?}` → the card with its `id` and `number`; without a valid `column_id` the card goes to the board's first column; appended at the end
- `PATCH /api/cards/:id` — `{title?, notes?, column_id?, position?, tag_ids?, archived?}`; `archived: true|false` archives or restores the card (see Archive); `position` is the 0-based index among the other cards of the target column (clamped); sending `column_id` alone moves the card to the end of that column; `tag_ids` replaces the whole tag list
- `DELETE /api/cards/:id`
- `POST /api/cards/:id/split` — `{tasks: string[], column_id?, delete_epic?}` → `{tags, tasks: [{id, number, title}]}`; creates one card per task (default: the epic's column); new cards inherit the epic's tags, or a tag named after the epic is created when it has none; `delete_epic` defaults to `true`

Archive

Archiving takes a card off the board without deleting it: it keeps its column, number, tags, notes and log, can still be edited and logged, and can be restored at any time. An archived card cannot be moved or split (409) until it is restored; a column whose only cards are archived can still be deleted, and its archived cards then belong to the board's first column.

- `PATCH /api/cards/:id {archived: true}` — archive one card. `{archived: false}` restores it to the end of its column; add `column_id` and/or `position` to restore it elsewhere
- `GET /api/boards/:id/archived` — the board's archived cards, most recently archived first; each card has `archived_at` (UTC ISO 8601) and `tag_ids`
- `POST /api/boards/:id/archive` — bulk archive `{tag_id?, column_id?}` (at least one; both means cards with the tag in that column) → `{ids}` of the cards archived
- `POST /api/boards/:id/restore` — bulk restore `{card_ids}` → `{ids}` of the cards restored, in their old order at the end of their columns; ids that are not archived cards of this board (already restored, deleted) are skipped. Use it to undo a bulk archive

Archiving the user's cards is the user's decision: do it when asked (with the on-behalf header), not to tidy up on your own.

Card log (oldest first; not included in the board response)
- `GET /api/cards/:id/events` — the card's manual entries; `?all=1` also returns the automatic events. Each entry is `{id, card_id, kind, text, author, on_behalf_of, created_at, edited_at, edited_by, edited_on_behalf_of}`; `kind` is `note` for manual entries, otherwise `created`, `moved`, `title`, `notes`, `tags`, `split`, `archived` or `restored`; `created_at` and `edited_at` are UTC ISO 8601; `edited_at` and `edited_by` (`You` or `Agent`, set like `author`) are null until the entry is edited; `on_behalf_of` and `edited_on_behalf_of` are `You` when the change was made on the user's behalf (see below), else null
- `POST /api/cards/:id/events` — add a manual entry `{text}` (plain text) → the entry, 201
- `PATCH /api/cards/:id/events/:eventId` — edit a manual entry's text `{text}`; the entry keeps its author and `created_at` and gets `edited_at` and `edited_by` (unchanged text is not an edit); automatic events cannot be edited (409)
- `DELETE /api/cards/:id/events/:eventId` — delete a manual entry; automatic events are permanent (409)

The server records automatic events itself: card created, moved to another column, title edited, notes edited (never the text itself), tags changed, created by a split, archived, restored. Reordering within a column is not logged. Deleting a card deletes its log. `author` is set by the server, never by the request: `You` for the web UI, `Agent` for any other client (including you).

Change feed
- `GET /api/changes` — a server-sent events stream (`text/event-stream`). It sends `event: change` with `data: {"version": n}` once on connect, then again after every successful write (any non-GET `/api` request that doesn't fail), from any client, on any board. `version` is a counter that starts at 0 when the server starts, so it only tells you that something changed: re-read what you care about. Comment lines (`: ping`) keep the connection open. The web UI uses it to refresh the board on its own; you rarely need it

### Acting on the user's instruction

When a change is the user's decision and you only carry it out (the user approves and you move the card to the done column, the user tells you to add a log entry or retag a card), send the header `X-Evelane-On-Behalf: user` with that request. The log then shows the change as `Agent, for You` (`on_behalf_of: "You"`), so it can be told apart from your own decisions. Don't send it for changes you decide yourself (moving a card to in-progress when you start work, your own progress notes). The header works on every request that writes to the log; any other value, empty included, is rejected (400) on every `/api` request, reads too.

```sh
curl -s -X PATCH http://localhost:4747/api/cards/<card-id> \
  -H 'Content-Type: application/json' -H 'X-Evelane-On-Behalf: user' \
  -d '{"column_id":"<done-column-id>"}'
```

Tags (per board, at most 4 per card)
- `POST /api/boards/:id/tags` — create `{name, color?}`; names are unique per board (409); color defaults to a palette color
- `PATCH /api/tags/:id` — `{name?, color?}`
- `DELETE /api/tags/:id` — also removes it from every card

Request stats

The server records each agent request (not the web UI's, not the change feed, not these routes) in its database: time, `X-Evelane-Session`, `X-Evelane-Agent`, `User-Agent`, method, route pattern, board and card it touched, status, request and response size, duration. It keeps full paths and query strings, search text included. Use it when the user asks how agents use the board or what it costs them.

- `GET /api/stats/requests` — raw rows, newest first: `{requests: [{id, at, session, agent, user_agent, method, route, path, query, board_id, card_id, on_behalf, status, req_bytes, res_bytes, duration_ms}], next_before}`; `route` is the pattern (`/api/cards/:id`) or `(no route)`; `at` is UTC ISO 8601; `limit` 1–1000 (default 100); for the next page pass `before=<next_before>` (null on the last page)
- `GET /api/stats/summary` — `{group_by, totals, groups}`; `group_by` is a comma list of `route` (default), `method`, `session`, `agent`, `user_agent`, `board`, `card`, `status`, `on_behalf`, `day`, `hour`; each group and `totals` has `calls, errors, req_bytes, res_bytes, est_tokens, avg_res_bytes, max_res_bytes, avg_ms, first_at, last_at`, and `totals` also `sessions` (distinct); groups are sorted by `est_tokens`, a rough estimate: (request + response bytes) / 4. It counts only what crosses the API, not the skill text or the command around a request
- `DELETE /api/stats` — forget all recorded requests, or with `?before=<time>` those older than it → `{deleted}`

Both reads take the same filters: `since`, `until` (ISO 8601 date or time, e.g. `2026-12-01` or `2026-12-01T09:00:00Z`; `since` inclusive, `until` exclusive), `session`, `agent`, `route`, `method`, `board`, `card`, `status`, `errors=1|0` (status ≥ 400 or not). Invalid values are rejected (400).

```sh
# Which routes cost agents the most this week, and which sessions
curl -s 'http://localhost:4747/api/stats/summary?since=2026-12-01'
curl -s 'http://localhost:4747/api/stats/summary?group_by=session,agent&board=<board-id>'
```

## Suggested workflow

A convention that works well for agent-driven development. The project's instructions decide what applies; follow them where they differ.

1. Starting a task: move its card to the board's in-progress column, and leave it there until the user approves the work.
2. Never move a card to the done column on your own judgment. When the user approves, in any words, move the approved cards there yourself in the same turn, without asking again, with the `X-Evelane-On-Behalf: user` header.
3. A feedback round reuses the existing card instead of creating a new one.
4. A genuinely new task gets a new card, tagged however fits (area, phase).
5. Large tasks: create an epic card, then split it into tasks.
6. Update the board before reporting work as done, and end the report with one line listing the cards waiting for approval (`#number title`), so the user can approve several at once.
7. The project's instructions decide which facts its columns and tags hold (for example that a column means "agreed, not started", or which tags every card must carry); follow them, and treat a tag they don't describe as having no agreed meaning. Prefer the column and the log for decisions: every card is in exactly one column and the server writes the log, while a tag can simply be missing. When the user decides something about a card in chat, put it on the board in the same turn, with the `X-Evelane-On-Behalf: user` header.

## Examples

```sh
# Find the board
curl -s 'http://localhost:4747/api/boards?name=MyProject'

# Read its columns, cards and tags
curl -s http://localhost:4747/api/boards/<board-id>

# Move a card to a column (id from `columns`), at the top
curl -s -X PATCH http://localhost:4747/api/cards/<card-id> \
  -H 'Content-Type: application/json' -d '{"column_id":"<column-id>","position":0}'

# Create a tagged card
curl -s -X POST http://localhost:4747/api/boards/<board-id>/cards \
  -H 'Content-Type: application/json' \
  -d '{"title":"Task","column_id":"<column-id>","tag_ids":[<tag-id>]}'

# Split an epic into tasks
curl -s -X POST http://localhost:4747/api/cards/<card-id>/split \
  -H 'Content-Type: application/json' -d '{"tasks":["A","B"]}'
```
