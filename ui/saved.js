// Which videos have been saved before, and which are kept for later.

import { $, el, load, save, youtubeId, describe } from "./util.js";
import { setUpPreview } from "./preview.js";

const keyOf = (url) => youtubeId(url) ?? url;

const saved = load("saved", {}); // video -> where it was saved
export const isSaved = (url) => keyOf(url) in saved;
export function markSaved(url, path) {
  saved[keyOf(url)] = path;
  save("saved", saved);
}

// ---- Watch later ----

let later = load("later", []);
const buttons = new Set();

const isLater = (url) => later.some((v) => keyOf(v.url) === keyOf(url));

function toggle(source) {
  if (isLater(source.url)) later = later.filter((v) => keyOf(v.url) !== keyOf(source.url));
  else {
    const { url, title, channel, thumbnail, duration } = source;
    later.unshift({ url, title, channel, thumbnail, duration });
  }
  save("later", later);
  showLater();
}

/** Makes a button add and remove a video from Watch later. */
export function laterButton(button, source) {
  button.source = source;
  button.onclick = () => toggle(button.source);
  buttons.add(button);
  label(button);
}
function label(button) {
  const on = isLater(button.source.url);
  button.textContent = on ? "In Watch later" : "Watch later";
  button.setAttribute("aria-pressed", String(on));
}

let openVideo = () => {};
export function setUpLater(open) {
  openVideo = open;
  showLater();
}

function showLater() {
  for (const b of buttons) b.isConnected ? label(b) : buttons.delete(b);
  $("later-count").textContent = later.length;
  $("later-count").hidden = !later.length;
  $("later-empty").hidden = later.length > 0;
  $("later-list").replaceChildren(...later.map((source) => {
    const row = $("result").content.firstElementChild.cloneNode(true);
    row.querySelector(".pick").remove();
    row.querySelector(".result-title").textContent = source.title;
    row.querySelector(".item-status").textContent = describe(source);
    setUpPreview(row.querySelector(".thumb"), row, source);
    row.querySelector(".later").remove();
    const open = row.querySelector(".save");
    open.textContent = "Open";
    open.onclick = () => openVideo(source.url);
    const remove = el("button", { className: "quiet", textContent: "Remove", onclick: () => toggle(source) });
    row.querySelector(".item-text").append(remove);
    return row;
  }));
}
