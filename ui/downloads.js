// The download queue, its list on screen, and its history between launches.

import { $, invoke, listen, clock, fileSize, load, save } from "./util.js";
import { settings, onSetting } from "./settings.js";
import { isSaved, markSaved } from "./saved.js";
import { lyricsFor } from "./lyrics.js";
import { playFiles } from "./player.js";
import { onFileChange } from "./files.js";
import { setUpTabs } from "./nav.js";

/**
 * A download: { id, title, label, state, request, path?, message? }, where state is
 * queued, running, stopping, paused, done, failed or cancelled.
 */
const downloads = new Map();
const rows = new Map(); // id -> elements in the list
const buttons = new Map(); // id -> the Download button that started it
const live = new Map(); // id -> latest progress, never saved
const MAX_HISTORY = 300;
const watchers = [];
/** Calls `f(download)` whenever one is saved. */
export const onSaved = (f) => watchers.push(f);

let holdUntil = load("holdUntil", 0); // nothing new starts before this time
let batch = { done: 0, failed: 0, last: "" }; // since the queue was last empty

const finished = (d) => ["done", "failed", "cancelled"].includes(d.state);
const count = (...states) => [...downloads.values()].filter((d) => states.includes(d.state)).length;

let saving;
function persist() {
  clearTimeout(saving);
  saving = setTimeout(() => {
    const extra = downloads.size - MAX_HISTORY;
    if (extra > 0) [...downloads.values()].filter((d) => d.state === "done").slice(0, extra).forEach(forget);
    save("downloads", [...downloads.values()]);
  }, 100);
}

function change(d, state, message) {
  d.state = state;
  d.message = message;
  if (state !== "running") live.delete(d.id);
  render(d);
  persist();
  pump();
}

/** Starts waiting downloads, oldest first, up to the limit in Settings. */
function pump() {
  const held = Date.now() < holdUntil;
  for (const d of downloads.values()) {
    if (d.state !== "queued") continue;
    // A live stream won't wait, so recordings skip the queue.
    if (!d.request.live && (held || count("running", "stopping") >= settings.limit)) continue;
    d.state = "running";
    render(d);
    invoke("start_download", { request: d.request }).catch((err) => fail(d, String(err)));
  }
  renderSummary();
  renderHold();
}

function fail(d, message) {
  batch.failed++;
  batch.last = d.title;
  change(d, "failed", message);
  announce();
}

/** Tells Windows once everything is finished, if the app isn't in front. */
function announce() {
  if (count("queued", "running", "stopping")) return;
  const { done, failed, last } = batch;
  batch = { done: 0, failed: 0, last: "" };
  if (!settings.notify || document.hasFocus() || !(done + failed)) return;
  let title = failed ? "Download failed" : "Download finished";
  let body = last;
  if (done + failed > 1) {
    title = "Downloads finished";
    body = failed ? `${done} saved, ${failed} failed` : `${done} videos saved`;
  }
  invoke("notify", { title, body });
}

let lastId = 0;
let openTab = () => {};
/** Adds a download of a found video. `button`, if given, shows short progress. */
export function addDownload(source, label, request, button) {
  const title = request.title || source.title;
  lastId = Math.max(lastId + 1, Date.now());
  const { channel, duration } = source;
  const d = { id: lastId, title, channel, duration, label, state: "queued", request: { ...request, id: lastId } };
  downloads.set(d.id, d);
  if (button) {
    releaseButton(button);
    buttons.set(d.id, button);
  }
  openTab("downloads");
  render(d);
  persist();
  pump();
}

/** Whether a video is saved already or on its way. */
export const isHandled = (url) =>
  isSaved(url) || [...downloads.values()].some((d) => d.request.url === url && !["cancelled", "failed"].includes(d.state));

/** Stops a button from showing progress, because it's now for something else. */
export function releaseButton(button) {
  for (const [id, b] of buttons) if (b === button) buttons.delete(id);
}

function stop(d, keep) {
  if (d.state === "running") {
    d.keep = keep;
    change(d, "stopping");
    invoke("stop_download", { id: d.id, keep });
  } else {
    if (!keep) invoke("stop_download", { id: d.id, keep });
    change(d, keep ? "paused" : "cancelled");
  }
}

function forget(d) {
  downloads.delete(d.id);
  rows.get(d.id)?.item.remove();
  rows.delete(d.id);
  buttons.delete(d.id);
  // A failed download keeps its unfinished files for a retry.
  if (d.state === "failed") invoke("stop_download", { id: d.id, keep: false });
}

function remove(d) {
  forget(d);
  persist();
  renderSummary();
}

// ---- On screen ----

function progressText(p) {
  if (!p) return "Starting…";
  if (p.kind === "processing") return "Finishing the file…";
  if (p.kind === "recording") return `Recording · ${clock(p.seconds)} · ${fileSize(p.bytes)}`;
  return [
    `Downloading ${p.stream}${p.percent != null ? ` ${Math.floor(p.percent)}%` : ""}`,
    p.speed && `${(p.speed / 1e6).toFixed(1)} MB/s`,
    p.eta != null && `${clock(p.eta)} left`,
  ].filter(Boolean).join(" · ");
}

const STATUS = {
  queued: () => (Date.now() < holdUntil ? `Waiting until ${at(holdUntil)}` : "Waiting"),
  running: (d) => progressText(live.get(d.id)),
  stopping: (d) => (d.keep ? "Pausing…" : "Cancelling…"),
  paused: () => "Paused",
  done: (d) => (d.note ? `Saved. ${d.note}` : "Saved"),
  failed: (d) => `Failed: ${d.message}`,
  cancelled: () => "Cancelled",
};

const BUTTON_TEXT = {
  queued: () => "Waiting",
  running: (d) => {
    const p = live.get(d.id);
    if (p?.kind === "processing") return "Finishing…";
    if (p?.kind === "recording") return "Recording";
    return p?.percent != null ? `${Math.floor(p.percent)}%` : "Starting…";
  },
  stopping: () => "Stopping…",
  paused: () => "Paused",
  done: () => "Saved",
  failed: () => "Failed",
  cancelled: () => "Download",
};

function actions(d) {
  const again = () => change(d, "queued");
  const cancel = ["Cancel", () => stop(d, false)];
  const pause = ["Pause", () => stop(d, true)];
  // Trimming and finishing can't be continued halfway, so pausing would only lose time.
  const canPause = !d.request.live && d.request.start == null && live.get(d.id)?.kind !== "processing";
  switch (d.state) {
    case "queued": return [pause, cancel];
    case "running":
      if (d.request.live) {
        const recording = live.get(d.id)?.kind === "recording";
        return recording ? [["Stop and save", () => invoke("finish_recording", { id: d.id })], cancel] : [cancel];
      }
      return canPause ? [pause, cancel] : [cancel];
    case "paused": return [["Resume", again], cancel];
    case "failed": return [["Retry", again], ["Remove", () => remove(d)]];
    case "cancelled": return [["Download again", again], ["Remove", () => remove(d)]];
    case "done": return [["Play", () => playFiles([d.path])], ["Show in folder", () => reveal(d)], ["Remove", () => remove(d)]];
    default: return [];
  }
}

function reveal(d) {
  invoke("reveal", { path: d.path }).catch((err) => {
    rows.get(d.id).status.textContent = String(err);
  });
}

function render(d) {
  let row = rows.get(d.id);
  if (!row) {
    const item = $("item").content.firstElementChild.cloneNode(true);
    row = {
      item,
      title: item.querySelector(".item-title"),
      status: item.querySelector(".item-status"),
      actions: item.querySelector(".actions"),
      bar: item.querySelector(".bar"),
    };
    rows.set(d.id, row);
    $("list").prepend(item);
  }
  row.title.textContent = row.title.title = `${d.title} (${d.label})`;
  row.status.textContent = STATUS[d.state](d);
  row.item.classList.toggle("failed", d.state === "failed");

  const percent = live.get(d.id)?.percent;
  row.bar.hidden = !["running", "stopping"].includes(d.state);
  row.bar.classList.toggle("busy", percent == null);
  row.bar.firstElementChild.style.width = percent != null ? `${percent}%` : "";

  // Only when they change: replacing a button mid-click would lose the click.
  const list = actions(d);
  const names = list.map(([name]) => name).join();
  if (row.actions.dataset.names !== names) {
    row.actions.dataset.names = names;
    row.actions.replaceChildren(...list.map(([name, run]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.setAttribute("aria-label", `${name}: ${d.title}`);
      button.onclick = run;
      return button;
    }));
  }

  const button = buttons.get(d.id);
  if (button) {
    button.textContent = BUTTON_TEXT[d.state](d);
    button.disabled = !finished(d);
  }
}

function renderSummary() {
  const parts = [
    [count("running", "stopping"), "downloading"],
    [count("queued"), "waiting"],
    [count("paused"), "paused"],
    [count("failed"), "failed"],
  ].filter(([n]) => n).map(([n, word]) => `${n} ${word}`);
  const busy = count("running", "stopping", "queued");
  $("nav-count").textContent = busy;
  $("nav-count").hidden = !busy;
  $("nav-count").title = parts.join(", ");
  $("empty").hidden = downloads.size > 0;
  $("resume-all").hidden = count("paused") < 2;
  $("clear-finished").hidden = ![...downloads.values()].some(finished);
}

// ---- Starting later ----

const at = (time) => new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function hold(until) {
  holdUntil = until;
  save("holdUntil", until);
  for (const d of downloads.values()) if (d.state === "queued") render(d);
  pump();
}

function renderHold() {
  const held = Date.now() < holdUntil;
  $("held").hidden = !held;
  $("schedule-btn").hidden = held;
  $("held").firstElementChild.textContent = `New downloads start at ${at(holdUntil)}, if Clipsox is running.`;
}

function setUpSchedule() {
  const form = $("schedule");
  const show = (on) => {
    form.hidden = !on;
    $("schedule-btn").setAttribute("aria-expanded", String(on));
  };
  $("schedule-btn").onclick = () => show(form.hidden);
  form.onsubmit = (e) => {
    e.preventDefault();
    const [hours, minutes] = $("schedule-time").value.split(":").map(Number);
    const time = new Date();
    time.setHours(hours, minutes, 0, 0);
    if (time <= new Date()) time.setDate(time.getDate() + 1);
    show(false);
    hold(time.getTime());
  };
  $("start-now").onclick = () => hold(0);
  // Checked on a timer, since one long wait would be thrown off by the PC sleeping.
  setInterval(() => holdUntil && Date.now() >= holdUntil && hold(0), 5000);
}

// ---- Lyrics ----

async function addLyrics(d) {
  const { title, artist } = d.request;
  try {
    const found = await lyricsFor(title || d.title, artist || d.channel, d.duration);
    if (found) await invoke("add_lyrics", { path: d.path, plain: found.plain, timed: found.timed });
    d.note = found ? "Lyrics added." : "No lyrics found.";
  } catch (err) {
    d.note = `Lyrics couldn't be added: ${err}`;
  }
  render(d);
  persist();
}

// ---- Events and startup ----

listen("download", ({ payload: u }) => {
  const d = downloads.get(u.id);
  if (!d) return;
  switch (u.kind) {
    case "title":
      d.title = d.request.title || u.title;
      render(d);
      persist();
      break;
    case "progress":
    case "processing":
    case "recording":
      if (d.state !== "running") break; // late news while stopping
      live.set(d.id, u);
      render(d);
      break;
    case "done":
      d.path = u.path;
      batch.done++;
      batch.last = d.title;
      markSaved(d.request.url, d.path);
      change(d, "done");
      if (d.request.lyrics) addLyrics(d);
      watchers.forEach((f) => f(d));
      announce();
      break;
    case "failed":
      fail(d, u.message);
      break;
    case "stopped":
      change(d, d.keep ? "paused" : "cancelled");
      announce();
      break;
  }
});

export function setUpDownloads() {
  for (const d of load("downloads", [])) {
    // Nothing is running yet, so these were interrupted by closing the app.
    // Ones held for a later time still wait for it.
    const waiting = d.state === "queued" && Date.now() < holdUntil;
    if (["queued", "running", "stopping"].includes(d.state) && !waiting) d.state = "paused";
    if (d.state === "paused" && d.request.live) d.state = "cancelled"; // can't be resumed
    if (d.state === "done" && !isSaved(d.request.url)) markSaved(d.request.url, d.path);
    downloads.set(d.id, d);
    lastId = Math.max(lastId, d.id);
    render(d);
  }
  renderSummary();
  const keep = [...downloads.values()].filter((d) => ["paused", "failed", "queued"].includes(d.state)).map((d) => d.id);
  invoke("clean_leftovers", { keep });

  onFileChange((from, to) => {
    for (const d of [...downloads.values()]) {
      if (d.state !== "done" || d.path !== from) continue;
      if (to) d.path = to;
      else remove(d);
    }
    persist();
  });
  openTab = setUpTabs($("queue-tabs"));
  setUpSchedule();
  renderHold();
  $("resume-all").onclick = () => {
    for (const d of downloads.values()) if (d.state === "paused") change(d, "queued");
  };
  $("clear-finished").onclick = () => {
    [...downloads.values()].filter(finished).forEach(forget);
    persist();
    renderSummary();
  };
  onSetting((key) => key === "limit" && pump());
}
