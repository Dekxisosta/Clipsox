// Drawing sound, finding dead air in it, and picking a stretch of it.

import { el, invoke, clamp, cssColor, fineClock } from "./util.js";

const waves = new Map();
/** The peaks of a file, as { peaks, duration }. Kept, since reading them is slow. */
export function getWave(path, buckets) {
  const key = `${path}|${buckets}`;
  if (!waves.has(key)) {
    const wave = invoke("waveform", { path, buckets });
    wave.catch(() => waves.delete(key));
    waves.set(key, wave);
  }
  return waves.get(key);
}

const level = (db) => 10 ** (db / 20);

/** Stretches of at least half a second that stay below `db`. */
export function findSilence({ peaks, duration }, db) {
  const each = duration / peaks.length;
  const runs = [];
  let from = -1;
  for (let i = 0; i <= peaks.length; i++) {
    const quiet = i < peaks.length && peaks[i] <= level(db);
    if (quiet && from < 0) from = i;
    if (!quiet && from >= 0) {
      if ((i - from) * each >= 0.5) runs.push({ start: from * each, end: i * each });
      from = -1;
    }
  }
  return runs;
}

/** Where the sound really starts and ends, with a little room so nothing is clipped. */
export function soundEnds({ peaks, duration }, db) {
  const each = duration / peaks.length;
  const first = peaks.findIndex((p) => p > level(db));
  if (first < 0) return null;
  const last = peaks.findLastIndex((p) => p > level(db));
  return { start: Math.max(0, first * each - 0.1), end: Math.min(duration, (last + 1) * each + 0.1) };
}

export function describeSilence(wave, db) {
  const runs = findSilence(wave, db);
  const total = runs.reduce((sum, r) => sum + r.end - r.start, 0);
  return runs.length ? `Dead air: ${runs.length} ${runs.length === 1 ? "gap" : "gaps"}, ${total.toFixed(1)} s in total` : "No dead air found";
}

/** Draws a mirrored waveform on a decibel scale, with dead air marked behind it. */
export function drawWave(canvas, wave, db) {
  const { clientWidth: w, clientHeight: h } = canvas;
  if (!w || !h) return;
  canvas.width = Math.round(w * devicePixelRatio);
  canvas.height = Math.round(h * devicePixelRatio);
  const g = canvas.getContext("2d");
  g.scale(devicePixelRatio, devicePixelRatio);
  const { peaks, duration } = wave;
  if (db != null) {
    g.fillStyle = cssColor("--control");
    for (const r of findSilence(wave, db)) {
      const width = Math.max(4, ((r.end - r.start) / duration) * w); // keep short gaps visible
      g.fillRect(clamp(((r.start + r.end) / 2 / duration) * w - width / 2, 0, w - width), 0, width, h);
    }
  }
  g.fillStyle = cssColor("--ink");
  for (let x = 0; x < w; x++) {
    const from = Math.floor((x / w) * peaks.length);
    const to = Math.max(from + 1, Math.floor(((x + 1) / w) * peaks.length));
    let peak = 0;
    for (let i = from; i < to; i++) peak = Math.max(peak, peaks[i] ?? 0);
    const loud = clamp((20 * Math.log10(Math.max(peak, 1e-6)) + 60) / 60, 0, 1);
    const height = Math.max(1, loud * (h - 6));
    g.fillRect(x, (h - height) / 2, 1, height);
  }
}

/**
 * A timeline with a handle at each end. `change(start, end)` runs as they move.
 * Returns { set(start, end), draw(wave, db) }.
 */
export function trimmer(box, { duration, start = 0, end = duration, step = 0.1, change }) {
  const canvas = el("canvas", { className: "wave" });
  const before = el("div", { className: "dim" });
  const after = el("div", { className: "dim" });
  const handle = (name) => {
    const h = el("div", { className: "handle", tabIndex: 0 });
    h.setAttribute("role", "slider");
    h.setAttribute("aria-label", name);
    h.setAttribute("aria-valuemin", "0");
    h.setAttribute("aria-valuemax", duration);
    return h;
  };
  const handles = { start: handle("Start"), end: handle("End") };
  const root = el("div", { className: "trimmer" }, canvas, before, after, handles.start, handles.end);
  box.replaceChildren(root);
  let drawn = null;

  const layout = () => {
    const [a, b] = [(start / duration) * 100, (end / duration) * 100];
    handles.start.style.left = before.style.width = `${a}%`;
    handles.end.style.left = after.style.left = `${b}%`;
    after.style.right = "0";
    for (const [key, value] of [["start", start], ["end", end]]) {
      handles[key].setAttribute("aria-valuenow", value.toFixed(1));
      handles[key].setAttribute("aria-valuetext", fineClock(value));
      handles[key].title = fineClock(value);
    }
  };
  const move = (key, value) => {
    const smallest = Math.min(step, duration);
    if (key === "start") start = clamp(value, 0, end - smallest);
    else end = clamp(value, start + smallest, duration);
    layout();
    change(start, end);
  };
  for (const [key, h] of Object.entries(handles)) {
    h.onpointerdown = (e) => {
      e.preventDefault();
      h.focus();
      h.setPointerCapture(e.pointerId);
      h.onpointermove = (event) => {
        const area = root.getBoundingClientRect();
        const value = clamp((event.clientX - area.left) / area.width, 0, 1) * duration;
        move(key, value >= duration ? duration : Math.round(value / step) * step);
      };
    };
    h.onpointerup = h.onpointercancel = () => (h.onpointermove = null);
    h.onkeydown = (e) => {
      const way = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!way) return;
      e.preventDefault();
      e.stopPropagation();
      move(key, (key === "start" ? start : end) + way * step * (e.shiftKey ? 10 : 1));
    };
  }
  const redraw = () => drawn && drawWave(canvas, ...drawn);
  new ResizeObserver(redraw).observe(root);
  layout();
  return {
    set(from, to) {
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return;
      start = clamp(from, 0, duration);
      end = clamp(to, start, duration);
      layout();
    },
    draw(wave, db) {
      drawn = [wave, db];
      redraw();
    },
  };
}
