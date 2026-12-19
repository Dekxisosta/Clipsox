// Channels and playlists whose new videos are watched for.

import { $, el, invoke, load, save, showError, describe, toast } from "./util.js";
import { settings, onSetting } from "./settings.js";
import { usualOptions } from "./options.js";
import { addDownload, isHandled } from "./downloads.js";
import { setUpPreview } from "./preview.js";
import { laterButton } from "./saved.js";

/** { url, title, kind: "video"|"audio", auto, seen: [video urls], error? } */
let follows = load("follows", []);
let uploads = load("uploads", []); // new videos not dealt with yet, newest first
const LOOK_BACK = 15; // how many of the latest videos each check reads
const MAX_SEEN = 2000;
let checking = false;

const same = (url) => url.replace(/\/+$/, "").toLowerCase();
export const isFollowed = (url) => follows.some((f) => same(f.url) === same(url));

function keep() {
  save("follows", follows);
  save("uploads", uploads);
  render();
}

/** Follows a list that's just been looked up. Its current videos don't count as new. */
export function follow(url, found) {
  if (isFollowed(url)) return;
  follows.push({ url, title: found.title, kind: settings.kind, auto: false, seen: found.items.map((i) => i.url) });
  keep();
}

function unfollow(f) {
  follows = follows.filter((other) => other !== f);
  uploads = uploads.filter((u) => u.from !== f.url);
  keep();
}

const followOf = (upload) => follows.find((f) => f.url === upload.from);

function download(source, f) {
  const { label, request } = usualOptions(f?.kind);
  addDownload(source, label, { ...request, url: source.url });
}

// ---- Checking ----

async function checkOne(f) {
  try {
    const found = await invoke("find", { url: f.url, playlist: true, limit: LOOK_BACK });
    if (found.kind !== "list") throw "This isn't a channel or playlist.";
    f.error = undefined;
    const seen = new Set(f.seen);
    const fresh = found.items.filter((i) => !seen.has(i.url));
    f.seen = [...fresh.map((i) => i.url), ...f.seen].slice(0, MAX_SEEN);
    if (f.auto) fresh.filter((i) => !isHandled(i.url)).forEach((i) => download(i, f));
    else uploads.unshift(...fresh.map((i) => ({ ...i, channel: i.channel || f.title, from: f.url })));
    return fresh.length;
  } catch (err) {
    f.error = String(err);
    return 0;
  }
}

async function checkAll() {
  if (checking || !follows.length) return;
  checking = true;
  render();
  let fresh = 0;
  const waiting = [...follows];
  const worker = async () => {
    for (let f; (f = waiting.shift()); ) fresh += await checkOne(f);
  };
  await Promise.all([worker(), worker()]);
  checking = false;
  save("checkedAt", Date.now());
  keep();
  if (fresh && settings.notifyNew && !document.hasFocus()) {
    invoke("notify", { title: "New uploads", body: `${fresh} new ${fresh === 1 ? "video" : "videos"} from channels you follow` });
  }
}

/** Downloads everything in a list that isn't saved yet. */
async function sync(f, button) {
  button.disabled = true;
  button.textContent = "Looking…";
  try {
    const found = await invoke("find", { url: f.url, playlist: true });
    const missing = (found.items ?? []).filter((i) => !isHandled(i.url));
    missing.forEach((i) => download(i, f));
    const had = (found.items?.length ?? 0) - missing.length;
    toast(missing.length ? `Downloading ${missing.length} from ${f.title}. ${had} were already saved.` : `Everything in ${f.title} is already saved.`);
  } catch (err) {
    toast(String(err));
  }
  button.disabled = false;
  button.textContent = "Get what's missing";
}

// ---- On screen ----

function followRow(f) {
  const kind = el("select", { ariaLabel: `Save ${f.title} as` }, new Option("Video", "video"), new Option("Audio", "audio"));
  kind.value = f.kind;
  kind.onchange = () => {
    f.kind = kind.value;
    keep();
  };
  const auto = el("input", { type: "checkbox", checked: f.auto });
  auto.onchange = () => {
    f.auto = auto.checked;
    keep();
  };
  const get = el("button", { textContent: "Get what's missing", title: "Download every video in it that isn't saved yet" });
  get.onclick = () => sync(f, get);
  return el("li", {},
    el("p", { className: "item-title", textContent: f.title, title: f.url }),
    el("p", { className: "error", hidden: !f.error, textContent: f.error ?? "" }),
    el("label", { className: "check" }, auto, " Download new ones by itself"),
    el("div", { className: "options" }, kind, get, el("button", { className: "quiet", textContent: "Unfollow", onclick: () => unfollow(f) })));
}

/** A card for a video found online, used here and on the Download page. */
function uploadCard(upload) {
  const done = () => {
    uploads = uploads.filter((u) => u !== upload);
    keep();
  };
  const thumb = el("button", { className: "thumb" }, el("img", { alt: "", loading: "lazy" }), el("span"));
  const later = el("button", { className: "quiet" });
  const card = el("article", { className: "tile" }, thumb,
    el("p", { className: "result-title", textContent: upload.title, title: upload.title }),
    el("p", { className: "item-status", textContent: describe(upload) }),
    el("div", { className: "tile-actions" },
      el("button", { className: "solid", textContent: "Download", onclick: () => { download(upload, followOf(upload)); done(); } }),
      later,
      el("button", { className: "quiet", textContent: "Dismiss", onclick: done })));
  setUpPreview(thumb, card, upload);
  laterButton(later, upload);
  return card;
}

function render() {
  $("follow-list").replaceChildren(...follows.map(followRow));
  $("uploads").replaceChildren(...uploads.slice(0, 200).map(uploadCard));
  $("uploads-empty").hidden = uploads.length > 0;
  $("uploads-empty").textContent = follows.length
    ? "Nothing new. Videos added from now on show up here."
    : "Follow a channel or playlist, and videos added from then on show up here.";
  $("uploads-all").hidden = $("uploads-clear").hidden = !uploads.length;
  $("check-now").disabled = checking || !follows.length;
  $("check-now").textContent = checking ? "Checking…" : "Check now";
  const at = load("checkedAt", 0);
  $("checked").textContent = at ? `Checked ${new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "";
  $("nav-new").textContent = uploads.length;
  $("nav-new").hidden = !uploads.length;
  $("start-new").hidden = !uploads.length;
  $("start-new").querySelector(".grid").replaceChildren(...uploads.slice(0, 4).map(uploadCard));
}

export function setUpFollow() {
  render();
  $("follow-form").onsubmit = async (e) => {
    e.preventDefault();
    let url = $("follow-url").value.trim();
    showError($("follow-error"));
    if (/^@[\w.-]+$/.test(url)) url = `https://www.youtube.com/${url}`;
    else if (url && !/^https?:/i.test(url)) url = `https://${url}`;
    if (!url) return showError($("follow-error"), "Paste the link of a channel or playlist.");
    if (isFollowed(url)) return showError($("follow-error"), "You already follow that one.");
    $("follow-add").disabled = true;
    $("follow-add").textContent = "Looking…";
    try {
      const found = await invoke("find", { url, playlist: true, limit: LOOK_BACK });
      if (found.kind !== "list") throw "That's a single video. Paste the link of a channel or playlist.";
      follow(url, found);
      $("follow-url").value = "";
    } catch (err) {
      showError($("follow-error"), String(err));
    }
    $("follow-add").disabled = false;
    $("follow-add").textContent = "Follow";
  };
  $("check-now").onclick = checkAll;
  $("uploads-all").onclick = () => {
    uploads.filter((u) => !isHandled(u.url)).forEach((u) => download(u, followOf(u)));
    uploads = [];
    keep();
  };
  $("uploads-clear").onclick = () => {
    uploads = [];
    keep();
  };
  const due = () => {
    const every = settings.checkHours * 3600e3;
    if (every && Date.now() - load("checkedAt", 0) >= every) checkAll();
  };
  onSetting((key) => key === "checkHours" && due());
  setInterval(due, 60e3);
  due();
}
