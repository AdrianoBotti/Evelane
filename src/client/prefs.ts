// UI preferences kept across reloads.
export const PREF_BOARD = "evelane.board";

export const PREF_SIDEBAR_OPEN = "evelane.sidebarOpen";

export function getPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function removePref(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    // storage unavailable: nothing was saved
  }
}

export function setPref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable (private mode, quota): preferences just don't persist
  }
}
