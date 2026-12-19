// The player for saved files: its queue, its views, and its controls.

import { $, el, invoke, clamp, clock, fileUrl, convertFileSrc, isGif, isVideoFile, load, save, stem, toast, openMenu, baseName } from "./util.js";
import { closePreview } from "./preview.js";
import { onGo, page, setUpTabs } from "./nav.js";
import { alwaysRoll } from "./roll.js";
import { notePlayed, setSpot, spot } from "./shelf.js";
import { showWords, follow, setUpWords, toggleSubtitles } from "./words.js";
import { setUpSound } from "./sound.js";
import { deleteFiles, fileActions, onFileChange } from "./files.js";

const media = $("media");
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3];
const BIG = ["default", "theater", "full"]; // views that take over the page

let list = []; // { path }, in playing order
let inOrder = []; // the same entries, before shuffling
let index = 0;
let loaded = ""; // the file in the player right now
let cameByItself = false; // the queue moved on to this file, rather than someone choosing it
let shuffled = false;
let view = ""; // "default", "theater", "full", "mini", "popout", or "" when closed
let beforeFull = "default";
let part = null; // a stretch to repeat: { from, to }
let sleep = null; // { at } or { end: true }
const turn = { flip: false, rotate: 0 };
let rollTitle = () => {};

const path = () => list[index]?.path ?? "";
const repeat = () => $("repeat").value;

// ---- Queue ----

function mix(entries) {
  const out = [...entries];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Plays files in order, starting from one of them, or shuffled. */
export function playFiles(paths, from = 0, shuffle = false) {
  if (!paths.length) return;
  inOrder = paths.map((p) => ({ path: p }));
  list = [...inOrder];
  index = shuffle ? Math.floor(Math.random() * list.length) : from;
  setShuffle(shuffle);
  closePreview();
  if (isVideoFile(path())) {
    if (!view || view === "mini") setView(load("bigView", "default"));
  } else if (!view) setView("mini");
  return start(index);
}

function setShuffle(on) {
  const playing = list[index];
  shuffled = on;
  $("shuffle").setAttribute("aria-pressed", String(on));
  list = on ? [playing, ...mix(inOrder.filter((e) => e !== playing))] : [...inOrder];
  index = Math.max(0, list.indexOf(playing));
  renderQueue();
}

export function addToQueue(paths, next = false) {
  if (!list.length) return playFiles(paths);
  const entries = paths.map((p) => ({ path: p }));
  inOrder.splice(next ? inOrder.indexOf(list[index]) + 1 : inOrder.length, 0, ...entries);
  list.splice(next ? index + 1 : list.length, 0, ...entries);
  renderQueue();
  toast(next ? "Plays next." : "Added to the queue.");
}

function dropEntry(entry) {
  const at = list.indexOf(entry);
  inOrder = inOrder.filter((e) => e !== entry);
  list.splice(at, 1);
  if (at === index) {
    if (!list.length) return stop();
    const more = at < list.length;
    return void start(more ? at : list.length - 1, more);
  }
  if (at < index) index--;
  renderQueue();
}

/** Where the next or previous file is, or -1. */
function neighbour(step) {
  const to = index + step;
  if (to >= 0 && to < list.length) return to;
  return repeat() === "all" && list.length ? (to + list.length) % list.length : -1;
}

function back() {
  const to = neighbour(-1);
  if (media.currentTime > 3 || to < 0) media.currentTime = 0;
  else start(to);
}

function ended() {
  setSpot(loaded, 0);
  if (sleep?.end) return setSleep(null);
  // GIFs go round and round, unless the queue is just passing through.
  const loops = repeat() === "one" || (isGif(loaded) && repeat() === "none" && !cameByItself);
  const to = loops ? index : neighbour(1);
  if (to === index) {
    media.currentTime = 0;
    media.play();
  } else if (to >= 0) {
    start(to);
    cameByItself = true;
  }
}

const SHOWN = 200;
function renderQueue() {
  $("next").disabled = neighbour(1) < 0;
  const first = Math.max(0, Math.min(index - 3, list.length - SHOWN));
  $("queue-note").textContent = `${index + 1} of ${list.length}`;
  $("queue-list").replaceChildren(...list.slice(first, first + SHOWN).map((entry, i) => {
    const at = first + i;
    const name = stem(entry.path);
    const play = el("button", { className: "up-play", title: name, onclick: () => start(at) }, el("span", { className: "item-title", textContent: name }));
    const more = el("button", { className: "quiet", textContent: "More", ariaLabel: `More for ${name}` });
    more.onclick = () => {
      const move = (to) => {
        const playing = list[index];
        list.splice(list.indexOf(entry), 1);
        list.splice(to === "next" ? list.indexOf(playing) + 1 : to, 0, entry);
        index = list.indexOf(playing);
        if (!shuffled) inOrder = [...list];
        renderQueue();
      };
      openMenu(more, [
        ...(at !== index && at !== index + 1 ? [["Play next", () => move("next")]] : []),
        ...(at > 0 ? [["Move up", () => move(at - 1)]] : []),
        ...(at < list.length - 1 ? [["Move down", () => move(at + 1)]] : []),
        ["Remove from queue", () => dropEntry(entry)],
      ]);
    };
    const row = el("li", {}, play, more);
    if (at === index) row.setAttribute("aria-current", "true");
    return row;
  }));
  $("queue-list").querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
}

// ---- Playing ----

/** Plays the file at a place in the queue. `from` reopens one at a time, after it changed. */
async function start(i, playing = true, from = null) {
  rememberSpot();
  cameByItself = false;
  index = i;
  const entry = list[i];
  const file = (loaded = entry.path);
  const video = isVideoFile(file);
  const name = stem(file);
  setPart(null);
  $("now-title").textContent = $("now-title").title = name;
  $("player").classList.toggle("has-video", video);
  $("cover").hidden = true;
  $("now-time").textContent = "0:00";
  $("now-length").textContent = "";
  $("seek").value = 0;
  rollTitle();
  renderQueue();
  showWords(file);
  const current = () => list[index] === entry && loaded === file;
  const at = from ?? spot(file);
  try {
    const url = await fileUrl(file);
    if (!current()) return;
    media.onloadedmetadata = () => {
      if (!at || at > media.duration - 5) return;
      media.currentTime = at;
      if (from === null) toast(`Carrying on from ${clock(at)}. Press Back to start over.`);
    };
    media.src = url;
    if (playing) await media.play();
  } catch (err) {
    if (err.name === "AbortError" || !current()) return; // replaced by another file
    if (err.name !== "NotSupportedError") {
      toast(String(err));
      return dropEntry(entry);
    }
    toast("Clipsox can't play this kind of file, so it opened in your usual player.");
    invoke("open_media", { path: file }).catch((e) => toast(String(e)));
    return stop();
  }
  if (from === null && playing) notePlayed(file);
  const thumb = await invoke("media_thumb", { path: file }).catch(() => null);
  if (!current()) return;
  const art = thumb && convertFileSrc(thumb);
  if (art && !video) {
    $("cover").src = art;
    $("cover").hidden = false;
  }
  navigator.mediaSession.metadata = new MediaMetadata({ title: name, artist: "Clipsox", artwork: art ? [{ src: art }] : [] });
}

/** Files over five minutes carry on from where they were left. */
function rememberSpot() {
  if (!loaded || !(media.duration > 300)) return;
  const { currentTime: now, duration } = media;
  setSpot(loaded, now > 20 && now < duration - 20 ? now : 0);
}

function stop() {
  rememberSpot();
  setView("");
  setSleep(null);
  list = [];
  inOrder = [];
  index = 0;
  loaded = "";
  media.pause();
  media.removeAttribute("src");
  media.load();
}

export const pausePlayer = () => media.pause();
const toggle = () => (media.paused ? media.play().catch(() => {}) : media.pause());
const skip = (seconds) => media.duration && (media.currentTime = clamp(media.currentTime + seconds, 0, media.duration));

function setVolume(percent) {
  $("volume").value = clamp(percent, 0, 100);
  media.volume = $("volume").value / 100;
  media.muted = false;
  localStorage.setItem("volume", $("volume").value);
}

function setSpeed(speed) {
  $("speed").value = speed;
  media.defaultPlaybackRate = media.playbackRate = speed;
}

// ---- Views ----

async function setView(to) {
  if (to === view) return;
  const from = view;
  view = to;
  if (to === "full") beforeFull = ["default", "theater", "mini"].includes(from) ? from : "default";
  if (to === "default" || to === "theater") save("bigView", to);
  document.body.dataset.view = to;
  $("player").hidden = !to;
  for (const button of $("views").children) button.setAttribute("aria-pressed", String(button.dataset.view === to));
  wake();
  if (from === "full") await invoke("set_fullscreen", { on: false });
  if (from === "popout") await invoke("set_mini", { on: false, video: false });
  if (view !== to) return;
  if (to === "full") await invoke("set_fullscreen", { on: true });
  if (to === "popout") await invoke("set_mini", { on: true, video: isVideoFile(path()) });
}
const leaveFull = () => setView(beforeFull);

// In full screen, the controls get out of the way.
let idle;
function wake() {
  document.body.classList.remove("idle");
  clearTimeout(idle);
  if (view === "full") idle = setTimeout(() => !media.paused && document.body.classList.add("idle"), 2500);
}

function setTurn(change) {
  Object.assign(turn, change);
  media.classList.toggle("sideways", turn.rotate % 180 !== 0);
  media.style.transform = `rotate(${turn.rotate}deg) scaleX(${turn.flip ? -1 : 1})`;
}

// ---- Extras ----

function setPart(next) {
  part = next;
  $("part").hidden = !part;
  if (part) $("part").textContent = part.to == null ? `From ${clock(part.from)}: choose the end` : `Repeating ${clock(part.from)} to ${clock(part.to)}`;
}

/** Marks the start of a part to repeat, then its end, then stops. */
function nextPart() {
  const now = media.currentTime;
  if (!part) setPart({ from: now, to: null });
  else if (part.to == null && now > part.from + 0.3) setPart({ ...part, to: now });
  else setPart(null);
}

function setSleep(next) {
  sleep = next;
  $("sleep").hidden = !sleep;
  if (sleep) $("sleep").textContent = sleep.end ? "Stops after this file" : `Stops at ${new Date(sleep.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

async function saveFrame() {
  try {
    toast(`Saved ${baseName(await invoke("save_frame", { path: path(), time: media.currentTime }))} next to the video.`);
  } catch (err) {
    toast(String(err));
  }
}

const SHORTCUTS = [
  ["Space or K", "Play or pause"], ["Left, Right", "Skip 5 seconds"], ["J, L", "Skip 10 seconds"], ["0 to 9", "Jump to 0% to 90%"],
  ["Up, Down", "Volume"], ["M", "Mute"], ["N, P", "Next or previous file"], ["< and >", "Slower or faster"],
  ["F", "Full screen"], ["T", "Theater"], ["I", "Mini"], ["D", "Default view"], ["C", "Subtitles"],
  ["S", "Shuffle"], ["R", "Change repeat"], ["A", "Repeat a part"], ["Delete", "Delete the file"], ["?", "This list"],
];

function moreMenu() {
  const button = $("player-more");
  const minutes = (n) => [`${n} minutes`, () => setSleep({ at: Date.now() + n * 60000 })];
  openMenu(button, [
    [!part ? "Repeat a part: start here" : part.to == null ? "Repeat a part: end here" : "Stop repeating the part", nextPart],
    ["Sleep timer…", () => openMenu(button, [
      minutes(15), minutes(30), minutes(60), ["After this file", () => setSleep({ end: true })],
      ...(sleep ? [["Turn off", () => setSleep(null)]] : []),
    ])],
    ...(isVideoFile(path()) ? [
      ["Save this picture", saveFrame],
      ["Flip and rotate…", () => openMenu(button, [
        ["Flip sideways", () => setTurn({ flip: !turn.flip })],
        ["Rotate", () => setTurn({ rotate: turn.rotate + 90 })],
        ["Back to normal", () => setTurn({ flip: false, rotate: 0 })],
      ])],
    ] : []),
    ["Keyboard shortcuts", () => $("keys-dialog").showModal()],
    ["This file…", () => openMenu(button, fileActions(button, path(), false))],
  ]);
}

function onKey(e) {
  if (!view || e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented) return;
  if (document.querySelector("dialog[open], :popover-open")) return;
  // The editor and the joiner have keys of their own.
  if (view === "mini" && ["editor", "joiner"].includes(page())) return;
  if (e.target.closest("input:not([type=range], [type=checkbox]), select, textarea, .trimmer")) return;
  if (e.target.closest("button, input") && [" ", "Enter"].includes(e.key)) return;
  if (e.key.startsWith("Arrow") && (view === "mini" || e.target.closest("input, [role=tab]"))) return;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const faster = (step) => setSpeed(SPEEDS[clamp(SPEEDS.indexOf(Number($("speed").value)) + step, 0, SPEEDS.length - 1)]);
  const escape = { full: leaveFull, popout: () => setView("default") }[view];
  const act = {
    " ": toggle, k: toggle,
    ArrowLeft: () => skip(-5), ArrowRight: () => skip(5), j: () => skip(-10), l: () => skip(10),
    ArrowUp: () => setVolume(Number($("volume").value) + 5), ArrowDown: () => setVolume($("volume").value - 5),
    m: () => (media.muted = !media.muted),
    n: () => $("next").click(), p: back,
    "<": () => faster(-1), ">": () => faster(1),
    f: () => (view === "full" ? leaveFull() : setView("full")),
    t: () => setView("theater"), i: () => setView("mini"), d: () => setView("default"),
    Escape: escape,
    c: () => toggleSubtitles() || toast("This file has no subtitles."),
    s: () => $("shuffle").click(),
    r: () => {
      $("repeat").selectedIndex = ($("repeat").selectedIndex + 1) % 3;
      renderQueue();
      toast($("repeat").selectedOptions[0].text);
    },
    a: nextPart,
    Delete: () => deleteFiles([path()]),
    "?": () => $("keys-dialog").showModal(),
  }[key] ?? (/^\d$/.test(key) && media.duration ? () => (media.currentTime = (media.duration * key) / 10) : undefined);
  if (!act) return;
  e.preventDefault();
  act();
  wake();
}

export function setUpPlayer() {
  rollTitle = alwaysRoll($("now-title"));
  setUpWords();
  setUpSound();
  setUpTabs($("side-tabs"), follow);
  $("play").onclick = media.onclick = toggle;
  media.ondblclick = () => (view === "full" ? leaveFull() : setView("full"));
  media.onplay = () => ($("play").textContent = "Pause");
  media.onpause = () => {
    $("play").textContent = "Play";
    wake();
  };
  media.onended = ended;
  media.onvolumechange = () => ($("volume").title = media.muted ? "Muted" : `${$("volume").value}%`);
  let remembered = 0;
  let seeking = false;
  media.ontimeupdate = () => {
    const now = media.currentTime;
    if (part?.to != null && (now >= part.to || now < part.from - 0.5)) media.currentTime = part.from;
    $("now-time").textContent = clock(Math.floor(now));
    if (!seeking) $("seek").value = media.duration ? (now / media.duration) * 1000 : 0;
    follow();
    if (Math.abs(now - remembered) > 10) {
      remembered = now;
      rememberSpot();
    }
  };
  media.ondurationchange = () => ($("now-length").textContent = Number.isFinite(media.duration) ? clock(media.duration) : "");
  $("seek").oninput = () => {
    seeking = true;
    if (media.duration) media.currentTime = ($("seek").value / 1000) * media.duration;
  };
  $("seek").onchange = () => (seeking = false);
  setVolume(Number(localStorage.getItem("volume") ?? 100));
  $("volume").oninput = () => setVolume($("volume").value);
  $("prev").onclick = back;
  $("next").onclick = () => neighbour(1) >= 0 && start(neighbour(1));
  $("repeat").onchange = renderQueue;
  $("shuffle").onclick = () => setShuffle(!shuffled);
  $("speed").replaceChildren(...SPEEDS.map((s) => new Option(s === 1 ? "Normal speed" : `${s}× speed`, s)));
  setSpeed(1);
  $("speed").onchange = () => setSpeed(Number($("speed").value));
  for (const button of $("views").children) {
    const { view: name } = button.dataset;
    button.onclick = () => (name === "full" && view === "full" ? leaveFull() : setView(name));
  }
  $("expand").onclick = () => setView(load("bigView", "default"));
  $("player-more").onclick = moreMenu;
  $("player-delete").onclick = () => deleteFiles([path()]);
  $("player-close").onclick = stop;
  $("part").onclick = () => setPart(null);
  $("sleep").onclick = () => setSleep(null);
  $("keys-list").append(...SHORTCUTS.flatMap(([keys, what]) => [el("dt", { textContent: keys }), el("dd", { textContent: what })]));
  $("keys-close").onclick = () => $("keys-dialog").close();
  document.addEventListener("keydown", onKey);
  document.addEventListener("pointermove", wake);
  document.addEventListener("lyrics-added", (e) => e.detail === loaded && showWords(loaded));
  // Going to another page leaves the player running in its corner.
  onGo(() => BIG.includes(view) && setView("mini"));
  setInterval(() => {
    if (!sleep?.at || Date.now() < sleep.at) return;
    media.pause();
    setSleep(null);
  }, 1000);
  onFileChange((from, to) => {
    const entries = list.filter((e) => e.path === from);
    if (!entries.length) return;
    const time = media.currentTime;
    const playing = !media.paused;
    const open = loaded === from;
    if (open) loaded = ""; // so its place isn't saved under the old name
    if (!to) return entries.forEach(dropEntry);
    for (const entry of entries) entry.path = to;
    if (open) start(index, playing, time);
    else renderQueue();
  });
  const keys = {
    play: toggle, pause: pausePlayer, stop, previoustrack: back, nexttrack: () => $("next").click(),
    seekbackward: () => skip(-10), seekforward: () => skip(10), seekto: (d) => (media.currentTime = d.seekTime),
  };
  for (const [name, run] of Object.entries(keys)) navigator.mediaSession.setActionHandler(name, run);
}
