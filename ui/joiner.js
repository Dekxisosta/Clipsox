// Joining songs into one MP3, with edits to each. From MP3 Joiner.

import { $, el, invoke, clamp, clock, drag, fileSize, fileUrl, openMenu, startTask, stem, toast } from "./util.js";
import { settings } from "./settings.js";
import { go, onPage, page } from "./nav.js";
import { getWave, drawWave, describeSilence, soundEnds, trimmer } from "./wave.js";
import { addToEditor } from "./editor.js";
import { pausePlayer } from "./player.js";

let items = []; // in play order
let built = null; // { path, total, edited, parts: Map(id -> { start, duration, from }) }
let dirty = false; // changed since it was last built
let sort = "dl-asc";
let wave = null; // of the joined file
let task = null;
let nextId = 1;
const open = new Set(); // ids of songs being edited
const audio = $("jn-audio");
const rows = $("jn-rows");
const thresh = () => Number($("jn-thresh").value);

const byName = (a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" });
const SORTS = {
  "dl-asc": ["Downloaded: oldest first", (a, b) => a.created - b.created || byName(a, b)],
  "dl-desc": ["Downloaded: newest first", (a, b) => b.created - a.created || byName(b, a)],
  "name-asc": ["Name: A to Z", byName],
  "name-desc": ["Name: Z to A", (a, b) => byName(b, a)],
  "dur-asc": ["Length: shortest first", (a, b) => a.duration - b.duration],
  "dur-desc": ["Length: longest first", (a, b) => b.duration - a.duration],
  "size-asc": ["Size: smallest first", (a, b) => a.size - b.size],
  "size-desc": ["Size: largest first", (a, b) => b.size - a.size],
};

const length = (it) => it.end - it.start;
const isCut = (it) => it.start > 0.01 || it.end < it.duration - 0.05;
const order = () => items.map((i) => i.id).join();

// ---- Adding ----

export async function addToJoiner(paths) {
  if (task) return toast("Wait for the current join to finish first.");
  const known = new Set(items.map((i) => i.path));
  const fresh = paths.filter((p) => !known.has(p));
  if (!fresh.length) return toast("Those files are already in the list.");
  const found = (await invoke("media_infos", { paths: fresh })).filter((f) => f.audio && f.duration);
  if (!found.length) return toast("There's no sound in those files.");
  if (found.length < fresh.length) toast(`${fresh.length - found.length} of those files had no sound and were left out.`);
  for (const { path, name, size, created, duration } of found) {
    items.push({ id: nextId++, path, fileName: name, label: stem(name), size, created, duration, volume: 1, pitch: 0, start: 0, end: duration, fadeIn: 0, fadeOut: 0 });
  }
  if (SORTS[sort]) items.sort(SORTS[sort][1]);
  render();
  await build();
}

// ---- Building ----

async function build() {
  if (task || !items.length) return false;
  audio.pause();
  const progress = $("jn-progress");
  const fill = progress.querySelector(".bar div");
  progress.querySelector("p").textContent = `Joining ${items.length} ${items.length === 1 ? "file" : "files"}…`;
  progress.hidden = false;
  $("jn-save").disabled = true;
  const sent = items.map(({ path, label, duration, volume, pitch, start, end, fadeIn, fadeOut }) =>
    ({ path, label, duration, volume, pitch, start, end, fadeIn, fadeOut }));
  const ids = items.map((i) => i.id);
  dirty = false; // edits made while this runs set it again
  task = startTask("join", { items: sent, kbps: settings.bitrate }, (percent) => (fill.style.width = `${percent}%`));
  progress.querySelector("button").onclick = task.cancel;
  showDirty();
  let ok = false;
  try {
    const result = await task.result;
    built = { ...result, parts: new Map(ids.map((id, i) => [id, { ...result.tracks[i], from: sent[i].start }])) };
    if (result.edited) toast(`${result.edited} re-encoded at ${settings.bitrate} kbps. The rest were joined without losing any quality.`);
    await showBuilt();
    ok = true;
  } catch (err) {
    dirty = true;
    toast(err === "Cancelled" ? "Joining was cancelled." : String(err));
  }
  task = null;
  progress.hidden = true;
  fill.style.width = "";
  $("jn-save").disabled = false;
  showDirty();
  return ok;
}

function changed() {
  dirty = true;
  showDirty();
}
const showDirty = () => ($("jn-dirty").hidden = !dirty || Boolean(task));

// ---- The joined file ----

async function showBuilt() {
  const { path, total, edited, parts } = built;
  $("jn-sub").textContent = `${parts.size} ${parts.size === 1 ? "track" : "tracks"} · ${clock(total)}${edited ? ` · ${edited} edited` : ""}`;
  $("jn-segments").replaceChildren(...[...parts].map(([id, part]) => {
    const seg = el("button", { title: items.find((i) => i.id === id)?.label ?? "", tabIndex: -1 });
    seg.style.flex = `${part.duration} 1 0`;
    seg.onclick = (e) => {
      const area = seg.getBoundingClientRect();
      seek(part.start + ((e.clientX - area.left) / area.width) * part.duration);
    };
    return seg;
  }));
  audio.src = await fileUrl(path);
  showTime();
  wave = null;
  $("jn-status").textContent = "Reading the sound…";
  getWave(path, 2000).then((w) => {
    if (built?.path !== path) return;
    wave = w;
    $("jn-status").textContent = "";
    drawMain();
  }, () => ($("jn-status").textContent = "The waveform couldn't be read"));
}

function drawMain() {
  if (!wave) return;
  drawWave($("jn-wave").querySelector("canvas"), wave, thresh());
  $("jn-silence").textContent = describeSilence(wave, thresh());
}

function seek(time) {
  if (!built) return;
  audio.currentTime = clamp(time, 0, built.total);
  showTime();
}

function showTime() {
  const t = audio.currentTime || 0;
  $("jn-time").textContent = `${clock(Math.floor(t))} / ${clock(built?.total ?? 0)}`;
  $("jn-head").style.left = `${built ? clamp(t / built.total, 0, 1) * 100 : 0}%`;
  let playing = null;
  for (const [id, part] of built?.parts ?? []) if (t >= part.start) playing = id;
  for (const row of rows.children) row.classList.toggle("current", Number(row.dataset.id) === playing);
}

function toggle() {
  if (!audio.paused) return audio.pause();
  pausePlayer();
  audio.play().catch(() => toast("The joined file couldn't be played. Try saving it and opening it in another player."));
}

// ---- The list ----

function render() {
  const any = items.length > 0;
  $("jn-empty").hidden = any;
  $("jn-work").hidden = $("jn-save").hidden = $("jn-clear").hidden = $("jn-editor").hidden = !any;
  $("jn-title").textContent = `Tracks (${items.length})`;
  $("jn-sort").value = sort;
  rows.replaceChildren(...items.map(makeRow));
  showTime();
}

function makeRow(it, i) {
  const row = el("li");
  row.dataset.id = it.id;
  const grip = el("button", { className: "grip", textContent: "⠿", title: "Drag to reorder", ariaLabel: `Move ${it.label}. Drag, or press the up and down arrow keys.` });
  grip.onpointerdown = (e) => e.button === 0 && dragRow(e, row);
  grip.onkeydown = (e) => {
    const way = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    const at = items.indexOf(it);
    if (!way || !items[at + way]) return;
    e.preventDefault();
    items.splice(at, 1);
    items.splice(at + way, 0, it);
    reordered();
    rows.querySelector(`[data-id="${it.id}"] .grip`).focus();
  };
  const name = el("button", { className: "name", title: "Play from here" }, el("span", { className: "item-title" }), el("span", { className: "item-status" }));
  name.onclick = () => {
    const part = built?.parts.get(it.id);
    if (!part) return toast("Apply your changes first, so this track is in the joined file.");
    seek(part.start);
    if (audio.paused) toggle();
  };
  const more = el("button", { className: "quiet", textContent: "More", ariaLabel: `More for ${it.label}` });
  more.setAttribute("aria-haspopup", "menu");
  more.onclick = () => openMenu(more, [
    [open.has(it.id) ? "Close editing" : "Edit", () => {
      if (!open.delete(it.id)) open.add(it.id);
      row.replaceWith(makeRow(it, items.indexOf(it)));
      showTime();
    }],
    ["Duplicate", () => {
      items.splice(items.indexOf(it) + 1, 0, { ...it, id: nextId++, label: `${it.label} (copy)` });
      render();
      changed();
    }],
    ["Remove", () => {
      items = items.filter((other) => other !== it);
      open.delete(it.id);
      if (!items.length) return startOver();
      render();
      changed();
    }],
  ]);
  row.append(grip, el("span", { className: "muted index", textContent: i + 1 }), name, el("span", { className: "badges" }), el("span", { className: "muted length" }), more);
  summarize(it, row);
  if (open.has(it.id)) row.append(makeEditor(it, row));
  return row;
}

function summarize(it, row) {
  row.querySelector(".item-title").textContent = it.label;
  const date = new Date(it.created).toLocaleDateString([], { dateStyle: "medium" });
  row.querySelector(".item-status").textContent = [`Downloaded ${date}`, fileSize(it.size), it.label !== stem(it.fileName) && it.fileName].filter(Boolean).join(" · ");
  row.querySelector(".length").textContent = clock(length(it));
  const edits = [
    Math.abs(it.volume - 1) > 0.001 && `Volume ${Math.round(it.volume * 100)}%`,
    it.pitch && `Pitch ${it.pitch > 0 ? "+" : ""}${it.pitch}`,
    isCut(it) && "Cut",
    (it.fadeIn > 0 || it.fadeOut > 0) && "Fade",
  ].filter(Boolean);
  row.querySelector(".badges").replaceChildren(...edits.map((textContent) => el("span", { className: "badge", textContent })));
}

function reordered() {
  sort = "custom";
  render();
  changed();
}

function dragRow(e, row) {
  const was = order();
  row.classList.add("dragging");
  const scroller = $("page-joiner");
  drag(e, (event) => {
    const area = scroller.getBoundingClientRect();
    if (event.clientY < area.top + 60) scroller.scrollTop -= 14;
    else if (event.clientY > area.bottom - 50) scroller.scrollTop += 14;
    const next = [...rows.children].filter((r) => r !== row).find((r) => {
      const box = r.getBoundingClientRect();
      return event.clientY < box.top + box.height / 2;
    });
    if (row.nextElementSibling !== (next ?? null)) rows.insertBefore(row, next ?? null);
  }, () => {
    row.classList.remove("dragging");
    items = [...rows.children].map((r) => items.find((i) => i.id === Number(r.dataset.id)));
    if (order() !== was) reordered();
  });
}

// ---- Editing one track ----

function makeEditor(it, row) {
  const seconds = (name, label) => el("label", { className: "field" }, label, el("input", { type: "number", min: 0, step: 0.1, name }));
  const slider = (name, label, min, max, step) => el("label", { className: "range" }, label, " ", el("output"), el("input", { type: "range", min, max, step, name }));
  const kept = el("p", { className: "muted" });
  const silence = el("p", { className: "muted", textContent: "Reading the sound…" });
  const box = el("div");
  const form = el("form", { className: "edit", onsubmit: (e) => e.preventDefault() },
    box, silence,
    el("div", { className: "fields" }, seconds("start", "Keep from (seconds)"), seconds("end", "Keep to (seconds)"), seconds("fadeIn", "Fade in (seconds)"), seconds("fadeOut", "Fade out (seconds)")),
    kept,
    el("div", { className: "options" },
      el("button", { textContent: "Start at playhead", onclick: () => cutHere("start") }),
      el("button", { textContent: "End at playhead", onclick: () => cutHere("end") }),
      el("button", { textContent: "Trim dead air at the ends", onclick: trimEnds })),
    el("div", { className: "fields" }, slider("volume", "Volume", 0, 200, 1), slider("pitch", "Pitch, same speed", -12, 12, 0.5)),
    el("label", { className: "field" }, "Name in this list", el("input", { type: "text", maxLength: 160, spellcheck: false, value: it.label, name: "label" })),
    el("button", { className: "quiet", textContent: "Reset edits", onclick: () => update({ volume: 1, pitch: 0, start: 0, end: it.duration, fadeIn: 0, fadeOut: 0 }) }));
  const input = (name) => form.elements[name];
  const bar = trimmer(box, { duration: it.duration, start: it.start, end: it.end, change: (start, end) => update({ start, end }) });
  let own = null;

  function show() {
    for (const key of ["start", "end"]) input(key).value = it[key].toFixed(1);
    for (const key of ["fadeIn", "fadeOut"]) input(key).value = Number(it[key].toFixed(1));
    input("volume").value = Math.round(it.volume * 100);
    input("volume").previousElementSibling.textContent = `${Math.round(it.volume * 100)}%`;
    input("pitch").value = it.pitch;
    input("pitch").previousElementSibling.textContent = `${it.pitch > 0 ? "+" : ""}${it.pitch} semitones`;
    kept.textContent = `Keeps ${clock(length(it))} of ${clock(it.duration)}`;
  }
  function update(change) {
    Object.assign(it, change);
    it.fadeIn = clamp(it.fadeIn, 0, length(it));
    it.fadeOut = clamp(it.fadeOut, 0, length(it));
    bar.set(it.start, it.end);
    show();
    summarize(it, row);
    changed();
  }
  function cutHere(key) {
    const part = built?.parts.get(it.id);
    if (!part) return toast("Apply your changes first, so this track is in the joined file.");
    const into = audio.currentTime - part.start;
    if (into < 0 || into > part.duration) return toast("Move the playhead into this track first.");
    const time = part.from + into;
    update(key === "start" ? { start: clamp(time, 0, it.end - 0.1) } : { end: clamp(time, it.start + 0.1, it.duration) });
  }
  function trimEnds() {
    if (!own) return toast("Still reading the sound. Try again in a moment.");
    const ends = soundEnds(own, thresh());
    if (!ends) return toast("This whole track counts as dead air at that level.");
    if (ends.start < 0.15 && ends.end > it.duration - 0.15) return toast("There's no dead air at the start or end.");
    update(ends);
  }

  form.addEventListener("input", ({ target }) => {
    const value = Number(target.value) || 0;
    if (target.name === "volume") update({ volume: value / 100 });
    if (target.name === "pitch") update({ pitch: value });
    if (target.name === "label") {
      it.label = target.value.trim() || stem(it.fileName);
      summarize(it, row);
    }
  });
  form.addEventListener("change", ({ target }) => {
    const value = Number(target.value) || 0;
    if (target.name === "start") update({ start: clamp(value, 0, it.end - 0.1) });
    if (target.name === "end") update({ end: clamp(value || it.duration, it.start + 0.1, it.duration) });
    if (target.name === "fadeIn" || target.name === "fadeOut") update({ [target.name]: value });
  });
  form.redraw = () => {
    if (!own) return;
    bar.draw(own, thresh());
    silence.textContent = describeSilence(own, thresh());
  };
  getWave(it.path, clamp(Math.round(it.duration * 4), 600, 2400)).then((w) => {
    own = w;
    form.redraw();
  }, () => (silence.textContent = "The waveform couldn't be read"));
  show();
  return form;
}

// ---- Saving and starting again ----

function startOver() {
  task?.cancel();
  audio.pause();
  audio.removeAttribute("src");
  items = [];
  built = wave = null;
  open.clear();
  sort = "dl-asc";
  dirty = false;
  $("jn-name").value = "joined";
  showDirty();
  render();
}

async function saveJoined() {
  if ((!built || dirty) && !(await build())) return;
  const to = await invoke("pick_save", { folder: settings.audioFolder, name: $("jn-name").value.replace(/\.mp3$/i, ""), ext: "mp3" });
  if (!to) return;
  try {
    await invoke("copy_file", { from: built.path, to });
    toast(`Saved ${to}`);
  } catch (err) {
    toast(`It couldn't be saved: ${err}`);
  }
}

export function setUpJoiner() {
  $("jn-sort").replaceChildren(...Object.entries(SORTS).map(([key, [name]]) => new Option(name, key)), Object.assign(new Option("Your own order", "custom"), { disabled: true }));
  $("jn-sort").onchange = () => {
    const was = order();
    sort = $("jn-sort").value;
    items.sort(SORTS[sort][1]);
    render();
    if (order() !== was) changed();
  };
  $("jn-add").onclick = $("jn-choose").onclick = async () => {
    const paths = await invoke("pick_files", { kind: "audio" });
    if (paths.length) addToJoiner(paths);
  };
  $("jn-apply").onclick = build;
  $("jn-save").onclick = saveJoined;
  let sure = null;
  $("jn-clear").onclick = () => {
    const button = $("jn-clear");
    const reset = () => {
      clearTimeout(sure);
      sure = null;
      button.textContent = "Start over";
    };
    if (sure) {
      reset();
      return startOver();
    }
    button.textContent = "Click again to clear";
    sure = setTimeout(reset, 3000);
  };
  $("jn-editor").onclick = () => {
    go("editor");
    addToEditor(items.map((i) => i.path), true);
  };
  $("jn-thresh").onchange = () => {
    drawMain();
    for (const form of rows.querySelectorAll("form")) form.redraw();
  };
  new ResizeObserver(drawMain).observe($("jn-wave"));

  $("jn-play").onclick = toggle;
  audio.onplay = () => ($("jn-play").textContent = "Pause");
  audio.onpause = () => ($("jn-play").textContent = "Play");
  audio.ontimeupdate = showTime;
  audio.onended = () => seek(0);
  $("jn-volume").oninput = () => (audio.volume = $("jn-volume").value / 100);
  document.addEventListener("keydown", (e) => {
    if (page() !== "joiner" || !built || e.target.closest("input, select, button, [role=slider], dialog")) return;
    if (e.code === "Space") toggle();
    else if (e.key === "ArrowRight") seek(audio.currentTime + 5);
    else if (e.key === "ArrowLeft") seek(audio.currentTime - 5);
    else return;
    e.preventDefault();
  });
  onPage("joiner", () => requestAnimationFrame(drawMain));
  render();
}
