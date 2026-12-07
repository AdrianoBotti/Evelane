## Board workflow

How this project tracks its work on its Evelane board. This section is generated from Evelane's board workflow template, between its markers: regenerate it rather than editing it here, and keep project-specific rules outside it. The `evelane` skill carries a minimal copy of it as the default for projects without their own rules.

### Board tracking

Track work on the project's board using the `evelane` skill. This project's board is **{{board}}**: find it with `GET /api/boards?name={{board_query}}`.

Each fact lives where it cannot go missing: where a card stands, decisions included, is its column (every card is in exactly one); who decided is the log (the server writes it); classification is tags, under the rules in **Tags**. The conversation happens in chat; the board is the durable record.

| Column | Means |
|---|---|
| **{{backlog}}** | proposed, not agreed |
| **{{todo}}** | agreed, not started |
| **{{doing}}** | being worked on, or finished and waiting for the user's approval |
| **{{done}}** | approved by the user |
| archived from any column but **{{done}}** | rejected or dropped; the reason is in a log note |

- Create cards only in **{{backlog}}**, including the card for a task the user asks for right now. A card the user asked for is created with the `X-Evelane-On-Behalf: user` header; one you propose on your own is created without it. The log's creation event is then the record of whose idea a card was: card search `created_by=agent-own` lists your own proposals, and the UI's filter "Created by" does the same.
- Pick work only from **{{todo}}**, or from **{{backlog}}** when the user explicitly names the card.
- Every decision the user makes about a card, in any words, lands on the board in the same turn, sent with the `X-Evelane-On-Behalf: user` header (see the skill) so the log shows it was theirs: agreed → **{{todo}}**; "work on #N" → **{{doing}}**; approved → **{{done}}**; rejected or dropped → archived, with a log note on why. Never make one of these moves on your own judgment, and don't ask again once the user has decided.
- Never send the `X-Evelane-Client` header: it marks the web UI, the person's own requests, and is not for agents. The on-behalf header is how a change is attributed to the user.
- Never delete a card. To drop one (a duplicate or a mistake included), archive it with a log note on why. (An agent rule only: the UI keeps its delete.)
- Starting a task: move its card to **{{doing}}** and leave it there until the user approves.
- Feedback rounds reuse the existing card. Genuinely new tasks get a new card.
- After a split, the epic card's own task is the plan: it waits in **{{doing}}** for the user's approval like any task, and the epic's tag carries the membership from then on.
- No gate cards and no "awaiting approval" text in notes: a card in **{{doing}}** is already waiting for the user.
- Update the board before reporting work as done, and end the report with one line listing the cards waiting in **{{doing}}** (`#number title`, the card's per-board number), so the user can approve several at once.

### Tags

Tags classify cards, for searching and filtering. They never record status or decisions: that is the column's and the log's job. Every dimension has a rule an agent can apply when tagging; where a missing tag can be detected (a card with no kind, for one), check it.

| Dimension | Tags | Rule |
|---|---|---|
| kind | `enhancement`, `bug` | exactly one on every card. A card with neither is a mistake: the board filter "without enhancement, without bug" lists them; card search `filter=-tag:enhancement -tag:bug` finds them |
| epic | `Phase N — …`, or a split epic's tag | the tag is the membership: a card is in the phase or epic exactly when it has the tag |

- Tag the kind on every card you create, and give a kind to any card missing one whenever you read the board (read it lean with `GET /api/boards/:id?cards=0`; the user may create cards in the UI without tags). Classifying is yours; it is not a decision.
- Mind the limit of 10 tags per card.
- Project-specific tag dimensions go in a section of their own, outside this one. A tag described in neither has no agreed meaning: ask the user before relying on it, and add it to the project's section once agreed.
