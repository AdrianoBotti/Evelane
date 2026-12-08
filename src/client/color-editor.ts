// The color picker of the swatches (src/client/swatches.ts), drawn inside the
// popover or drawer that holds them: no window of its own, styled with the
// app's tokens, and the same on touch.
//
// A color wheel (hue around, saturation from the middle out) with a
// brightness slider under it, the color in hex and in RGB, and Cancel and
// Apply. Every part follows the others as any of them changes. The wheel
// takes the pointer and the keyboard: ←/→ turn the hue, ↑/↓ change the
// saturation (Shift for bigger steps), Enter applies, Escape cancels.
//
// Options for a picker that stays on screen (the Themes view): `onInput`
// hears every change before it is applied (for a live preview), `onClose`
// hears it go (applied or not), and `inactive` draws it greyed out, taking no
// input, while there is nothing to change.
import { positionPopover } from "./popover";

type Rgb = [number, number, number];
type Hsv = [number, number, number]; // hue 0-360, saturation and value 0-1

interface Edit {
  key: string; // which swatches it belongs to, to draw it again after a redraw
  opener: string; // the data-swatch of the swatch that opened it
  title: string;
  initial: string;
  hsv: Hsv;
  apply: (hex: string) => void;
  focused: string | null; // the control that had the focus, to give it back after a redraw
  opts: ColorEditorOptions;
}

export interface ColorEditorOptions {
  onInput?: (hex: string) => void;
  onClose?: (applied: boolean) => void;
  inactive?: boolean;
  focus?: boolean; // the wheel takes the focus when it opens (the default)
}

// One editor open at a time; kept here so a redraw of its popover or drawer
// (a change made elsewhere) draws it again as it was.
let editing: Edit | null = null;

export function openColorEditor(
  host: HTMLElement,
  key: string,
  opener: string,
  title: string,
  initial: string,
  apply: (hex: string) => void,
  opts: ColorEditorOptions = {},
) {
  // Asked again while open (a right-click on a swatch, say): it closes.
  const open = host.querySelector<HTMLElement>(":scope > .color-editor");
  if (open && editing?.key === key) {
    editing = null;
    open.remove();
    host.querySelector<HTMLElement>(`[data-swatch="${CSS.escape(opener)}"]`)?.focus();
    reposition(host);
    return;
  }
  editing = { key, opener, title, initial, hsv: rgbToHsv(hexToRgb(initial) ?? [0, 0, 0]), apply, focused: null, opts };
  draw(host, !opts.inactive && opts.focus !== false);
}

// After the swatches were drawn again: the editor that was open on them.
// Returns whether it was this one.
export function restoreColorEditor(host: HTMLElement, key: string): boolean {
  if (editing?.key !== key) return false;
  draw(host, false);
  return true;
}

export function closeColorEditor() {
  editing = null;
}

function draw(host: HTMLElement, focus: boolean) {
  const edit = editing!;
  host.querySelector(":scope > .color-editor")?.remove();
  const el = document.createElement("div");
  el.className = `color-editor${edit.opts.inactive ? " color-editor-inactive" : ""}`;
  el.setAttribute("role", "group");
  el.setAttribute("aria-label", edit.title);
  if (edit.opts.inactive) el.inert = true;
  el.innerHTML = `
    <div class="color-editor-title">${escapeText(edit.title)}</div>
    <div class="color-editor-main">
      <div class="color-wheel" tabindex="0" role="slider" aria-label="Hue and saturation" aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown">
        <canvas aria-hidden="true"></canvas>
        <span class="color-wheel-marker" aria-hidden="true"></span>
      </div>
      <div class="color-preview" aria-hidden="true">
        <span class="color-preview-new" title="New"></span>
        <span class="color-preview-old" title="Now"></span>
      </div>
    </div>
    <label class="color-brightness">Brightness <input type="range" min="0" max="100" step="1" /></label>
    <div class="color-codes">
      <div class="color-code color-code-hex">
        <div class="color-fields"><span class="color-hash" aria-hidden="true">#</span><input type="text" maxlength="7" spellcheck="false" autocomplete="off" aria-label="Hex" /></div>
        <span class="color-caption" aria-hidden="true">Hex</span>
      </div>
      <div class="color-code color-code-rgb">
        <div class="color-fields">
          <input type="text" inputmode="numeric" maxlength="3" aria-label="Red" data-channel="0" />
          <input type="text" inputmode="numeric" maxlength="3" aria-label="Green" data-channel="1" />
          <input type="text" inputmode="numeric" maxlength="3" aria-label="Blue" data-channel="2" />
        </div>
        <span class="color-caption" aria-hidden="true"><span>R</span><span>G</span><span>B</span></span>
      </div>
    </div>
    <div class="popover-actions color-editor-actions">
      <button type="button" class="color-cancel">Cancel</button>
      <button type="button" class="primary color-apply">Apply</button>
    </div>`;
  host.appendChild(el);

  const wheel = el.querySelector<HTMLElement>(".color-wheel")!;
  const canvas = el.querySelector("canvas")!;
  const marker = el.querySelector<HTMLElement>(".color-wheel-marker")!;
  const brightness = el.querySelector<HTMLInputElement>(".color-brightness input")!;
  const hex = el.querySelector<HTMLInputElement>(".color-code-hex input")!;
  const channels = [...el.querySelectorAll<HTMLInputElement>("[data-channel]")];
  el.querySelector<HTMLElement>(".color-preview-old")!.style.background = edit.initial;

  let paintedValue = -1;
  // Every part from edit.hsv, except the field being typed in.
  const sync = (typing?: HTMLInputElement) => {
    const [h, s, v] = edit.hsv;
    const rgb = hsvToRgb(edit.hsv);
    const code = rgbToHex(rgb);
    if (paintedValue !== v) {
      paintWheel(canvas, v);
      paintedValue = v;
    }
    const angle = (h * Math.PI) / 180;
    marker.style.left = `${50 + Math.cos(angle) * s * 50}%`;
    marker.style.top = `${50 + Math.sin(angle) * s * 50}%`;
    marker.style.background = code;
    wheel.setAttribute("aria-valuetext", `${code}: hue ${Math.round(h)}°, saturation ${Math.round(s * 100)}%`);
    brightness.style.background = `linear-gradient(to right, ${rgbToHex([0, 0, 0])}, ${rgbToHex(hsvToRgb([h, s, 1]))})`;
    if (typing !== brightness) brightness.value = String(Math.round(v * 100));
    if (typing !== hex) hex.value = code.slice(1);
    channels.forEach((input, i) => {
      if (typing !== input) input.value = String(rgb[i]);
    });
    el.querySelector<HTMLElement>(".color-preview-new")!.style.background = code;
    if (live) edit.opts.onInput?.(code);
  };
  // Changes reach onInput once drawn: the first sync only shows the start.
  let live = false;

  const close = (applied = false) => {
    editing = null;
    el.remove();
    host.querySelector<HTMLElement>(`[data-swatch="${CSS.escape(edit.opener)}"]`)?.focus();
    reposition(host);
    edit.opts.onClose?.(applied);
  };
  const apply = () => {
    const code = rgbToHex(hsvToRgb(edit.hsv));
    const changed = code !== edit.initial.toLowerCase();
    close(changed);
    if (changed) edit.apply(code);
  };

  // The wheel: the pointer sets hue and saturation where it is.
  const fromPoint = (x: number, y: number) => {
    const r = wheel.getBoundingClientRect();
    const dx = x - (r.left + r.width / 2);
    const dy = y - (r.top + r.height / 2);
    const h = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    edit.hsv = [h, Math.min(1, Math.hypot(dx, dy) / (r.width / 2)), edit.hsv[2]];
    sync();
  };
  wheel.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    wheel.focus();
    wheel.setPointerCapture(e.pointerId);
    fromPoint(e.clientX, e.clientY);
  });
  wheel.addEventListener("pointermove", (e) => {
    if (wheel.hasPointerCapture(e.pointerId)) fromPoint(e.clientX, e.clientY);
  });
  wheel.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 15 : 5;
    const [h, s, v] = edit.hsv;
    const moves: Record<string, Hsv> = {
      ArrowLeft: [(h - step + 360) % 360, s, v],
      ArrowRight: [(h + step) % 360, s, v],
      ArrowUp: [h, Math.min(1, s + step / 100), v],
      ArrowDown: [h, Math.max(0, s - step / 100), v],
    };
    if (!moves[e.key]) return;
    e.preventDefault();
    edit.hsv = moves[e.key];
    sync();
  });
  brightness.addEventListener("input", () => {
    edit.hsv = [edit.hsv[0], edit.hsv[1], Number(brightness.value) / 100];
    sync(brightness);
  });
  hex.addEventListener("input", () => {
    const rgb = hexToRgb(hex.value.trim().startsWith("#") ? hex.value.trim() : `#${hex.value.trim()}`);
    if (!rgb) return;
    edit.hsv = rgbToHsv(rgb);
    sync(hex);
  });
  hex.addEventListener("blur", () => sync()); // back to the color, if left half typed
  for (const input of channels) {
    input.addEventListener("input", () => {
      if (!channels.every((c) => /^\d{1,3}$/.test(c.value.trim()) && Number(c.value) <= 255)) return;
      edit.hsv = rgbToHsv(channels.map((c) => Number(c.value)) as Rgb);
      sync(input);
    });
    // ↑/↓ step a channel (Shift: by 10), as a number field would.
    input.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const step = (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 10 : 1);
      input.value = String(Math.max(0, Math.min(255, (Number(input.value) || 0) + step)));
      input.dispatchEvent(new Event("input"));
    });
    input.addEventListener("blur", () => sync());
  }
  el.querySelector(".color-cancel")!.addEventListener("click", () => close());
  el.querySelector(".color-apply")!.addEventListener("click", apply);
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      // This editor is the innermost thing open: only it closes.
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "Enter" && !(e.target as Element).closest("button")) {
      e.preventDefault();
      apply();
    }
  });

  // The control with the focus, named by a selector, to find it again.
  el.addEventListener("focusin", (e) => {
    const t = e.target as HTMLElement;
    edit.focused = t.dataset.channel
      ? `[data-channel="${t.dataset.channel}"]`
      : t.matches(".color-wheel")
        ? ".color-wheel"
        : t.closest(".color-code-hex")
          ? ".color-code-hex input"
          : t.closest(".color-brightness")
            ? ".color-brightness input"
            : null;
  });

  // Drawn again with its swatches, it is not on the page yet: the wheel can
  // only be painted, and the focus given back, once its host is put in.
  const finish = () => {
    paintedValue = -1;
    sync();
    live = true;
    // Drawn again mid-edit: the live preview hears the color being made.
    const code = rgbToHex(hsvToRgb(edit.hsv));
    if (code !== edit.initial.toLowerCase()) edit.opts.onInput?.(code);
    reposition(host);
    if (focus) wheel.focus();
    else if (edit.focused && (document.activeElement === document.body || !document.activeElement)) {
      el.querySelector<HTMLElement>(edit.focused)?.focus();
    }
  };
  sync();
  if (host.isConnected) finish();
  else queueMicrotask(finish);
}

// A popover grows with the editor: keep it inside the window.
function reposition(host: HTMLElement) {
  if (host.closest("#popover")) positionPopover();
}

// The wheel at brightness `v`, drawn for the screen's pixel density.
function paintWheel(canvas: HTMLCanvasElement, v: number) {
  const size = Math.round(canvas.clientWidth * (window.devicePixelRatio || 1));
  if (size === 0) return;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const img = ctx.createImageData(size, size);
  const c = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - c;
      const dy = y + 0.5 - c;
      const d = Math.hypot(dx, dy);
      const alpha = Math.max(0, Math.min(1, c - d + 0.5)); // a smooth edge
      if (alpha === 0) continue;
      const h = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
      const [r, g, b] = hsvToRgb([h, Math.min(1, d / c), v]);
      const i = (y * size + x) * 4;
      img.data[i] = r;
      img.data[i + 1] = g;
      img.data[i + 2] = b;
      img.data[i + 3] = Math.round(alpha * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
}

function escapeText(s: string): string {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}

// ---------- Color math ----------

export function hexToRgb(hex: string): Rgb | null {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null;
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

export function rgbToHex(rgb: Rgb): string {
  return `#${rgb.map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
}

export function hsvToRgb([h, s, v]: Hsv): Rgb {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5), f(3), f(1)].map((x) => Math.round(x * 255)) as Rgb;
}

export function rgbToHsv([r, g, b]: Rgb): Hsv {
  const [rr, gg, bb] = [r / 255, g / 255, b / 255];
  const max = Math.max(rr, gg, bb);
  const d = max - Math.min(rr, gg, bb);
  let h = 0;
  if (d > 0) {
    if (max === rr) h = 60 * (((gg - bb) / d) % 6);
    else if (max === gg) h = 60 * ((bb - rr) / d + 2);
    else h = 60 * ((rr - gg) / d + 4);
  }
  return [(h + 360) % 360, max === 0 ? 0 : d / max, max];
}
