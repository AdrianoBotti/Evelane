import { mutedTextReads, TAG_PALETTE } from "../palette";
import { state } from "./state";
import type { ActorKind } from "./types";

// "[Agent] claude-code/opus, for Ada" when an agent acted on the person's instruction.
// As HTML: an agent's name follows an "Agent" badge, so an agent can't pass for
// the person by taking their name; the badge is text, so it is read out too.
export function actorHtml(kind: ActorKind, name: string | null, onBehalfOf: string | null): string {
  const who =
    kind === "agent" ? `<span class="actor-kind">Agent</span>${name ? ` ${esc(name)}` : ""}` : esc(name ?? "You");
  return onBehalfOf ? `${who}, for ${esc(onBehalfOf)}` : who;
}

// The agent's session, as a tooltip on its name.
export function sessionTitle(session: string | null): string {
  return session ? ` title="Session ${esc(session)}"` : "";
}

export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

// A column's or tag's color as the board paints it: under a Custom theme, a
// palette slot's color is shown as the theme's color for that slot.
export function safeColor(c: string): string {
  if (!HEX_COLOR_RE.test(c)) return TAG_PALETTE[0];
  return state.slotMap.get(c.toLowerCase()) ?? c;
}

// Classes for a chip of this color whose count would not read in muted text
// in one of the themes (style.css, .strong-count-*).
export function chipInk(color: string): string {
  const reads = mutedTextReads(safeColor(color));
  return (reads.dark ? "" : " strong-count-dark") + (reads.light ? "" : " strong-count-light");
}

export const $ = <T extends HTMLElement>(sel: string): T => {
  const e = document.querySelector<T>(sel);
  if (!e) throw new Error(`Missing element: ${sel}`);
  return e;
};

export function show(el: HTMLElement) {
  el.classList.remove("hidden");
}

export function hide(el: HTMLElement) {
  el.classList.add("hidden");
}

export function makeRenameInput(
  initial: string,
  onSave: (name: string) => void,
  onCancel: () => void,
): HTMLInputElement {
  const input = document.createElement("input");
  input.className = "rename-input";
  input.value = initial;
  let finished = false;
  const finish = (name: string | null) => {
    if (finished) return;
    finished = true;
    if (name === null) return onCancel();
    const t = name.trim();
    if (!t || t === initial) return onCancel();
    onSave(t);
  };
  input.addEventListener("blur", () => finish(input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finish(input.value);
    } else if (e.key === "Escape") {
      e.stopPropagation(); // cancels the rename only, not the drawer behind it
      finish(null);
    }
  });
  return input;
}

export function plural(n: number): string {
  return `${n} card${n === 1 ? "" : "s"}`;
}
