import { api, revertChange, write } from "./api";
import { loadBoard, renameBoard, renderBoard } from "./board";
import { confirmDialog } from "./dialog";
import { $, makeRenameInput } from "./dom";
import { resetFilters } from "./filters";
import { PREF_SIDEBAR_OPEN, setPref } from "./prefs";
import { state } from "./state";
import { showToast } from "./toast";
import type { Board } from "./types";

// ---------- Rendering ----------

export function renderSidebar() {
  const list = $("#board-list");
  // A redraw (a change from another client) keeps the keyboard focus on the
  // same control of the same board. An open rename input is dropped, as before.
  const focused = document.activeElement as HTMLElement | null;
  const keep = focused && list.contains(focused) && focused.tagName === "BUTTON"
    ? { board: focused.closest<HTMLElement>(".board-item")?.dataset.board, cls: focused.className }
    : null;
  list.innerHTML = "";
  for (const b of state.boards) {
    const li = document.createElement("li");
    li.className = "board-item" + (state.current?.board.id === b.id ? " active" : "");
    li.dataset.board = String(b.id);
    const name = document.createElement("button");
    name.className = "board-name";
    name.textContent = b.name;
    name.title = b.name;
    name.addEventListener("click", () => {
      closeOverlaySidebar();
      void loadBoard(b.id);
    });
    const rename = document.createElement("button");
    rename.className = "board-rename";
    rename.textContent = "✎";
    rename.title = "Rename board";
    rename.addEventListener("click", (e) => {
      e.stopPropagation();
      const input = makeRenameInput(
        b.name,
        (newName) => void renameBoard(b.id, newName),
        () => renderSidebar(),
      );
      input.setAttribute("aria-label", "Board name");
      li.replaceChild(input, name);
      input.focus();
      input.select();
    });
    const del = document.createElement("button");
    del.className = "board-delete";
    del.textContent = "×";
    del.title = "Delete board";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      const message = "Its columns, cards and tags are deleted with it.";
      if (!(await confirmDialog(`Delete board "${b.name}"?`, message))) return;
      const changeset = await write(`/api/boards/${b.id}`, { method: "DELETE" });
      await refreshBoards();
      if (state.current?.board.id === b.id) {
        state.current = null;
        resetFilters();
      }
      renderSidebar();
      renderBoard();
      if (changeset === null) return;
      showToast(`Board "${b.name}" deleted`, async () => {
        await revertChange(changeset);
        await refreshBoards();
        await loadBoard(b.id);
      });
    });
    li.append(name, rename, del);
    list.appendChild(li);
  }
  if (keep?.board) list.querySelector<HTMLElement>(`[data-board="${keep.board}"] .${CSS.escape(keep.cls)}`)?.focus();
}

// ---------- Actions ----------

export async function refreshBoards() {
  state.boards = await api<Board[]>("/api/boards");
}

// On a phone the sidebar slides over the board (style.css, same breakpoint):
// choosing a board, tapping outside it or Esc closes it. That close is not
// saved: the saved preference is the one set with the toggle.
const overlaySidebar = () => matchMedia("(max-width: 720px)").matches;

export function setSidebarOpen(open: boolean) {
  $("#sidebar").classList.toggle("collapsed", !open);
  syncSidebarToggle();
  setPref(PREF_SIDEBAR_OPEN, open ? "1" : "0");
}

// The toggle tells assistive tech whether the sidebar it controls is open; every
// path that opens or closes the sidebar calls this.
export function syncSidebarToggle() {
  $("#sidebar-toggle").setAttribute("aria-expanded", String(!$("#sidebar").classList.contains("collapsed")));
}

export function overlaySidebarOpen() {
  return overlaySidebar() && !$("#sidebar").classList.contains("collapsed");
}

export function closeOverlaySidebar() {
  if (!overlaySidebarOpen()) return;
  $("#sidebar").classList.add("collapsed");
  syncSidebarToggle();
}

// The tap that closes the overlay only closes it: its click doesn't reach
// what was under it.
export function swallowNextClick() {
  const swallow = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => document.removeEventListener("click", swallow, true), 600);
}
