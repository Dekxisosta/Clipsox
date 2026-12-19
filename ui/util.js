export const { invoke, convertFileSrc } = window.__TAURI__.core;
export const { listen } = window.__TAURI__.event;
export const $ = (id) => document.getElementById(id);
export const clamp = (v, low, high) => Math.min(high, Math.max(low, v));

export function showError(el, message) {
  el.textContent = message || "";
  el.hidden = !message;
}

let toastTimer;
/** A short message at the bottom of the window. */
export function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 6000);
}

/** Makes an element: el("p", { className: "muted" }, "Text", child). */
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  if (tag === "button" && !props.type) node.type = "button";
  node.append(...children);
  return node;
}

// ---- Text ----

/** 3905 -> "1:05:05" */
export function clock(seconds) {
  const s = Math.round(seconds);
  const parts = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60];
  if (!parts[0]) parts.shift();
  return parts.map((n, i) => (i ? String(n).padStart(2, "0") : n)).join(":");
}

/** 65.25 -> "1:05.2", for cutting where whole seconds are too coarse. */
export function fineClock(seconds) {
  const tenths = Math.round(seconds * 10);
  return `${clock(Math.floor(tenths / 10))}.${tenths % 10}`;
}

/** "1:05:05", "65:05" or "3905" -> 3905. Empty -> null, anything else -> NaN. */
export function parseClock(text) {
  if (!text.trim()) return null;
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(text.trim())) return NaN;
  return text.split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

export const fileSize = (bytes) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB`
  : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB`
  : `${Math.max(1, Math.round(bytes / 1e3))} KB`;

const compact = new Intl.NumberFormat("en", { notation: "compact" });
export const describe = (v) =>
  [v.live && "Live now", v.channel, v.duration && clock(v.duration), v.views && `${compact.format(v.views)} views`]
    .filter(Boolean)
    .join(" · ");

export const baseName = (path) => path.split(/[\\/]/).pop();
export const stem = (path) => baseName(path).replace(/\.[^.]+$/, "");
export const folderOf = (path) => path.slice(0, -baseName(path).length);
export const isVideoFile = (path) => /\.(mp4|mkv|webm|mov|avi|m4v|gif)$/i.test(path);
export const isGif = (path) => /\.gif$/i.test(path);

export function youtubeId(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.hostname === "youtu.be") return url.pathname.slice(1) || null;
  if (!/(^|\.)youtube\.com$/.test(url.hostname)) return null;
  return url.searchParams.get("v") ?? url.pathname.match(/^\/(?:shorts|live)\/([\w-]+)/)?.[1] ?? null;
}

// ---- Saved data ----

/** Reads saved data, falling back when there's none or it can't be read. */
export function load(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
export const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));

// ---- Controls ----

export function fillSelect(select, options, value) {
  select.replaceChildren(...options.map(([v, text]) => new Option(text, v)));
  select.value = value;
  if (select.selectedIndex < 0) select.selectedIndex = 0;
}

/** Opens a menu of [label, action] pairs under a button. */
export function openMenu(button, entries) {
  const menu = el("div", { className: "menu", popover: "auto" });
  menu.setAttribute("role", "menu");
  const items = entries.map(([label, run]) => {
    const item = el("button", { textContent: label, tabIndex: -1 });
    item.setAttribute("role", "menuitem");
    item.onclick = () => {
      menu.hidePopover();
      run();
    };
    return item;
  });
  menu.append(...items);
  document.body.append(menu);
  menu.showPopover();
  const at = button.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = menu;
  menu.style.left = `${clamp(at.right - w, 8, innerWidth - w - 8)}px`;
  menu.style.top = `${at.bottom + 4 + h > innerHeight ? Math.max(8, at.top - h - 4) : at.bottom + 4}px`;
  items[0].focus();
  menu.onkeydown = (e) => {
    const i = items.indexOf(document.activeElement);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: -1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    items.at(to % items.length).focus();
  };
  menu.ontoggle = (e) => {
    if (e.newState !== "closed") return;
    if (menu.contains(document.activeElement)) button.focus();
    menu.remove();
  };
}

/** Follows a drag that began with `e`. `move` gets each event, `done` runs at the end. */
export function drag(e, move, done = () => {}) {
  e.preventDefault();
  const stop = new AbortController();
  const { signal } = stop;
  const end = (event) => {
    stop.abort();
    done(event);
  };
  window.addEventListener("pointermove", move, { signal });
  window.addEventListener("pointerup", end, { signal });
  window.addEventListener("pointercancel", end, { signal });
}

// ---- Work done by the backend ----

let lastTask = 0;
const progress = new Map();
listen("task", ({ payload }) => progress.get(payload.id)?.(payload.percent));

/** Runs a long command. `onPercent` hears how far along it is; `cancel` stops it. */
export function startTask(command, args, onPercent = () => {}) {
  const id = (lastTask = Math.max(lastTask + 1, Date.now()));
  progress.set(id, onPercent);
  const result = invoke(command, { task: id, ...args }).finally(() => progress.delete(id));
  return { result, cancel: () => invoke("cancel_task", { task: id }) };
}

/** An address the page can play a file on this PC from. */
export async function fileUrl(path) {
  return convertFileSrc(await invoke("allow_media", { path }));
}

let probe;
/** The current value of a colour from style.css, for drawing on a canvas. */
export function cssColor(name) {
  if (!probe) document.body.append((probe = el("i", { hidden: true })));
  probe.style.color = `var(${name})`;
  return getComputedStyle(probe).color;
}
