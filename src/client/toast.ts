import { $, hide, show } from "./dom";
import { state } from "./state";

const TOAST_MS = 4000;

export function showToast(message: string, undo?: () => Promise<void>) {
  // An open modal window makes the rest of the page inert and covers it with
  // its backdrop: the toast goes inside the window, where it can be seen,
  // announced and clicked (wireModal puts it back when the window closes).
  const toast = $("#toast");
  const host = document.querySelector("dialog.modal[open]") ?? document.body;
  if (toast.parentElement !== host) host.append(toast);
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
