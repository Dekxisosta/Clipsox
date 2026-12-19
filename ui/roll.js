// Titles too long for their place end in "…", and scroll slowly so they can be read.

const SPEED = 28; // pixels a second
const REST = 1600; // how long it stays still at each end
const TITLES = ".item-title, .tile .result-title, .path, #folder, .roll";
const still = matchMedia("(prefers-reduced-motion: reduce)");
const running = new Map(); // element -> animation

function stop(node) {
  running.get(node)?.cancel();
  running.delete(node);
}

/** Scrolls one title if it doesn't fit. `forever` keeps going; otherwise it goes there and back once. */
function roll(node, forever) {
  if (running.has(node) || still.matches) return;
  const extra = node.scrollWidth - node.clientWidth;
  if (extra < 2) return;
  const travel = (extra / SPEED) * 1000;
  const total = 2 * (travel + REST);
  const far = `${-extra}px`;
  const moving = node.animate([
    { textIndent: "0px", offset: 0 },
    { textIndent: "0px", offset: REST / total },
    { textIndent: far, offset: (REST + travel) / total },
    { textIndent: far, offset: (2 * REST + travel) / total },
    { textIndent: "0px", offset: 1 },
  ], { duration: total, iterations: forever ? Infinity : 1 });
  running.set(node, moving);
  moving.onfinish = () => stop(node);
}

/** Keeps a title scrolling for as long as it doesn't fit. Call the result after its text changes. */
export function alwaysRoll(node) {
  const again = () => {
    stop(node);
    roll(node, true);
  };
  new ResizeObserver(again).observe(node);
  return again;
}

/** Scrolls the titles in whatever the pointer or keyboard is on. */
export function setUpRoll() {
  let row = null;
  let mine = [];
  const enter = (target) => {
    const next = target.closest?.("li, .tile, #save-to") ?? target.closest?.("button") ?? null;
    if (next === row) return;
    mine.forEach(stop);
    row = next;
    mine = next ? [...(next.matches(TITLES) ? [next] : []), ...next.querySelectorAll(TITLES)].filter((n) => !running.has(n)) : [];
    for (const node of mine) roll(node, false);
  };
  document.addEventListener("pointerover", (e) => enter(e.target));
  document.addEventListener("focusin", (e) => enter(e.target));
  document.documentElement.addEventListener("pointerleave", () => enter(document.documentElement));
}
