---
name: evelane
description: Use the Evelane Kanban board over its HTTP API — find a project's board, read its columns, and create, move, reorder, split and tag cards. Load when a project tracks its work on Evelane or the user mentions its board.
---

# Evelane board

Evelane is a local, self-hosted Kanban board. Each project usually has its own board. The board is a tool: how a project uses it (which columns, which workflow) is up to that project and its user.

- Server: `http://localhost:4747` by default (`PORT` / `HOST` env vars). If it doesn't answer, start it yourself: this skill folder lives in the Evelane repo (it is usually installed as a symlink), so resolve the folder's real path and run `scripts/server.sh start` from the repo root two levels up. Ask the user only if that fails.
- Data: `evelane.db` in the server's data folder (`GET /api/info` says where; reference.md). Never edit it directly; always go through the API.
- Requests and responses are JSON. A request with a body must send `Content-Type: application/json` (415 otherwise; the `EV` line below does). Errors come back as plain text with status 400 (invalid input: a field that is sent but invalid is refused, naming the field, and nothing changes), 403 (refused: see reference.md), 404 (not found) or 409 (conflict). A field left out keeps its default; to keep a field as it is, leave it out (`null` is refused).
- This file covers everyday work. Archive, saved filters, splitting epics, column management, the change feed, editing log entries, undo, redo and the change history (reverting one change), snapshots (restoring a whole board to an earlier state) and request stats are in [reference.md](reference.md), next to this file: read it when you need one of those.

## Identify every request

Send these two headers on **every** request, reads included. The board's request stats use them to tell sessions and tools apart; a request without them can't be attributed.

- `X-Evelane-Session: <id>` — one id for the whole conversation: your tool's session id if you know it, else a short random string you pick at the start and reuse.
- `X-Evelane-Agent: <tool>/<model>` — e.g. `opencode/some-model`.

They are free text up to 100 characters and never change what a request does. Your shell likely starts fresh on each command, so begin every command with the same line and pass `"${EV[@]}"` to each `curl`, as all the examples here do:

```sh
EV=(-H 'X-Evelane-Session: <id>' -H 'X-Evelane-Agent: <tool>/<model>' -H 'Content-Type: application/json')
```

## Finding the board

A project names its board in its own instructions (AGENTS.md or similar). Look it up by name:

- `GET /api/boards?name=<name>` → array of `{id, name}`; case-insensitive exact match. Names are not unique: if more than one board matches, ask the user which one. Without `?name=` it lists every board.
- If the project gives a board id instead, use it directly.

If no board exists and the user wants one, create it with `POST /api/boards` (see reference.md).

## Columns are per board

Do **not** assume column names or ids. Every board defines its own columns, and users rename, add, reorder and delete them. New boards get a starter set, but nothing should depend on it.

Read the columns from `GET /api/boards/:id` → `columns`, ordered by `position`. Each has an `id` (opaque string — use it in `column_id` fields), a `title` and a `color`. Pick a column by the role the project describes ("the in-progress column", "the review column"), matching on `title`. If the right column is unclear, ask.

`GET /api/boards/:id` returns `{board, columns, cards, tags, filters, archived_count}`: every card on the board with its notes, ordered by column then position, each with `number` and `tag_ids`; the board's tags with a `count` of cards on the board and `archived` (true when the tag has cards and all of them are archived; it comes back on its own when one of them is restored or a card on the board gets it); archived cards are left out. It is the largest response: read it once for the columns and tags, then use card search below instead of reading it again.

## Cards

Each card has two identifiers. `id` is global and is what every `/api/cards/:id` route takes. `number` is the card's number on its own board (1, 2, 3...; never reused after a delete): the UI shows it as `#number`, and that is what the user means by "#12". Map a number to an `id` with card search (`?number=12`); never send a number where an `id` is expected.

- `GET /api/boards/:id/cards` — card search: compact rows `{id, number, column_id, title, archived_at, tag_ids}`, without notes, in board order. Filters, all optional and combined with AND: `q` (text in title or notes, case-insensitive), `number` (`12` or `#12`), `column` (column id), `tag` (tag id; repeat it to require several), `archived` (`0` on the board, the default; `1` archived only; `all` both). Use it to find a card instead of reading the whole board or archive
- `GET /api/cards/:id` — one card in full: `{id, board_id, number, column_id, position, title, notes, archived_at, tag_ids}`
- `POST /api/boards/:id/cards` — create `{title, notes?, column_id?, tag_ids?}` → the card with its `id` and `number`; without `column_id` the card goes to the board's first column, and an unknown one is refused (400); appended at the end
- `PATCH /api/cards/:id` — `{title?, notes?, column_id?, position?, tag_ids?, archived?}`; `position` is the 0-based index among the other cards of the target column (an integer, clamped); an unknown `column_id` is refused (400); sending `column_id` alone moves the card to the end of that column; `tag_ids` replaces the whole tag list; `archived` is in reference.md
- `DELETE /api/cards/:id` — deletes the card and its log; prefer archiving (reference.md)

Tags are per board, at most 10 per card. Their ids and names are in the board response.
- `POST /api/boards/:id/tags` — create `{name, color?}`; names are unique per board (409); color defaults to a palette color
- `PATCH /api/tags/:id` — `{name?, color?}`
- `DELETE /api/tags/:id` — also removes it from every card

## Card log

Each card has a log, oldest first, not included in the board response. The server writes automatic events itself (created, moved to another column, title, notes or tags changed, split, archived, restored); you add notes.

- `GET /api/cards/:id/events` — the card's notes; `?all=1` also returns the automatic events. Each entry is `{id, card_id, kind, text, author, on_behalf_of, created_at, edited_at, edited_by, edited_on_behalf_of}`; `kind` is `note` for notes, otherwise the event's kind; times are UTC ISO 8601; `author` is set by the server: `You` for the web UI, `Agent` for any other client (including you)
- `POST /api/cards/:id/events` — add a note `{text}` (plain text) → the entry, 201

Editing and deleting notes: reference.md.

## Acting on the user's instruction

When a change is the user's decision and you only carry it out (the user approves and you move the card to the done column, the user tells you to add a log entry or retag a card), also send `X-Evelane-On-Behalf: user` with that request. The log then shows the change as `Agent, for You` (`on_behalf_of: "You"`), so it can be told apart from your own decisions. Don't send it for changes you decide yourself (moving a card to in-progress when you start work, your own progress notes). Any other value, empty included, is rejected (400) on every `/api` request, reads too.

## Suggested workflow

A convention that works well for agent-driven development. The project's instructions decide what applies; follow them where they differ.

1. Starting a task: move its card to the board's in-progress column, and leave it there until the user approves the work.
2. Never move a card to the done column on your own judgment. When the user approves, in any words, move the approved cards there yourself in the same turn, without asking again, with the `X-Evelane-On-Behalf: user` header.
3. A feedback round reuses the existing card instead of creating a new one.
4. A genuinely new task gets a new card, tagged however fits (area, phase).
5. Large tasks: create an epic card, then split it into tasks (reference.md).
6. Update the board before reporting work as done, and end the report with one line listing the cards waiting for approval (`#number title`), so the user can approve several at once.
7. The project's instructions decide which facts its columns and tags hold (for example that a column means "agreed, not started", or which tags every card must carry); follow them, and treat a tag they don't describe as having no agreed meaning. Prefer the column and the log for decisions: every card is in exactly one column and the server writes the log, while a tag can simply be missing. When the user decides something about a card in chat, put it on the board in the same turn, with the `X-Evelane-On-Behalf: user` header.

## Examples

Each block is one command, starting with the `EV` line.

```sh
# Find the board, then read its columns and tags once
EV=(-H 'X-Evelane-Session: <id>' -H 'X-Evelane-Agent: <tool>/<model>' -H 'Content-Type: application/json')
curl -s "${EV[@]}" 'http://localhost:4747/api/boards?name=MyProject'
curl -s "${EV[@]}" http://localhost:4747/api/boards/<board-id>

# Find card #12, or cards mentioning "login", archived ones included
EV=(-H 'X-Evelane-Session: <id>' -H 'X-Evelane-Agent: <tool>/<model>' -H 'Content-Type: application/json')
curl -s "${EV[@]}" 'http://localhost:4747/api/boards/<board-id>/cards?number=12'
curl -s "${EV[@]}" 'http://localhost:4747/api/boards/<board-id>/cards?q=login&archived=all'

# Move a card to a column (id from `columns`), at the top
EV=(-H 'X-Evelane-Session: <id>' -H 'X-Evelane-Agent: <tool>/<model>' -H 'Content-Type: application/json')
curl -s "${EV[@]}" -X PATCH http://localhost:4747/api/cards/<card-id> -d '{"column_id":"<column-id>","position":0}'

# The user approved: move to the done column on their behalf
EV=(-H 'X-Evelane-Session: <id>' -H 'X-Evelane-Agent: <tool>/<model>' -H 'Content-Type: application/json')
curl -s "${EV[@]}" -H 'X-Evelane-On-Behalf: user' -X PATCH http://localhost:4747/api/cards/<card-id> -d '{"column_id":"<done-column-id>"}'

# Create a tagged card, and add a note to a card
EV=(-H 'X-Evelane-Session: <id>' -H 'X-Evelane-Agent: <tool>/<model>' -H 'Content-Type: application/json')
curl -s "${EV[@]}" -X POST http://localhost:4747/api/boards/<board-id>/cards -d '{"title":"Task","column_id":"<column-id>","tag_ids":[<tag-id>]}'
curl -s "${EV[@]}" -X POST http://localhost:4747/api/cards/<card-id>/events -d '{"text":"What changed and why"}'
```
