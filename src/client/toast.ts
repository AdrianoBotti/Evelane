import { $, hide, show } from "./dom";
import { state } from "./state";

const TOAST_MS = 4000;

export function showToast(message: string, undo?: () => Promise<void>) {
  $("#toast-message").textContent = message;
  state.toastUndo = undo ?? null;
  $("#toast-undo").style.display = undo ? "" : "none";
  show($("#toast"));
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(hideToast, TOAST_MS);
}

export function hideToast() {
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = null;
  state.toastUndo = null;
  hide($("#toast"));
}
