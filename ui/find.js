// Searching, opening links and choosing what to download.

import { $, el, invoke, listen, showError, describe, load, save, toast } from "./util.js";
import { settings, pickFolder } from "./settings.js";
import { setUpOptions, showOptionsFor, chosenOptions, folderKey, kind } from "./options.js";
import { addDownload, onSaved, releaseButton } from "./downloads.js";
import { setUpPreview, closePreview } from "./preview.js";
import { isSaved, laterButton, setUpLater } from "./saved.js";
import { follow, isFollowed } from "./follow.js";
import { go } from "./nav.js";

const PAGE = 10;
const MAX_RECENT = 8;

let lookup = 0; // ignores answers to lookups that were replaced
let video = null; // the single video on show, if any
let items = []; // the list on show: [{ source, row, pick, button }]
let query = null; // the search on show, if any

// ---- Reading the search box ----

/** The full link if the text is one, otherwise null. */
function asLink(text) {
  if (/^https?:\/\/\S+$/i.test(text)) return text;
  if (/^((www|m|music)\.)?(youtube\.com|youtu\.be)\/\S+$/i.test(text)) return `https://${text}`;
  return null;
}

/** Every link in the text, or null if it has anything else in it. */
function asLinks(text) {
  const links = text.split(/[\s,]+/).filter(Boolean).map(asLink);
  return links.length && links.every(Boolean) ? [...new Set(links)] : null;
}

// A one-line box would glue pasted lines together, so join them with spaces.
$("url").addEventListener("paste", (e) => {
  const text = e.clipboardData.getData("text").trim();
  if (!text.includes("\n")) return;
  e.preventDefault();
  const box = $("url");
  box.setRangeText(text.replace(/\s+/g, " "), box.selectionStart, box.selectionEnd, "end");
});

function setBusy(busy) {
  $("find-btn").disabled = busy;
  $("find-btn").textContent = busy ? "Searching…" : "Search";
}

/** Runs a lookup with the button busy, unless a newer one takes over. */
async function look(run) {
  const mine = ++lookup;
  const current = () => mine === lookup;
  showError($("find-error"));
  $("copied").hidden = true;
  setBusy(true);
  try {
    await run(current);
  } catch (err) {
    if (current()) showError($("find-error"), String(err));
  }
  if (current()) setBusy(false);
}

function clearFound() {
  closePreview();
  $("found").hidden = true;
  $("start-page").hidden = false;
  items = [];
  video = query = null;
}

$("find").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("url").value.trim();
  if (!text) return showError($("find-error"), "Type something to search for, or paste a link.");
  const links = asLinks(text);
  clearFound();
  if (!links) startSearch(text);
  else if (links.length === 1) openLink(links[0]);
  else openLinks(links);
});

export function openLink(url, playlist = false) {
  clearFound();
  return look(async (current) => {
    const found = await invoke("find", { url, playlist });
    if (!current()) return;
    if (found.kind === "list") {
      showList(found.title, found.items);
      offerFollow(url, found);
    }
    else showVideo(found, /[?&]list=/.test(url) ? url : null);
  });
}

function offerFollow(url, found) {
  const button = $("follow-this");
  const show = () => {
    button.disabled = isFollowed(url);
    button.textContent = button.disabled ? "Following" : "Follow";
  };
  button.hidden = false;
  button.onclick = () => {
    follow(url, found);
    show();
    toast(`New videos from ${found.title} will show up under Following.`);
  };
  show();
}

/** Lists pasted links straight away, then fills in their details. */
async function openLinks(links) {
  const mine = ++lookup;
  setBusy(false);
  showError($("find-error"));
  $("copied").hidden = true;
  showList(`${links.length} links`, links.map((url) => ({ url, title: url })));
  $("select-all").click();

  const waiting = [...items];
  const worker = async () => {
    for (let item; mine === lookup && (item = waiting.shift()); ) {
      try {
        const found = await invoke("find", { url: item.source.url, playlist: false });
        if (found.kind === "list") throw "This is a playlist. Paste it on its own.";
        Object.assign(item.source, found);
        fillRow(item);
      } catch (err) {
        item.row.querySelector(".item-status").textContent = String(err);
        item.pick.checked = false;
        item.pick.disabled = item.button.disabled = true;
        if (mine === lookup) updatePicked();
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

// ---- Searching ----

const filters = () => ({
  length: Number($("filter-length").value),
  date: Number($("filter-date").value),
  byViews: $("filter-sort").value === "views",
  live: $("filter-live").checked,
});

function startSearch(text) {
  remember(text);
  return look(async (current) => {
    const found = await invoke("search", { query: text, count: PAGE, filters: filters() });
    if (!current()) return;
    // Shown even when empty, because the filters may be the reason.
    showList(found.length ? `Results for “${text}”` : `No videos found for “${text}”`, found, text);
  });
}

for (const id of ["filter-length", "filter-date", "filter-sort", "filter-live"]) {
  $(id).addEventListener("change", () => {
    // YouTube can't combine these with "Live now".
    for (const other of ["filter-length", "filter-date", "filter-sort"]) $(other).disabled = $("filter-live").checked;
    closePreview();
    if (query) startSearch(query);
  });
}

$("load-more").onclick = async () => {
  const mine = lookup;
  const button = $("load-more");
  button.disabled = true;
  button.textContent = "Loading…";
  try {
    const found = await invoke("search", { query, count: items.length + PAGE, filters: filters() });
    if (mine === lookup) {
      const shown = new Set(items.map((i) => i.source.url));
      const fresh = found.filter((f) => !shown.has(f.url));
      addRows(fresh);
      button.hidden = !fresh.length;
      updatePicked();
    }
  } catch (err) {
    if (mine === lookup) showError($("options-error"), String(err));
  }
  button.disabled = false;
  button.textContent = "Show more";
};

function remember(text) {
  const others = load("recent", []).filter((r) => r.toLowerCase() !== text.toLowerCase());
  save("recent", [text, ...others].slice(0, MAX_RECENT));
  showRecent();
}

function showRecent() {
  const recent = load("recent", []);
  $("recent").hidden = !recent.length;
  $("recent-list").replaceChildren(...recent.map((text) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = button.title = text;
    button.onclick = () => {
      $("url").value = text;
      $("find").requestSubmit();
    };
    return button;
  }));
}
$("recent-clear").onclick = () => {
  save("recent", []);
  showRecent();
};

// ---- Showing what was found ----

function showVideo(info, playlistUrl) {
  video = info;
  $("title").textContent = info.title;
  $("meta").textContent = describe(info);
  $("limited").hidden = !info.limited;
  $("saved-before").hidden = !isSaved(info.url);
  laterButton($("video-later"), info);
  $("whole-playlist").hidden = !playlistUrl;
  $("whole-playlist").onclick = () => openLink(playlistUrl, true);
  setUpPreview($("thumb"), $("video"), info);
  $("video").hidden = false;
  $("filters").hidden = $("results").hidden = true;
  showFound();
}

function showList(title, sources, searched = null) {
  query = searched;
  video = null;
  items = [];
  $("follow-this").hidden = true;
  $("results-title").textContent = title;
  $("results-list").replaceChildren();
  addRows(sources);
  $("video").hidden = true;
  $("filters").hidden = !searched;
  $("results").hidden = false;
  $("load-more").hidden = !searched || sources.length < PAGE;
  $("select-all").parentElement.hidden = !sources.length;
  showFound();
  updatePicked();
}

function showFound() {
  showOptionsFor(video);
  showError($("options-error"));
  releaseButton($("download-btn"));
  $("download-btn").textContent = verb(video);
  $("download-btn").disabled = false;
  $("options").hidden = !video && !items.length;
  $("found").hidden = false;
  $("start-page").hidden = true;
  showFolder();
}

const verb = (source) => (source?.live ? "Record" : "Download");

function addRows(sources) {
  for (const source of sources) {
    const row = $("result").content.firstElementChild.cloneNode(true);
    const item = { source, row, pick: row.querySelector(".pick"), button: row.querySelector(".save") };
    const title = row.querySelector(".result-title");
    title.id = `result-${items.length}`;
    item.button.setAttribute("aria-describedby", title.id);
    item.pick.setAttribute("aria-labelledby", title.id);
    item.pick.onchange = updatePicked;
    item.button.onclick = () => download([item]);
    items.push(item);
    fillRow(item);
    $("results-list").append(row);
  }
}

function fillRow({ source, row }) {
  const title = row.querySelector(".result-title");
  title.textContent = title.title = source.title;
  row.querySelector(".item-status").textContent = describe(source);
  row.querySelector(".save").textContent = verb(source);
  laterButton(row.querySelector(".later"), source);
  showSaved(row, source);
  setUpPreview(row.querySelector(".thumb"), row, source);
}

function showSaved(row, source) {
  row.querySelector(".badge")?.remove();
  if (isSaved(source.url)) row.querySelector(".later").before(el("span", { className: "badge", textContent: "Saved before" }));
}

const picked = () => items.filter((i) => i.pick.checked);

function updatePicked() {
  if (video) return;
  const n = picked().length;
  $("download-btn").textContent = n ? `Download ${n} selected` : "Download selected";
  $("download-btn").disabled = !n;
  const usable = items.filter((i) => !i.pick.disabled).length;
  $("select-all").checked = n > 0 && n === usable;
  $("select-all").indeterminate = n > 0 && n < usable;
}

$("select-all").onchange = (e) => {
  for (const i of items) if (!i.pick.disabled) i.pick.checked = e.target.checked;
  updatePicked();
};

// ---- Downloading ----

$("options").addEventListener("submit", (e) => {
  e.preventDefault();
  if (video) return download([{ source: video, button: $("download-btn") }]);
  const chosen = picked();
  if (!download(chosen)) return;
  chosen.forEach((i) => (i.pick.checked = false));
  updatePicked();
});

function download(list) {
  showError($("options-error"));
  try {
    const { label, request } = chosenOptions();
    for (const { source, button } of list) {
      const live = Boolean(source.live);
      addDownload(source, live ? "live recording" : label, { ...request, url: source.url, live }, button);
    }
    return true;
  } catch (err) {
    showError($("options-error"), err.message);
    $("options").scrollIntoView({ block: "nearest" });
    return false;
  }
}

/** "Saved" was about the old options, so offer the download again. */
function optionsChanged() {
  showError($("options-error"));
  showFolder();
  const shown = video ? [{ source: video, button: $("download-btn") }] : items;
  for (const { source, button: b } of shown) if (["Saved", "Failed"].includes(b.textContent)) b.textContent = verb(source);
}

function showFolder() {
  $("folder-label").textContent = kind() === "audio" ? "Save audio to" : "Save video to";
  $("folder").textContent = $("folder").title = settings[folderKey()];
}
$("folder-btn").onclick = () => pickFolder(folderKey());

// ---- Copied links ----

let offered = null;
async function offerCopiedLink() {
  if (!settings.clipboard) return;
  const link = await invoke("copied_link");
  if (!link || link === offered || link === $("url").value.trim()) return;
  offered = link;
  $("copied-use").title = link;
  $("copied").hidden = false;
}
window.addEventListener("focus", offerCopiedLink);
$("copied-no").onclick = () => ($("copied").hidden = true);
$("copied-use").onclick = () => {
  openInBox(offered);
};

// ---- Links from elsewhere ----

/** Looks a link up as if it had been typed in. */
export function openInBox(url) {
  go("home");
  $("url").value = url;
  $("find").requestSubmit();
}

export async function setUpFind() {
  setUpOptions(optionsChanged);
  showFolder();
  showRecent();
  setUpLater(openInBox);
  onSaved((d) => {
    for (const { source, row } of items) if (source.url === d.request.url) showSaved(row, source);
  });
  offerCopiedLink();
  listen("open-link", ({ payload }) => openInBox(payload));
  const link = await invoke("startup_link");
  if (link) openInBox(link);
}

