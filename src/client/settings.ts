import { ServerError, api } from "./api";
import { esc } from "./dom";
import { renderHistory } from "./history";
import { openThemesView } from "./themes";
import { closePopover, renderPopover } from "./popover";
import { state } from "./state";
import { showToast } from "./toast";
import type { Settings } from "./types";
import { updateSectionHtml, wireUpdateSection } from "./update";

export function renderSettingsPopover(el: HTMLElement) {
  const drafts = new Map<string, string>();
  if (!state.settingsSaved) {
    for (const input of el.querySelectorAll<HTMLInputElement>(".settings input")) drafts.set(input.id, input.value);
  }
  state.settingsSaved = false;
  const focusedId = (document.activeElement as HTMLElement | null)?.closest("#popover") ? document.activeElement!.id : "";
  el.innerHTML = "";
  el.setAttribute("aria-label", "Settings");
  const box = document.createElement("div");
  box.className = "settings";
  box.innerHTML = `
    <h3 class="settings-title">Settings</h3>
    <label class="settings-field">
      <span class="section-label">Your name</span>
      <input id="settings-name" class="popover-name" maxlength="100" autocomplete="off" spellcheck="false" aria-describedby="settings-name-hint" />
    </label>
    <p id="settings-name-hint" class="hint">How the log and History name you, and the person agents act for. Earlier entries keep the name they had.</p>
    <label class="settings-field">
      <span class="section-label">Backup folder</span>
      <input id="settings-backup" class="popover-name" placeholder="None" autocomplete="off" spellcheck="false" aria-describedby="settings-backup-hint settings-error" />
    </label>
    <p id="settings-backup-hint" class="hint">Another disk, a NAS or a synced folder, as a full path: it gets a copy of the latest snapshot of each day, kept for 30 days. Empty for none.</p>
    <div class="settings-field">
      <span class="section-label">Themes</span>
      <button id="settings-themes" type="button" aria-describedby="settings-themes-hint"${state.current ? "" : " disabled"}>Themes of this board</button>
    </div>
    <p id="settings-themes-hint" class="hint">Colors of your own for each board, with its palette: the theme button shows the board's active theme on Custom.</p>
    <p id="settings-error" class="settings-error" role="alert">${state.settingsError ? esc(state.settingsError) : ""}</p>
    ${updateSectionHtml()}`;
  el.appendChild(box);
  wireUpdateSection(box);
  box.querySelector("#settings-themes")!.addEventListener("click", () => void openThemesView());
  const name = box.querySelector<HTMLInputElement>("#settings-name")!;
  const folder = box.querySelector<HTMLInputElement>("#settings-backup")!;
  name.value = drafts.get(name.id) ?? state.settings?.person_name ?? "";
  folder.value = drafts.get(folder.id) ?? state.settings?.backup_dir ?? "";
  let saving = false;
  const commit = () => {
    if (saving || !state.settings) return;
    const changes: Partial<Settings> = {};
    const typedName = name.value.trim();
    if (typedName && typedName !== state.settings.person_name) changes.person_name = typedName;
    const typedFolder = folder.value.trim() || null;
    if (typedFolder !== state.settings.backup_dir) changes.backup_dir = typedFolder;
    if (Object.keys(changes).length === 0) return;
    saving = true;
    void saveSettings(changes).finally(() => (saving = false));
  };
  state.popoverCommit = commit;
  for (const input of [name, folder]) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        state.settingsError = null;
        closePopover({ focusAnchor: true, cancel: true });
      }
    });
  }
  if (focusedId) box.querySelector<HTMLElement>(`#${CSS.escape(focusedId)}`)?.focus();
  // An update button replaced by the next step (Check → Install) or disabled
  // while it runs: focus moves to the button there now, else to the popover,
  // so it stays open (tabbing out closes it).
  if (focusedId && !el.contains(document.activeElement)) {
    const next = box.querySelector<HTMLButtonElement>('button[id^="settings-update-"]:not(:disabled)');
    if (next) next.focus();
    else el.focus();
  }
}

export async function loadSettings() {
  state.settings = await api<Settings>("/api/settings");
}

async function saveSettings(changes: Partial<Settings>) {
  try {
    state.settings = await api<Settings>("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(changes),
    });
  } catch (e) {
    if (!(e instanceof ServerError)) throw e;
    state.settingsError = e.message;
    if (state.popover?.kind === "settings") renderPopover();
    else showToast(e.message);
    return;
  }
  state.settingsError = null;
  if (state.serverInfo) state.serverInfo.backup_dir = state.settings.backup_dir;
  if (state.popover?.kind === "settings") {
    state.settingsSaved = true;
    renderPopover();
  }
  if (state.view === "history" && state.current) renderHistory();
  showToast(
    "backup_dir" in changes
      ? state.settings.backup_dir
        ? "Backup folder set: the latest snapshot was copied there"
        : "Backup folder turned off"
      : "Settings saved",
  );
}
