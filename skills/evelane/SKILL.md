---
name: evelane
description: Use the Evelane Kanban board over its HTTP API — find a project's board, read its columns, and create, move, reorder, split and tag cards. Load when a project tracks its work on Evelane or the user mentions its board.
---

# Evelane board

Evelane is a local, self-hosted Kanban board. Each project usually has its own board. The board is a tool: how a project uses it (which columns, which workflow) is up to that project and its user.

- Server: `http://localhost:4747` by default (`PORT` / `HOST` env vars). If it doesn't answer and `evelane` is on the PATH, start it yourself as a background process that outlives your command: `evelane --no-open` (it serves until stopped and refuses to start twice on the same data folder). Otherwise, or if that fails, ask the user to start Evelane. A project may say how it runs its server in its own instructions: that wins.
- Data: `evelane.db` in the server's data folder (`GET /api/info` says where; reference.md). Never edit it directly; always go through the API.
- Requests and responses are JSON. A request with a body must send `Content-Type: application/json` (415 otherwise; `evelane api` does). Errors come back as plain text with status 400 (invalid input: a field that is sent but invalid is refused, naming the field, and nothing changes), 403 (refused: see reference.md), 404 (not found) or 409 (conflict). A field left out keeps its default; to keep a field as it is, leave it out (`null` is refused).
- This file covers everyday work. Archive, saved filters, splitting epics, column management, the change feed, editing log entries, undo, redo and the change history (reverting one change), snapshots (restoring a whole board to an earlier state), updating Evelane and request stats are in [reference.md](reference.md), next to this file: read it when you need one of those.

## Making requests: `evelane api`

Use the binary's `api` subcommand: the same in any shell, no header or JSON quoting. `evelane api [--on-behalf] METHOD /path [json]`; the body can also come from `--file <path>` or `--stdin` (use one for notes with quotes or newlines). It prints the JSON; on a 4xx/5xx it prints the server's message to stderr and exits non-zero. It reads `PORT` / `HOST` like the server. In a checkout of the Evelane repo without the binary: `bun run api` instead of `evelane api`. `evelane help` lists the binary's other commands, and `evelane <command> --help` gives one command's usage.

Every request must be attributable: the card log, History and the request stats use two headers to name you and tell sessions apart. The subcommand sends them from the environment, so set them once per command (your shell likely starts fresh each time):

- `EVELANE_SESSION=<id>` — one id for the whole conversation: your tool's session id if you know it, else a short random string you pick at the start and reuse.
- `EVELANE_AGENT=<tool>/<model>` — e.g. `opencode/some-model`: your name in the log.

They are free text up to 100 characters (trimmed) and never change what a request does.

Setting them: `EVELANE_SESSION=<id> EVELANE_AGENT=<tool>/<model> evelane api GET /api/boards` in sh/bash/zsh; in PowerShell `$env:EVELANE_SESSION='<id>'; $env:EVELANE_AGENT='<tool>/<model>'; evelane api GET /api/boards`; in cmd `set EVELANE_SESSION=<id>` and `set EVELANE_AGENT=<tool>/<model>` first. Outside sh-like shells pass JSON bodies with `--file` or `--stdin` (PowerShell and cmd mangle double quotes in arguments).

Without the binary, send the headers yourself: `X-Evelane-Session`, `X-Evelane-Agent` (and `X-Evelane-On-Behalf: user` when it applies) on every request, reads included, plus `Content-Type: application/json` when there is a body. With curl (any shell; on Windows `curl.exe`, and the body from a file):

```sh
curl -s -H "X-Evelane-Session: <id>" -H "X-Evelane-Agent: <tool>/<model>" "http://localhost:4747/api/boards?name=MyProject"
curl -s -X PATCH -H "X-Evelane-Session: <id>" -H "X-Evelane-Agent: <tool>/<model>" -H "Content-Type: application/json" --data @body.json http://localhost:4747/api/cards/<card-id>
```

With PowerShell's own `Invoke-RestMethod` (it parses the JSON; add `'X-Evelane-On-Behalf' = 'user'` to the hashtable when it applies):

```powershell
$ev = @{ 'X-Evelane-Session' = '<id>'; 'X-Evelane-Agent' = '<tool>/<model>' }
Invoke-RestMethod -Headers $ev 'http://localhost:4747/api/boards?name=MyProject'
Invoke-RestMethod -Method Patch -Headers $ev -ContentType 'application/json; charset=utf-8' -Body (@{ column_id = '<column-id>' } | ConvertTo-Json) http://localhost:4747/api/cards/<card-id>
Invoke-RestMethod -Method Post -Headers $ev -ContentType 'application/json; charset=utf-8' -Body (@{ text = 'What changed and why' } | ConvertTo-Json) http://localhost:4747/api/cards/<card-id>/events
```

## Finding the board

A project names its board in its own instructions (AGENTS.md or similar). Look it up by name:

- `GET /api/boards?name=<name>` → array of `{id, name}`; case-insensitive exact match. Names are not unique: if more than one board matches, ask the user which one. Without `?name=` it lists every board.
- If the project gives a board id instead, use it directly.

If no board exists and the user wants one, create it with `POST /api/boards` (see reference.md). To set a whole project up (the board, its `enhancement` / `bug` tags, the board workflow in the project's AGENTS.md, this skill), the user can run `evelane init <project folder> --board <name>`; it refuses a name other boards already match.

## Columns are per board

Do **not** assume column names or ids. Every board defines its own columns, and users rename, add, reorder and delete them. New boards get a starter set, but nothing should depend on it.

Read the columns from `GET /api/boards/:id` → `columns`, ordered by `position`. Each has an `id` (opaque string — use it in `column_id` fields), a `title` and a `color`. Pick a column by the role the project describes ("the in-progress column", "the review column"), matching on `title`. If the right column is unclear, ask.

`GET /api/boards/:id` returns `{board, columns, cards, tags, filters, themes, archived_count}` (themes: reference.md): every card on the board with its notes, ordered by column then position, each with `number` and `tag_ids`; the board's tags with a `count` of cards on the board and `archived` (true when the tag has cards and all of them are archived; it comes back on its own when one of them is restored or a card on the board gets it); archived cards are left out. It is the largest response and grows with every card: for the columns and tags add `?cards=0`, which leaves `cards` out and keeps the rest; then use card search below instead of reading the cards.

## Cards

Each card has two identifiers. `id` is global and is what every `/api/cards/:id` route takes. `number` is the card's number on its own board (1, 2, 3...; never reused after a delete): the UI shows it as `#number`, and that is what the user means by "#12". Map a number to an `id` with card search (`?number=12`); never send a number where an `id` is expected.

- `GET /api/boards/:id/cards` — card search: compact rows `{id, number, column_id, title, archived_at, tag_ids}`, without notes, in board order. Filters, all optional and combined with AND: `filter` (an expression, below), `q` (text in title or notes, case and accents ignored), `number` (`12` or `#12`), `column` (column id), `tag` (tag id; repeat it to require several), `archived` (`0` on the board, the default; `1` archived only; `all` both), `created_by` (who created the card, from its log: `human` or `human:<name>` for a person in the web UI, `agent` or `agent:<name>` for an agent, `agent-for` or `agent-for:<person>` for an agent acting on a person's behalf, `agent-own` for an agent on its own; names whole, case ignored; cards from before the log match none). Use it to find a card instead of reading the whole board or archive.
  Rows come a page at a time: `limit` (default 100, at most 1000) from `offset` (default 0). When more rows match, the response has the header `X-Evelane-Next-Offset: <n>` (`evelane api` prints it on stderr): ask again with `offset=<n>` for the next page. Narrow the search rather than paging through everything.
  `filter` takes terms ANDed together, `OR`, parentheses, `-` to negate: `tag:` (name or id), `column:` (id or title), `number:`, `created_by:` (as above), `archived:0|1|all` (when present it replaces the default `archived=0`), and plain words searched in title and notes. Only uppercase `OR`/`AND` are operators; quote values with spaces, parentheses or colons (a tag name wins over an id); `archived:` in the filter and the `archived` parameter together are a 400; at most 2000 characters and 50 levels of nesting. Example: `(tag:bug OR tag:enhancement) column:"To Do" "log in"`. An unknown tag or column or a bad expression is a 400 naming it
- `GET /api/cards/:id` — one card in full: `{id, board_id, number, column_id, position, title, notes, archived_at, display, tag_ids}`
- `POST /api/boards/:id/cards` — create `{title, notes?, column_id?, tag_ids?}` → the card with its `id` and `number`; without `column_id` the card goes to the board's first column, and an unknown one is refused (400); appended at the end; `?compact=1` returns the card without `notes`
- `PATCH /api/cards/:id` — `{title?, notes?, column_id?, position?, tag_ids?, archived?, display?}`; `display` is how the card shows on the board: `auto` (its column's setting, the default), `full` or `minified` (title only); a view setting, kept out of the log, undo and History, and back to `auto` when the card moves to another column; `position` is the 0-based index among the other cards of the target column (an integer, clamped); a card's `position` in responses is only an order (it may be fractional or negative, not an index); an unknown `column_id` is refused (400); sending `column_id` alone moves the card to the end of that column; `?compact=1` returns the card without `notes`; `tag_ids` replaces the whole tag list; `archived` is in reference.md
- `DELETE /api/cards/:id` — deletes the card and its log; agents don't: archive it with a log note on why (reference.md)

Tags are per board, at most 10 per card. Their ids and names are in the board response.
- `POST /api/boards/:id/tags` — create `{name, color?}`; names are unique per board (409); color defaults to one of the board's palette colors (reference.md)
- `PATCH /api/tags/:id` — `{name?, color?}`
- `DELETE /api/tags/:id` — also removes it from every card

## Card log

Each card has a log, oldest first, not included in the board response. The server writes automatic events itself (created, moved to another column, title, notes or tags changed, split, archived, restored); you add notes.

- `GET /api/cards/:id/events` — the card's notes; `?all=1` also returns the automatic events; `?last=N` only the newest N. Each entry is `{id, card_id, kind, text, author_kind, author, session, on_behalf_of, created_at, edited_at, …}`; `kind` is `note` for notes, otherwise the event's kind; times are UTC ISO 8601; who wrote it is set by the server: `author_kind` `human` for the web UI, with `author` the person's name (the `person_name` setting, reference.md), or `agent` for any other client (including you), with `author` and `session` from your headers (null when not sent)
- `POST /api/cards/:id/events` — add a note `{text}` (plain text) → the entry, 201

Editing and deleting notes: reference.md.

## Acting on the user's instruction

When a change is the user's decision and you only carry it out (the user approves and you move the card to the done column, the user tells you to add a log entry or retag a card), also send `X-Evelane-On-Behalf: user` with that request. The log then shows the change as `<your agent name>, for <person>` (`on_behalf_of` is the person's name), so it can be told apart from your own decisions. Don't send it for changes you decide yourself (moving a card to in-progress when you start work, your own progress notes). Any other value, empty included, is rejected (400) on every `/api` request, reads too.

Never send `X-Evelane-Client`: it is the web UI's own header, and the server counts a request as the person's only when the browser also marks it as coming from Evelane's page. The check keeps honest clients apart, it is not authentication: sending it misrepresents who you are.

## Workflow

The project's instructions (AGENTS.md or similar) decide the workflow: what each column means, which tags every card needs, when you act on the user's behalf. Follow them, and treat a tag they don't describe as having no agreed meaning. If they say nothing: move a card to the in-progress column when you start it, never to the done column on your own judgment, create cards only in the first column with exactly one kind tag (`enhancement` or `bug`), with the on-behalf header when the user asked for the card, never delete a card (archive it with a log note on why), after a split leave the epic card as the plan, and put each decision the user makes about a card on the board in the same turn, with `X-Evelane-On-Behalf: user`.

## Examples

`evelane api` with `EVELANE_SESSION` and `EVELANE_AGENT` set; each line is an independent example.

```sh
evelane api GET '/api/boards?name=MyProject'                          # find the board
evelane api GET '/api/boards/<board-id>?cards=0'                      # columns and tags, once
evelane api GET '/api/boards/<board-id>/cards?number=12'              # card #12
evelane api GET '/api/boards/<board-id>/cards?filter=tag:ux%20-tag:mobile%20-tag:desktop'   # ux cards without a platform
evelane api PATCH /api/cards/<card-id> '{"column_id":"<column-id>","position":0}'   # move to the top of a column
evelane api --on-behalf PATCH /api/cards/<card-id> '{"column_id":"<done-column-id>"}'   # the user approved
evelane api POST /api/boards/<board-id>/cards '{"title":"Task","column_id":"<column-id>","tag_ids":[<tag-id>]}'
evelane api POST /api/cards/<card-id>/events --file note.json         # {"text":"What changed and why"}
```
