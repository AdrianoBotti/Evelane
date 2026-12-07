import { MAX_CHANGESETS_PER_BOARD } from "../limits";
import { api, revertChange, undoChange } from "./api";
import { loadBoard } from "./board";
import { $, actorHtml, esc, plural, sessionTitle } from "./dom";
import { closeDrawer } from "./drawer/drawer";
import { formatTime } from "./drawer/log";
import { state } from "./state";
import { showToast } from "./toast";
import type { Changeset, Snapshot } from "./types";

// ---------- History ----------

const SNAPSHOT_REASONS: Record<string, string> = {
  start: "Server start",
  migrate: "Before upgrading the database",
  hourly: "Hourly",
  manual: "Taken by hand",
  "delete-board": "Before deleting a board",
  "delete-column": "Before deleting a column",
  "delete-tag": "Before deleting a tag",
  archive: "Before archiving cards",
  restore: "Before a restore",
  "cli-restore": "Before a full restore",
  move: "Before moving to the data folder",
  update: "Before updating Evelane",
};

// Like the archive: a panel in place of the columns. Recent changes first,
// one row each with Revert, then the snapshots.
export function renderHistory() {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const main = $("#board-content");
  const changeRows = state.changesets
    .map((cs) => {
      const action =
        cs.reverted_by !== null
          ? `<span class="reverted">${cs.kind === "undo" ? "Redone" : "Undone"}</span>`
          : `<button type="button" data-revert="${cs.id}" aria-label="Revert: ${esc(cs.summary)}">Revert</button>`;
      return `
    <tr class="history-row">
      <td class="col-when"><time datetime="${esc(cs.at)}">${esc(formatTime(cs.at))}</time></td>
      <td class="col-who"${sessionTitle(cs.session)}>${actorHtml(cs.author_kind, cs.author, cs.on_behalf_of)}</td>
      <td class="col-what">${esc(cs.summary)}</td>
      <td class="col-actions">${action}</td>
    </tr>`;
    })
    .join("");
  const rows = state.snapshots
    .map((s) => {
      const cards = s.boards.find((b) => b.id === boardId)?.cards ?? 0;
      return `
    <tr class="history-row">
      <td class="col-when"><time datetime="${esc(s.created_at)}">${esc(formatTime(s.created_at))}</time></td>
      <td class="col-reason">${esc(SNAPSHOT_REASONS[s.reason] ?? s.reason)}</td>
      <td class="col-cards">${plural(cards)}</td>
      <td class="col-actions"><button type="button" data-snapshot-restore="${esc(s.id)}" aria-label="Restore this board to ${esc(formatTime(s.created_at))}">Restore</button></td>
    </tr>`;
    })
    .join("");
  main.innerHTML = `
    <div class="archive-view history-view">
      <section class="history-section changes-section" aria-labelledby="changes-heading">
      <div class="archive-header">
        <h3 id="changes-heading">Recent changes <span class="count">${state.changesets.length}</span></h3>
      </div>
      <p class="history-hint">Changes to this board from everyone, newest first: the last ${MAX_CHANGESETS_PER_BOARD}, from the past 30 days at most. Revert undoes one change, unless what it changed has changed again since. Ctrl+Z and Ctrl+Shift+Z undo and redo your own.</p>
      ${
        state.changesets.length === 0
          ? `<div class="empty">No changes to this board yet.</div>`
          : `<table class="archive-table history-table changes-table"><thead><tr>
              <th class="col-when" scope="col">When</th>
              <th class="col-who" scope="col">Who</th>
              <th class="col-what" scope="col">What</th>
              <th class="col-actions" scope="col"></th>
            </tr></thead><tbody>${changeRows}</tbody></table>`
      }
      </section>
      <section class="history-section snapshots-section" aria-labelledby="snapshots-heading">
      <div class="archive-header">
        <h3 id="snapshots-heading">Snapshots <span class="count">${state.snapshots.length}</span></h3>
        <span class="spacer"></span>
        <button type="button" data-snapshot-take>Take snapshot</button>
      </div>
      <p class="history-hint">Copies of the whole database, taken at start when something changed, hourly and before deletes. Restore puts back this board only, as it was then; other boards stay as they are.</p>
      ${
        state.snapshotFailure
          ? `<p class="history-warning snapshot-failure" role="alert">The latest snapshot (${esc(
              (SNAPSHOT_REASONS[state.snapshotFailure.reason] ?? state.snapshotFailure.reason).toLowerCase(),
            )}, ${esc(formatTime(state.snapshotFailure.at))}) failed: ${esc(state.snapshotFailure.error ?? "")}. Check the free space in the data folder, then take one by hand.</p>`
          : ""
      }
      ${
        state.serverInfo?.data_dir
          ? `<p class="history-hint data-dir">Data folder: <span class="path">${esc(state.serverInfo.data_dir)}</span>. ${
              state.serverInfo.backup_dir
                ? `Daily copies in <span class="path">${esc(state.serverInfo.backup_dir)}</span>`
                : "No daily copies to another folder: set a backup folder in Settings, the cog at the top of the sidebar"
            }.</p>`
          : ""
      }
      ${state.serverInfo ? `<p class="history-hint app-version">Evelane ${esc(state.serverInfo.version)}</p>` : ""}
      ${
        state.snapshots.length === 0
          ? `<div class="empty">No snapshots of this board yet.</div>`
          : `<table class="archive-table history-table snapshots-table"><thead><tr>
              <th class="col-when" scope="col">Taken</th>
              <th class="col-reason" scope="col">Why</th>
              <th class="col-cards" scope="col">Cards</th>
              <th class="col-actions" scope="col"></th>
            </tr></thead><tbody>${rows}</tbody></table>`
      }
      </section>
    </div>
  `;
  main.querySelector<HTMLButtonElement>("[data-snapshot-take]")!.addEventListener("click", () => void takeSnapshot());
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-snapshot-restore]")) {
    b.addEventListener("click", () => void restoreSnapshot(state.snapshots.find((s) => s.id === b.dataset.snapshotRestore)!));
  }
  for (const b of main.querySelectorAll<HTMLButtonElement>("[data-revert]")) {
    b.addEventListener("click", () => void revertFromHistory(Number(b.dataset.revert)));
  }
}

// Revert from the History panel; the toast offers to revert the revert.
async function revertFromHistory(id: number) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  let done: Changeset;
  try {
    done = await revertChange(id);
  } catch (e) {
    showToast(e instanceof Error ? e.message : String(e));
    await loadBoard(boardId);
    return;
  }
  await loadBoard(boardId);
  showToast(done.summary, undoChange(done.id, boardId));
  // The row's button is gone: keep the keyboard in the list.
  if (document.activeElement === document.body) $("#board-content").querySelector<HTMLElement>("[data-revert]")?.focus();
}

export async function toggleHistoryView() {
  if (!state.current) return;
  if (state.view === "archive" && state.drawer?.archived) await closeDrawer();
  state.view = state.view === "history" ? "board" : "history";
  await loadBoard(state.current.board.id);
}

async function takeSnapshot() {
  if (!state.current) return;
  try {
    await api("/api/snapshots", { method: "POST" });
  } catch {
    showToast("The snapshot could not be taken.");
  }
  await loadBoard(state.current.board.id);
}

// No confirm: the server snapshots the present first, and the toast's Undo
// restores that.
async function restoreSnapshot(snap: Snapshot) {
  if (!state.current) return;
  const boardId = state.current.board.id;
  const restore = (id: string) =>
    api<{ snapshot: Snapshot }>(`/api/snapshots/${encodeURIComponent(id)}/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ board_id: boardId }),
    });
  let undoTo: Snapshot;
  try {
    undoTo = (await restore(snap.id)).snapshot;
  } catch {
    showToast("The board could not be restored.");
    await loadBoard(boardId);
    return;
  }
  await loadBoard(boardId);
  showToast(`Board restored to ${formatTime(snap.created_at)}`, async () => {
    try {
      await restore(undoTo.id);
    } catch {
      showToast("Undo failed. Restore the snapshot taken before the restore.");
    }
    if (state.current?.board.id === boardId) await loadBoard(boardId); // else the feed redraws it
  });
}
