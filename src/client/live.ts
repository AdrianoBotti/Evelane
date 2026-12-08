import { api } from "./api";
import { loadBoard, refreshCards, renderBoard } from "./board";
import { dropDrawer } from "./drawer/drawer";
import { loadLog } from "./drawer/log";
import { resetFilters } from "./filters";
import { renderSidebar } from "./sidebar";
import { state } from "./state";
import type { Board } from "./types";

// ---------- Live refresh ----------
// The server streams a change event after every write, whoever made it (an
// agent over the API, another tab). Each one re-reads the boards and the open
// board, and redraws only what actually changed. A write that touched only a
// few cards says which (the event's `cards`): those are re-read and updated in
// place, not the whole board. A redraw would throw away a drag or a rename in
// progress, so it waits until the user is done.

const LIVE_DEBOUNCE_MS = 150;
// More cards than this and re-reading the board is as cheap.
const LIVE_CARDS_MAX = 30;

// What changed since the last refresh: the cards named by the events, or
// anything (the first event, or a write that touched more than cards).
let anyChange = true;
const changedCards = new Set<number>();

export const LIVE_RETRY_MS = 300;

export function liveBusy(): boolean {
  return (
    state.draggingId !== null ||
    state.draggingColId !== null ||
    state.resizingColId !== null ||
    state.popover !== null ||
    document.activeElement?.classList.contains("rename-input") === true ||
    document.activeElement?.id === "theme-name"
  );
}

export function scheduleLiveRefresh(delay = LIVE_DEBOUNCE_MS) {
  if (state.liveTimer) clearTimeout(state.liveTimer);
  state.liveTimer = setTimeout(() => {
    state.liveTimer = null;
    void liveRefresh();
  }, delay);
}

async function liveRefresh() {
  if (liveBusy()) return scheduleLiveRefresh(LIVE_RETRY_MS);
  const ids = [...changedCards];
  const everything = anyChange || ids.length > LIVE_CARDS_MAX;
  anyChange = false;
  changedCards.clear();
  try {
    if (!everything && ids.length > 0 && (await refreshCards(ids))) {
      // Log entries aren't in the card data.
      if (state.drawer?.mode === "edit" && state.drawer.cardId !== null && ids.includes(state.drawer.cardId)) void loadLog();
      return;
    }
    const list = await api<Board[]>("/api/boards");
    if (liveBusy()) return scheduleLiveRefresh(LIVE_RETRY_MS);
    const boardsChanged = JSON.stringify(list) !== JSON.stringify(state.boards);
    state.boards = list;
    if (state.current && !state.boards.some((b) => b.id === state.current!.board.id)) {
      // The open board was deleted elsewhere.
      dropDrawer();
      state.current = null;
      resetFilters();
      if (state.boards.length > 0) {
        await loadBoard(state.boards[0].id);
      } else {
        renderSidebar();
        renderBoard();
      }
      return;
    }
    if (!state.current && state.boards.length > 0) {
      // No board was open and one was created elsewhere: open it, as at startup.
      await loadBoard(state.boards[0].id);
      return;
    }
    if (boardsChanged) {
      if (state.current) state.current.board.name = state.boards.find((b) => b.id === state.current!.board.id)!.name;
      renderSidebar();
      renderBoard();
    }
    const redrawn = state.current ? await loadBoard(state.current.board.id, { ifChanged: true }) : false;
    // Log entries aren't in the board data; a redraw already reloaded the log.
    if (!redrawn && state.drawer?.mode === "edit") void loadLog();
  } catch {
    // the server may be restarting; the stream reconnects and asks again
    anyChange = true;
  }
}

export function watchChanges() {
  if (typeof EventSource === "undefined") return;
  const source = new EventSource("/api/changes");
  // The first event comes on every (re)connect, so changes missed while
  // disconnected are picked up too.
  source.addEventListener("change", (e) => {
    const { cards } = JSON.parse((e as MessageEvent<string>).data) as { cards?: number[] };
    if (cards) for (const id of cards) changedCards.add(id);
    else anyChange = true;
    scheduleLiveRefresh();
  });
}
