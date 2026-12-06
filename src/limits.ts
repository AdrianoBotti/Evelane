// Limits shared by the server, which enforces them, and the client, which
// tells the user before a request would be refused.

export const MAX_TAGS_PER_CARD = 10;

// The change journal keeps a board's newest changesets up to this many (and
// none older than 30 days); the History panel lists them all.
export const MAX_CHANGESETS_PER_BOARD = 100;
