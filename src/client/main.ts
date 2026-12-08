import { ServerError, api } from "./api";
import { toggleArchiveView } from "./archive";
import { editBoardTitle, loadBoard, renderBoard } from "./board";
import { closeDialog, modalOpen, wireModal } from "./dialog";
import { $ } from "./dom";
import { closeDrawer, wireDrawer } from "./drawer/drawer";
import { closeSplit, confirmSplit } from "./drawer/split";
import { renderTagChips } from "./drawer/tags";
import { SEARCH_DEBOUNCE_MS, setSearch } from "./filters";
import { watchTagFit } from "./fit";
import { toggleHistoryView } from "./history";
import { undoKey, undoRedo } from "./keyboard";
import { evenColumnWidths } from "./layout";
import { watchChanges } from "./live";
import { closePopover, popoverAnchor, positionPopover, togglePopover } from "./popover";
import { PREF_BOARD, PREF_SIDEBAR_OPEN, getPref } from "./prefs";
import { loadSettings } from "./settings";
import { closeOverlaySidebar, overlaySidebarOpen, refreshBoards, renderSidebar, setSidebarOpen, swallowNextClick, syncSidebarToggle } from "./sidebar";
import { state } from "./state";
import { PREF_THEME, applyTheme, cycleTheme, onThemeColorsChange, systemLight } from "./theme";
import { closeThemesView } from "./themes";
import { hideToast, showToast } from "./toast";
import type { Board } from "./types";

function wire() {
  $("#drawer-column").addEventListener("click", () => {
    if (state.drawer) togglePopover({ kind: "move", id: state.drawer.cardId ?? 0 });
  });
  $("#theme-toggle").addEventListener("click", cycleTheme);
  // Under a Custom theme, column and tag colors follow its palette.
  onThemeColorsChange(() => renderBoard());
  const reapply = () => {
    applyTheme();
    renderBoard();
  };
  systemLight.addEventListener("change", reapply);
  // A choice made in another tab applies here too.
  window.addEventListener("storage", (e) => {
    if (e.key === PREF_THEME || e.key === null) reapply();
  });
  $("#themes-back").addEventListener("click", () => void closeThemesView());

  $("#sidebar-toggle").addEventListener("click", () => {
    setSidebarOpen($("#sidebar").classList.contains("collapsed"));
  });
  $("#settings-toggle").addEventListener("click", () => {
    if (state.popover?.kind !== "settings") state.settingsError = null; // a fresh start
    togglePopover({ kind: "settings", id: 0 });
  });

  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!overlaySidebarOpen() || (e.target as Element).closest("#sidebar, #sidebar-toggle, #popover")) return;
      closeOverlaySidebar();
      swallowNextClick();
    },
    true,
  );

  $("#board-title").addEventListener("click", () => {
    if (state.current) editBoardTitle(state.current.board);
  });

  const form = $("#new-board-form");
  $<HTMLInputElement>("#new-board-name").addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    const input = e.target as HTMLInputElement;
    input.value = "";
    input.blur();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>("#new-board-name");
    const name = input.value.trim();
    if (!name) return;
    const board = await api<Board>("/api/boards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    input.value = "";
    await refreshBoards();
    renderSidebar();
    await loadBoard(board.id);
  });

  wireDrawer();

  $("#tag-search").addEventListener("input", () => renderTagChips());

  $("#split-cancel").addEventListener("click", closeSplit);
  $("#split-confirm").addEventListener("click", () => void confirmSplit());
  // Enter splits; in the task list, where Enter starts a new task, Ctrl+Enter.
  $("#split-modal").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    const t = e.target as HTMLElement;
    if (t.tagName === "BUTTON" || t.tagName === "SELECT") return; // they act on Enter themselves
    if (t.tagName === "TEXTAREA" && !e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    void confirmSplit();
  });

  $("#archive-toggle").addEventListener("click", () => void toggleArchiveView());
  $("#even-widths").addEventListener("click", () => void evenColumnWidths());
  $("#history-toggle").addEventListener("click", () => void toggleHistoryView());
  $("#toast-undo").addEventListener("click", async () => {
    const undo = state.toastUndo;
    hideToast();
    if (!undo) return;
    try {
      await undo();
    } catch (e) {
      showToast(`Undo failed: ${e instanceof Error ? e.message : e}`);
      if (state.current) await loadBoard(state.current.board.id);
    }
  });
  // The popover closes on a press outside it (its own button toggles it), and
  // follows its anchor when the board scrolls or the window resizes.
  document.addEventListener(
    "pointerdown",
    (e) => {
      const target = e.target as Element;
      state.pressClosedPopover = false;
      if (!state.popover || target.closest("#popover, .modal")) return;
      const anchor = popoverAnchor(state.popover);
      if (anchor && anchor.contains(target)) return;
      closePopover();
      state.pressClosedPopover = true;
    },
    true,
  );
  // Tabbing out of the popover closes it, saving a typed name.
  $("#popover").addEventListener("focusout", () => {
    // Checked once focus has settled: a rebuild puts it back inside, and
    // tabbing past the last control leaves it on the page (no relatedTarget).
    setTimeout(() => {
      if (!state.popover) return;
      const now = document.activeElement;
      if (now?.closest("#popover") || popoverAnchor(state.popover)?.contains(now)) return;
      closePopover();
    });
  });
  document.addEventListener("scroll", () => positionPopover(), true);
  window.addEventListener("resize", () => positionPopover());
  // The windows: Escape, a click on the backdrop and their own buttons all
  // close them through the same path.
  wireModal($<HTMLDialogElement>("#dialog"), () => closeDialog(false));
  wireModal($<HTMLDialogElement>("#split-modal"), closeSplit);

  const searchInput = $<HTMLInputElement>("#board-search");
  // Redraw once typing pauses: a full redraw per keystroke is slow on big boards.
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  searchInput.addEventListener("input", () => {
    state.search = searchInput.value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      renderBoard();
    }, SEARCH_DEBOUNCE_MS);
  });
  // Escape clears the search first, then leaves the box; it never reaches the
  // drawer or a modal while the box has focus.
  searchInput.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    if (searchInput.value) {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = null;
      setSearch("");
      renderBoard();
    } else {
      searchInput.blur();
    }
  });
  document.addEventListener("keydown", (e) => {
    const action = undoKey(e);
    if (!action || !state.current) return;
    const el = document.activeElement as HTMLElement | null;
    if (el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))) return;
    if (modalOpen()) return;
    e.preventDefault();
    void undoRedo(action);
  });

  // "/" focuses the search box, unless the user is typing or a modal is open.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || !state.current) return;
    const el = document.activeElement as HTMLElement | null;
    if (el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))) return;
    if (modalOpen()) return;
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  });

  // A click outside the drawer closes it, like the close button. Clicks that
  // open a card (a card, a column's +) switch the drawer instead, and so does
  // anything in the archive table (a row, a sort header, Restore); overlays above it (modals, the toast, and any click that opens a
  // modal), the search box and the
  // sidebar (a board switch handles the drawer itself) keep it. Buttons that
  // stop propagation (a card's archive and delete, Restore) act on their own
  // item and leave it too. The press must start outside: selecting text in the
  // drawer and letting go over the board is not a click outside. Keyboard
  // clicks (detail 0) have no press and never count. A new card with a typed
  // title stays open, since closing it without Enter would drop the title.
  let pressedOutside = false;
  document.addEventListener(
    "pointerdown",
    (e) => {
      pressedOutside = !(e.target as Element).closest("#drawer");
    },
    true,
  );
  document.addEventListener("click", (e) => {
    if (!state.drawer || !pressedOutside || state.pressClosedPopover || e.detail === 0) return;
    // The path, not the target's ancestors: the click may have removed its
    // target (a popover rebuilt or closed by its own button).
    const keep = "#drawer, .card, .archive-table, [data-add], .modal, #popover, #toast, #board-search-box, #sidebar";
    if (e.composedPath().some((n) => n instanceof Element && n.matches(keep))) return;
    // The click opened a window or a popover: it sits above the drawer, which stays.
    if (modalOpen() || state.popover) return;
    if (state.drawer.mode === "create" && $<HTMLTextAreaElement>("#card-title").value.trim()) return;
    void closeDrawer();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    // A window handles its own Escape (wireModal); nothing under it reacts.
    if (modalOpen()) return;
    // The settings popover sits above the phone's sidebar it opened from.
    if (state.popover?.kind === "settings") closePopover({ focusAnchor: true, cancel: true });
    else if (overlaySidebarOpen()) closeOverlaySidebar();
    else if (state.popover) closePopover({ focusAnchor: true, cancel: true });
    else if (state.drawer) void closeDrawer({ refocus: true });
  });
}

// A request that failed and nobody caught: show the server's reason and redraw
// from the server, so the screen doesn't keep a change that never happened.
window.addEventListener("unhandledrejection", (e) => {
  e.preventDefault();
  const reason = e.reason;
  console.error(reason);
  if (reason instanceof ServerError && reason.message) showToast(reason.message);
  else if (reason instanceof TypeError) showToast("Can't reach the server.");
  else showToast("Something went wrong; the board was reloaded.");
  if (state.current) void loadBoard(state.current.board.id).catch(() => {});
});

async function showAppVersion() {
  try {
    const { version } = await api<{ version: string }>("/api/version");
    state.appVersion = version;
    $("#sidebar-version").textContent = `Evelane ${version}`;
  } catch {
    // the line is decoration: leave it empty
  }
}

async function init() {
  wire();
  watchTagFit();
  void showAppVersion();
  void loadSettings().catch(() => {});
  applyTheme();
  if (getPref(PREF_SIDEBAR_OPEN) === "1") $("#sidebar").classList.remove("collapsed");
  syncSidebarToggle();
  await refreshBoards();
  renderSidebar();
  if (state.boards.length > 0) {
    const saved = Number(getPref(PREF_BOARD));
    const board = state.boards.find((b) => b.id === saved) ?? state.boards[0];
    await loadBoard(board.id);
  } else {
    renderBoard();
  }
  watchChanges();
}

void init();
