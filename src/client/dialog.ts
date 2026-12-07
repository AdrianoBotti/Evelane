import { $, hide, show } from "./dom";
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
    show($("#dialog"));
    cancel.focus(); // the safe choice is the default
  });
}

export function closeDialog(value: boolean) {
  hide($("#dialog"));
  const focus = state.dialogReturnFocus;
  state.dialogReturnFocus = null;
  if (focus?.isConnected) focus.focus();
  if (state.dialogResolve) {
    const r = state.dialogResolve;
    state.dialogResolve = null;
    r(value);
  }
}
