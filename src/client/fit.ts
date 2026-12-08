// Tags that wrap onto more than one line. A wrapped box takes the whole width
// it is given, not the width of its longest line, and CSS can't shrink it to
// that: so measure the lines and give the name their width. The chip then hugs
// its text, and takes the `wrapped` class (a smaller radius than the pill).

// The elements whose text wraps: a card's tags, the names in chips (filter
// bar, drawer, archive), the drawer's tag picker.
const NAMES = ".card-tag, .tag-name, #tag-chips .tag-chip";
const CHIP = ".card-tag, .tag-chip";
// What a chip's room changes with: a column, the tag strip, the drawer's lists.
const CONTAINERS = ".column, .tag-strip, #card-tags, #tag-chips";

// The width of the widest line of an element's text, or null on one line.
function widestLine(el: HTMLElement): number | null {
  const range = document.createRange();
  range.selectNodeContents(el);
  const lines = new Map<number, { left: number; right: number }>();
  for (const r of range.getClientRects()) {
    if (r.width === 0) continue;
    const key = Math.round(r.top);
    const line = lines.get(key);
    if (line) {
      line.left = Math.min(line.left, r.left);
      line.right = Math.max(line.right, r.right);
    } else lines.set(key, { left: r.left, right: r.right });
  }
  if (lines.size < 2) return null;
  return Math.max(...[...lines.values()].map((l) => l.right - l.left));
}

export function fitTags(root: ParentNode = document) {
  const names = [...root.querySelectorAll<HTMLElement>(NAMES)];
  // Writes, then reads, then writes: one layout, not one per tag.
  for (const el of names) {
    el.style.width = "";
    el.closest(CHIP)?.classList.remove("wrapped");
  }
  const fits = names.map((el) => {
    const widest = widestLine(el);
    if (widest === null) return null;
    const s = getComputedStyle(el);
    const box = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"] as const;
    return Math.ceil(widest) + box.reduce((sum, p) => sum + (parseFloat(s[p]) || 0), 0);
  });
  names.forEach((el, i) => {
    const width = fits[i];
    if (width === null) return;
    el.style.width = `${width}px`;
    el.closest(CHIP)?.classList.add("wrapped");
  });
}

let pending = 0;
function scheduleFit() {
  if (!pending) pending = requestAnimationFrame(() => {
    pending = 0;
    fitTags();
  });
}

// Fits again whenever tags are drawn, and whenever the room they have changes
// (a column's width, the sidebar, the window).
export function watchTagFit() {
  const sizes = new ResizeObserver(scheduleFit);
  const observe = () => {
    sizes.disconnect();
    for (const el of document.querySelectorAll<HTMLElement>(CONTAINERS)) sizes.observe(el);
  };
  new MutationObserver((records) => {
    const drawn = records.some((r) =>
      [...r.addedNodes].some((n) => n instanceof Element && (n.matches(`${NAMES}, ${CONTAINERS}`) || n.querySelector(`${NAMES}, ${CONTAINERS}`) !== null)),
    );
    if (!drawn) return;
    observe();
    scheduleFit();
  }).observe(document.body, { childList: true, subtree: true });
  observe();
  scheduleFit();
}
