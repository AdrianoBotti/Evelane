import { $ } from "./dom";
import { popoverButton } from "./popover";
import { state } from "./state";

// ---------- Dialogs ----------

// The one window left besides split: confirming a board's deletion, the one
// delete whose Undo goes when the toast does (the board leaves the screen). Both
// share the layout: a title, a line of text, then Cancel and the action.
export function confirmDialog(title: string, message: string, confirmLabel = "Delete"): Promise<boolean> {
  return new Promise((resolve) => {
    state.dialogResolve = resolve;
    state.dialogReturnFocus = document.activeElement as HTMLElement | null;
    $("#dialog-title").textContent = title;
    $("#dialog-message").textContent = message;
    const actions = $("#dialog-actions");
    actions.innerHTML = "";
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    const cancel = popoverButton("Cancel", () => closeDialog(false));
    const confirm = popoverButton(confirmLabel, () => closeDialog(true), "danger");
    actions.append(spacer, cancel, confirm);
    $<HTMLDialogElement>("#dialog").showModal();
    cancel.focus(); // the safe choice is the default
  });
}

// Runs again on the dialog's close event (wireModal), where it finds nothing left to do.
export function closeDialog(value: boolean) {
  const dialog = $<HTMLDialogElement>("#dialog");
  if (dialog.open) dialog.close();
  const focus = state.dialogReturnFocus;
  state.dialogReturnFocus = null;
  if (focus?.isConnected) focus.focus();
  if (state.dialogResolve) {
    const r = state.dialogResolve;
    state.dialogResolve = null;
    r(value);
  }
}

// The windows are native <dialog>s opened with showModal(): the page behind is
// inert and Escape closes them. A modal window is open, so the page's own keys
// (undo, "/", Escape for the drawer) leave it alone.
export function modalOpen(): boolean {
  return document.querySelector("dialog.modal[open]") !== null;
}

const FOCUSABLE = "button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])";

// One close path for a window: Escape (the native close), a click on the
// backdrop and its own buttons all end in onClose, which must be safe to call
// twice. Tab and Shift+Tab wrap around inside it instead of leaving for the
// browser's toolbar.
export function wireModal(dialog: HTMLDialogElement, onClose: () => void) {
  dialog.addEventListener("close", () => {
    const toast = document.getElementById("toast");
    if (toast && dialog.contains(toast)) document.body.append(toast); // showToast moved it in
    onClose();
  });
  // The window's box is all card (style.css): a click on the dialog itself is
  // on the backdrop. A text selection dragged from inside out to the backdrop
  // also clicks the dialog, so the press must have been on the backdrop too.
  let pressedOnBackdrop = false;
  dialog.addEventListener("pointerdown", (e) => {
    pressedOnBackdrop = e.target === dialog;
  });
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog && pressedOnBackdrop) onClose();
  });
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || e.altKey || e.ctrlKey || e.metaKey) return;
    const items = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) => !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0,
    );
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !dialog.contains(active))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !dialog.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  });
}
