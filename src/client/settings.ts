import { ServerError, api } from "./api";
import { renderBoard } from "./board";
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
    <section class="settings-section" aria-labelledby="settings-you">
      <h4 id="settings-you" class="section-label">You</h4>
      <div class="settings-field">
        <label class="settings-input">
          <span class="settings-label">Name</span>
          <input id="settings-name" class="popover-name" maxlength="100" autocomplete="off" spellcheck="false" aria-describedby="settings-name-hint" />
        </label>
        <p id="settings-name-hint" class="settings-hint">Shown in the log and History.</p>
      </div>
    </section>
    <section class="settings-section" aria-labelledby="settings-backups">
      <h4 id="settings-backups" class="section-label">Backups</h4>
      <div class="settings-field">
        <label class="settings-input">
          <span class="settings-label">Backup folder</span>
          <input id="settings-backup" class="popover-name" placeholder="None" autocomplete="off" spellcheck="false" aria-describedby="settings-backup-hint settings-error" />
        </label>
        <p id="settings-backup-hint" class="settings-hint">A full path. Gets a daily copy, kept 30 days.</p>
      </div>
      <p id="settings-error" class="settings-error" role="alert">${state.settingsError ? esc(state.settingsError) : ""}</p>
    </section>
    <section class="settings-section" aria-labelledby="settings-display">
      <h4 id="settings-display" class="section-label">Display</h4>
      <div class="settings-field">
        <button id="settings-themes" type="button" aria-describedby="settings-themes-hint"${state.current ? "" : " disabled"}>Themes of this board</button>
        <p id="settings-themes-hint" class="settings-hint">Custom colors, shown by the theme button's Custom.</p>
      </div>
      <div class="settings-field">
        <label class="checkbox-label settings-check"><input id="settings-controls-always" type="checkbox" aria-describedby="settings-controls-hint" />Always show card and column controls</label>
        <p id="settings-controls-hint" class="settings-hint">Otherwise they appear on hover.</p>
      </div>
      <div class="settings-field">
        <label class="checkbox-label settings-check"><input id="settings-created-by" type="checkbox" aria-describedby="settings-created-by-hint" />Show the "Created by" filter</label>
        <p id="settings-created-by-hint" class="settings-hint">Filter cards by who made them.</p>
      </div>
    </section>
    ${updateSectionHtml()}`;
  el.appendChild(box);
  wireUpdateSection(box);
  box.querySelector("#settings-themes")!.addEventListener("click", () => void openThemesView());
  for (const [id, key] of [
    ["#settings-controls-always", "controls_always"],
    ["#settings-created-by", "show_created_by"],
  ] as const) {
    const check = box.querySelector<HTMLInputElement>(id)!;
    check.checked = state.settings?.[key] ?? false;
    check.disabled = !state.settings;
    check.addEventListener("change", () => void saveSettings({ [key]: check.checked }));
  }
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
  applyDisplaySettings();
}

// The settings that change how the board looks: controls shown without
// hovering (a class on the page, style.css), and the "Created by" row.
function applyDisplaySettings() {
  document.documentElement.classList.toggle("controls-always", state.settings?.controls_always ?? false);
  if (state.view === "board" && state.current) renderBoard();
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
  if ("controls_always" in changes || "show_created_by" in changes) applyDisplaySettings();
  if (state.serverInfo) state.serverInfo.backup_dir = state.settings.backup_dir;
  if (state.popover?.kind === "settings") {
    // A typed field just saved shows the saved value; a switch keeps the
    // fields' unsaved drafts.
    state.settingsSaved = "person_name" in changes || "backup_dir" in changes;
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
