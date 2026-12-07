import { ServerError, api } from "./api";
import { esc } from "./dom";
import { renderPopover } from "./popover";
import { state } from "./state";
import type { UpdateCheck, UpdateState } from "./types";

// ---------- Updates, in Settings ----------
// On demand only: GitHub is asked when the person presses Check for updates,
// never on its own (README: nothing leaves your machine unless asked).

const RESTART_POLL_MS = 1000;
const RESTART_WAIT_MS = 90_000;

function setUpdate(next: UpdateState) {
  state.update = next;
  if (state.popover?.kind === "settings") renderPopover();
}

const failure = (e: unknown) =>
  e instanceof ServerError ? e.message : e instanceof TypeError ? "Can't reach the server." : String(e);

// The Updates part of the Settings popover.
export function updateSectionHtml(): string {
  const version = state.appVersion;
  const u = state.update;
  let status = "";
  let action = "";
  let alert = "";
  if (version === "dev") {
    status = "Updates are off for development builds: this one was built from source.";
  } else if (u.phase === "checking") {
    status = "Asking GitHub for the latest release…";
    action = `<button id="settings-update-check" type="button" disabled>Checking…</button>`;
  } else if (u.phase === "checked" && u.check.available) {
    const notes = u.check.notes_url
      ? ` <a href="${esc(u.check.notes_url)}" target="_blank" rel="noreferrer">What's new</a>`
      : "";
    status = `Evelane ${esc(u.check.latest)} is available; this is ${esc(u.check.current)}.${notes} Installing takes a snapshot first, then restarts Evelane.`;
    action = `<button id="settings-update-install" type="button">Install and restart</button>`;
  } else if (u.phase === "checked") {
    status = `Evelane ${esc(u.check.current)} is the latest version.`;
    action = `<button id="settings-update-check" type="button">Check again</button>`;
  } else if (u.phase === "installing") {
    status = `Downloading and checking Evelane ${esc(u.version)}…`;
    action = `<button id="settings-update-install" type="button" disabled>Installing…</button>`;
  } else if (u.phase === "restarting") {
    status = `Evelane ${esc(u.version)} is installed: restarting. The page reloads when it is back.`;
  } else {
    status = version ? `This is Evelane ${esc(version)}. Checking asks GitHub for the latest release.` : "Checking asks GitHub for the latest release.";
    action = `<button id="settings-update-check" type="button">Check for updates</button>`;
    if (u.phase === "failed") alert = esc(u.message);
  }
  return `
    <div class="settings-field" role="group" aria-labelledby="settings-update-label">
      <span id="settings-update-label" class="section-label">Updates</span>
      <p id="settings-update-status" class="hint" aria-live="polite">${status}</p>
      <p class="settings-error" role="alert">${alert}</p>
      ${action ? `<div class="popover-actions">${action}</div>` : ""}
    </div>`;
}

export function wireUpdateSection(box: HTMLElement) {
  box.querySelector("#settings-update-check")?.addEventListener("click", () => void checkForUpdates());
  box.querySelector("#settings-update-install")?.addEventListener("click", () => void installUpdate());
}

async function checkForUpdates() {
  setUpdate({ phase: "checking" });
  try {
    setUpdate({ phase: "checked", check: await api<UpdateCheck>("/api/update") });
  } catch (e) {
    setUpdate({ phase: "failed", message: failure(e) });
  }
}

async function installUpdate() {
  if (state.update.phase !== "checked") return;
  const version = state.update.check.latest;
  setUpdate({ phase: "installing", version });
  let installed: string;
  try {
    installed = (await api<{ version: string }>("/api/update", { method: "POST" })).version;
  } catch (e) {
    setUpdate({ phase: "failed", message: failure(e) });
    return;
  }
  setUpdate({ phase: "restarting", version: installed });
  await waitForVersion(installed);
}

// Reloads the page once the server answers as the new version.
async function waitForVersion(version: string) {
  const deadline = Date.now() + RESTART_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, RESTART_POLL_MS));
    try {
      const v = await api<{ version: string }>("/api/version");
      if (v.version === version) {
        location.reload();
        return;
      }
    } catch {
      // down while it restarts
    }
  }
  setUpdate({
    phase: "failed",
    message:
      `Evelane ${version} didn't come back. See evelane.log in the data folder. To go back to the previous version: ` +
      "stop Evelane if it is running, then run evelane rollback; if the new program won't run at all, rename evelane.old " +
      "back to evelane (on Windows evelane.old.exe to evelane.exe) next to it, and start it.",
  });
}
