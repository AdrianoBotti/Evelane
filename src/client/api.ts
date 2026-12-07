import { loadBoard } from "./board";
import { state } from "./state";
import type { Changeset } from "./types";

// Every request says it comes from the web UI, so the card log credits the
// person (the person_name setting).
export function send(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("X-Evelane-Client", "web");
  return fetch(url, { ...init, headers });
}

// A refused or failed request: the message is the server's own text.
export class ServerError extends Error {}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await send(url, init);
  if (!r.ok) throw new ServerError(await r.text());
  return r.json() as Promise<T>;
}

// A write whose changeset the toast can offer to undo. Throws the server's
// reason when it fails; returns the changeset id (null if nothing changed).
export async function write(url: string, init: RequestInit): Promise<number | null> {
  const r = await send(url, init);
  if (!r.ok) throw new ServerError(await r.text());
  const id = r.headers.get("X-Evelane-Changeset");
  return id ? Number(id) : null;
}

// Reverts one changeset; throws the server's reason when it is refused.
export async function revertChange(id: number): Promise<Changeset> {
  const r = await send(`/api/changesets/${id}/revert`, { method: "POST" });
  if (!r.ok) throw new ServerError(await r.text());
  return ((await r.json()) as { changeset: Changeset }).changeset;
}

// The toast's Undo for a changeset: reverts it, then redraws the board.
export function undoChange(id: number | null, boardId: number): (() => Promise<void>) | undefined {
  if (id === null) return undefined;
  return async () => {
    await revertChange(id);
    if (state.current?.board.id === boardId) await loadBoard(boardId);
  };
}
