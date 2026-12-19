// The multitrack editor: layers of clips that can be recorded, moved, cut and mixed.
//
// A clip is a window onto a sound, so edits never change the sound itself and
// undo only has to remember the list of clips. Times are in seconds.

import { $, el, invoke, clamp, clock, cssColor, drag, fillSelect, fineClock, load, save, openMenu, startTask, stem, toast, baseName } from "./util.js";
import { settings, AUDIO_FORMATS, BITRATES } from "./settings.js";
import { onPage, page } from "./nav.js";
import { pausePlayer } from "./player.js";

const RATE = 48000;
const BLOCK = 256; // samples behind each stored peak
const HEAD = 200; // width of the track controls, also in style.css
const scroll = $("ed-scroll");

let doc = blank();
let past = [];
let future = [];
let before = JSON.stringify(doc); // as of the last change
let file = null; // where the project was last saved
let head = 0; // the playhead
let zoom = 50; // pixels a second
let range = null; // { from, to }
let track = null; // id of the chosen track
const chosen = new Set(); // ids of chosen clips
let copied = [];
let playing = null;
let recording = null;

function blank() {
  return { name: "Mix", tracks: [] };
}
const newId = () => crypto.randomUUID();
const clipsOf = (tracks = doc.tracks) => tracks.flatMap((t) => t.clips);
const endOf = (c) => c.start + c.duration;
const total = () => Math.max(0, ...clipsOf().map(endOf));
const chosenClips = () => clipsOf().filter((c) => chosen.has(c.id));
const status = (text) => ($("ed-status").textContent = text);

// ---- Sounds ----

const sounds = new Map(); // id -> Promise of { buffer, peaks }
const ready = new Map(); // the same, once loaded

function loadSound(id) {
  if (!sounds.has(id)) {
    const loading = readSound(id);
    loading.then((s) => ready.set(id, s), () => sounds.delete(id));
    sounds.set(id, loading);
  }
  return sounds.get(id);
}

async function readSound(id) {
  const pcm = new Int16Array(await invoke("studio_read", { id }));
  const length = pcm.length >> 1;
  const buffer = new AudioBuffer({ length, numberOfChannels: 2, sampleRate: RATE });
  const [left, right] = [buffer.getChannelData(0), buffer.getChannelData(1)];
  const peaks = new Float32Array(Math.ceil(length / BLOCK));
  for (let i = 0; i < length; i++) {
    left[i] = pcm[i * 2] / 32768;
    right[i] = pcm[i * 2 + 1] / 32768;
    const loud = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    const block = (i / BLOCK) | 0;
    if (loud > peaks[block]) peaks[block] = loud;
  }
  return { buffer, peaks };
}

const loadAll = () => Promise.all(clipsOf().map((c) => loadSound(c.sound)));

// ---- Changing the project ----

/** Call after any finished change to `doc`. */
function commit() {
  const now = JSON.stringify(doc);
  if (now !== before) {
    past.push(before);
    if (past.length > 200) past.shift();
    future = [];
    before = now;
    save("studio", { doc, file });
    if (playing) play(position());
  }
  render();
}

function restore(from, to) {
  if (!from.length) return;
  to.push(before);
  before = from.pop();
  doc = JSON.parse(before);
  save("studio", { doc, file });
  if (playing) play(position());
  render();
}

function replaceProject(next, path) {
  stop();
  doc = next;
  file = path;
  before = JSON.stringify(doc);
  past = [];
  future = [];
  chosen.clear();
  range = null;
  track = doc.tracks[0]?.id ?? null;
  head = 0;
  save("studio", { doc, file });
  render();
  loadAll().then(fit, (err) => toast(String(err)));
}

function addTrack(name = `Track ${doc.tracks.length + 1}`) {
  const t = { id: newId(), name, gain: 1, pan: 0, mute: false, solo: false, clips: [] };
  doc.tracks.push(t);
  track = t.id;
  return t;
}

const makeClip = (sound, name, start, duration, offset = 0) =>
  ({ id: newId(), sound, name, start, offset, duration, gain: 1, fadeIn: 0, fadeOut: 0 });

/** Puts each file on a track of its own, or all on one, end to end. */
export async function addToEditor(paths, inOrder = false) {
  const start = inOrder ? 0 : head;
  const line = inOrder ? addTrack("Joined") : null;
  let at = start;
  for (const [i, path] of paths.entries()) {
    status(`Adding ${baseName(path)}${paths.length > 1 ? ` (${i + 1} of ${paths.length})` : ""}…`);
    try {
      const sound = await invoke("studio_import", { path });
      await loadSound(sound.id);
      const clip = makeClip(sound.id, stem(path), at, sound.duration);
      (line ?? addTrack(stem(path).slice(0, 40))).clips.push(clip);
      if (line) at += sound.duration;
      chosen.clear();
      chosen.add(clip.id);
      commit();
    } catch (err) {
      toast(`${baseName(path)}: ${err}`);
    }
  }
  status("");
  fit();
}

/** Splits a clip at a time and returns the new right-hand half. */
function splitClip(t, c, time) {
  const left = time - c.start;
  if (left < 0.005 || left > c.duration - 0.005) return null;
  const right = { ...c, id: newId(), start: time, offset: c.offset + left, duration: c.duration - left, fadeIn: 0 };
  right.fadeOut = Math.min(c.fadeOut, right.duration);
  c.duration = left;
  c.fadeOut = 0;
  c.fadeIn = Math.min(c.fadeIn, left);
  t.clips.push(right);
  return right;
}

const inScope = () => doc.tracks.filter((t) => !track || t.id === track);

/** The clips an action is for. A selected stretch of time is split out first. */
function targets() {
  if (!range) return chosenClips();
  const found = [];
  for (const t of inScope()) {
    for (const c of [...t.clips]) {
      if (endOf(c) <= range.from || c.start >= range.to) continue;
      const inside = splitClip(t, c, range.from) ?? c;
      splitClip(t, inside, range.to);
      found.push(inside);
    }
  }
  return found;
}

function removeClips(list) {
  const ids = new Set(list.map((c) => c.id));
  for (const t of doc.tracks) t.clips = t.clips.filter((c) => !ids.has(c.id));
  ids.forEach((id) => chosen.delete(id));
}

const ACTIONS = {
  undo: () => restore(past, future),
  redo: () => restore(future, past),
  split() {
    const at = playing ? position() : head;
    const picked = chosenClips();
    let done = false;
    for (const t of doc.tracks) {
      for (const c of [...t.clips]) if (!picked.length || chosen.has(c.id)) done = Boolean(splitClip(t, c, at)) || done;
    }
    if (!done) toast("Put the playhead over a clip first, then split.");
    commit();
  },
  copy() {
    const list = targets();
    if (!list.length) return nothing();
    const first = range?.from ?? Math.min(...list.map((c) => c.start));
    const top = doc.tracks.findIndex((t) => t.clips.some((c) => list.includes(c)));
    copied = list.map((c) => ({
      ...c,
      start: c.start - first,
      row: doc.tracks.findIndex((t) => t.clips.includes(c)) - top,
    }));
    commit();
  },
  cut() {
    ACTIONS.copy();
    ACTIONS.remove();
  },
  paste() {
    if (!copied.length) return toast("Copy a clip first.");
    const top = Math.max(0, doc.tracks.findIndex((t) => t.id === track));
    chosen.clear();
    range = null;
    for (const { row, ...c } of copied) {
      while (doc.tracks.length <= top + row) addTrack();
      const clip = { ...c, id: newId(), start: head + c.start };
      doc.tracks[top + row].clips.push(clip);
      chosen.add(clip.id);
    }
    commit();
  },
  duplicate() {
    const list = targets();
    if (!list.length) return nothing();
    const shift = Math.max(...list.map(endOf)) - Math.min(...list.map((c) => c.start));
    chosen.clear();
    range = null;
    for (const c of list) {
      const copy = { ...c, id: newId(), start: c.start + shift };
      doc.tracks.find((t) => t.clips.includes(c)).clips.push(copy);
      chosen.add(copy.id);
    }
    commit();
  },
  remove() {
    const list = targets();
    if (!list.length) return nothing();
    removeClips(list);
    commit();
  },
  ripple() {
    const list = targets();
    if (!list.length) return nothing();
    for (const t of doc.tracks) {
      const gone = list.filter((c) => t.clips.includes(c));
      if (!gone.length) continue;
      const from = range?.from ?? Math.min(...gone.map((c) => c.start));
      const to = range?.to ?? Math.max(...gone.map(endOf));
      removeClips(gone);
      for (const c of t.clips) if (c.start >= to - 0.001) c.start -= to - from;
    }
    if (range) head = range.from;
    range = null;
    commit();
  },
  zoomIn: () => setZoom(zoom * 1.5),
  zoomOut: () => setZoom(zoom / 1.5),
  fit,
};
const nothing = () => toast("Click a clip or drag over a stretch of time first.");

// ---- Effects ----

/** name: [label of its slider, lowest, highest, starting value, unit] */
const EFFECTS = {
  normalize: ["Make as loud as possible"],
  pitch: ["Change pitch", "Semitones", -12, 12, 2, ""],
  speed: ["Change speed", "Speed", 50, 200, 125, "%"],
  reverse: ["Reverse"],
  noise: ["Reduce background noise", "Strength", 1, 40, 12, " dB"],
  echo: ["Echo", "Delay", 50, 1000, 300, " ms"],
  reverb: ["Reverb", "Amount", 1, 100, 50, "%"],
  bass: ["Bass", "Change", -20, 20, 6, " dB"],
  treble: ["Treble", "Change", -20, 20, 4, " dB"],
  compressor: ["Even out loud and quiet parts", "Strength", 2, 12, 4, ":1"],
  silence: ["Remove silent gaps", "Counts as silence below", -70, -20, -45, " dB"],
};

function askAmount([title, label, min, max, value, unit]) {
  const dialog = $("effect-dialog");
  const input = $("effect-amount");
  $("effect-title").textContent = title;
  $("effect-label").textContent = label;
  Object.assign(input, { min, max });
  input.value = value;
  input.oninput = () => ($("effect-value").textContent = `${input.value}${unit}`);
  input.oninput();
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => (dialog.onclose = () => resolve(dialog.returnValue === "ok" ? Number(input.value) : null)));
}

async function applyEffect(name) {
  if (!range && !chosen.size) return nothing();
  const effect = EFFECTS[name];
  const amount = effect.length > 1 ? await askAmount(effect) : 0;
  if (amount === null) return;
  const list = targets();
  if (!list.length) return nothing();
  status(`${effect[0]}…`);
  try {
    if (name === "normalize") {
      for (const c of list) {
        const { peaks } = await loadSound(c.sound);
        const part = peaks.subarray(Math.floor((c.offset * RATE) / BLOCK), Math.ceil(((c.offset + c.duration) * RATE) / BLOCK));
        const peak = part.reduce((a, b) => Math.max(a, b), 0);
        if (peak > 0.0001) c.gain = Math.min(0.97 / peak, 30);
      }
    } else {
      // All of them first, so a failure halfway changes nothing.
      const made = await Promise.all(list.map((c) => invoke("studio_effect", { id: c.sound, offset: c.offset, duration: c.duration, effect: name, amount })));
      await Promise.all(made.map((s) => loadSound(s.id)));
      list.forEach((c, i) => {
        Object.assign(c, { sound: made[i].id, offset: 0, duration: made[i].duration });
        c.fadeIn = Math.min(c.fadeIn, c.duration);
        c.fadeOut = Math.min(c.fadeOut, c.duration - c.fadeIn);
      });
    }
    chosen.clear();
    list.forEach((c) => chosen.add(c.id));
    range = null;
  } catch (err) {
    toast(String(err));
  }
  commit();
  status("");
}

// ---- Playing ----

let ctx = null;
let master, analyser;
function audio() {
  if (!ctx) {
    ctx = new AudioContext({ sampleRate: RATE });
    master = ctx.createGain();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    master.connect(analyser).connect(ctx.destination);
  }
  return ctx;
}

const position = () => (playing ? playing.from + Math.max(0, ctx.currentTime - playing.at) : head);

function isHeard(t) {
  return !t.mute && (t.solo || !doc.tracks.some((other) => other.solo));
}

function setStrips() {
  for (const t of doc.tracks) {
    const strip = playing?.strips.get(t.id);
    if (!strip) continue;
    strip.gain.gain.value = isHeard(t) ? t.gain : 0;
    strip.pan.pan.value = t.pan;
  }
}

/** How loud a clip is at `t` seconds into it. */
const loudness = (c, t) =>
  c.gain * (c.fadeIn > 0 ? clamp(t / c.fadeIn, 0, 1) : 1) * (c.fadeOut > 0 ? clamp((c.duration - t) / c.fadeOut, 0, 1) : 1);

function play(from = head) {
  silence();
  audio().resume();
  const at = ctx.currentTime + 0.06;
  playing = { at, from, strips: new Map(), sources: [] };
  for (const t of doc.tracks) {
    const strip = { gain: ctx.createGain(), pan: ctx.createStereoPanner() };
    strip.gain.connect(strip.pan).connect(master);
    playing.strips.set(t.id, strip);
    for (const c of t.clips) {
      const sound = ready.get(c.sound);
      if (!sound || endOf(c) <= from) continue;
      const into = Math.max(0, from - c.start);
      const when = at + Math.max(0, c.start - from);
      const source = new AudioBufferSourceNode(ctx, { buffer: sound.buffer });
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(loudness(c, into), when);
      for (const t of [c.fadeIn, c.duration - c.fadeOut, c.duration]) {
        if (t > into) gain.gain.linearRampToValueAtTime(loudness(c, t), when + t - into);
      }
      source.connect(gain).connect(strip.gain);
      source.start(when, c.offset + into, c.duration - into);
      playing.sources.push(source);
    }
  }
  setStrips();
  $("ed-play").textContent = "Pause";
}

function silence() {
  for (const s of playing?.sources ?? []) s.stop();
  for (const { pan } of playing?.strips.values() ?? []) pan.disconnect();
  playing = null;
}

function pause() {
  if (!playing) return;
  head = position();
  silence();
  $("ed-play").textContent = "Play";
  showHead();
}

async function toggle() {
  if (recording) return stopRecording();
  if (playing) return pause();
  if (!clipsOf().length) return;
  pausePlayer();
  status("Loading sounds…");
  try {
    await loadAll();
  } catch (err) {
    toast(String(err));
  }
  status("");
  if (head >= total() - 0.01) head = 0;
  if ($("ed-loop").checked && range && (head < range.from || head >= range.to)) head = range.from;
  play();
}

function stop() {
  if (recording) stopRecording();
  pause();
}

function setHead(time) {
  head = Math.max(0, time);
  if (playing && !recording) play(head);
  showHead();
}

// On a timer, not animation frames, so it carries on while the window is hidden.
setInterval(() => {
  if (!playing) return;
  const now = position();
  const looping = $("ed-loop").checked && !recording;
  const end = looping && range ? range.to : total();
  if (now >= end && !recording) {
    if (looping) play(range ? range.from : 0);
    else {
      pause();
      head = end;
      showHead();
    }
  }
}, 25);

const heard = new Float32Array(1024);
function frame() {
  requestAnimationFrame(frame);
  if (page() !== "editor") return;
  let loud = 0;
  const source = recording?.analyser ?? (playing && analyser);
  if (source) {
    source.getFloatTimeDomainData(heard);
    loud = heard.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
  }
  $("ed-meter").firstElementChild.style.width = `${clamp((20 * Math.log10(Math.max(loud, 1e-4)) + 60) / 60, 0, 1) * 100}%`;
  $("ed-meter").classList.toggle("clipping", loud >= 0.999);
  if (recording) drawRecording();
  if (playing) showHead();
}

// ---- Recording ----

const showSources = (mics) =>
  fillSelect($("ed-source"), [["", "Default microphone"], ...mics, ["computer", "Computer sound"]], load("recordFrom", ""));

async function listSources() {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const mics = devices
    .filter((d) => d.kind === "audioinput" && !["default", "communications"].includes(d.deviceId))
    .map((d, i) => [d.deviceId || "", d.label || `Microphone ${i + 1}`]);
  showSources(mics.filter(([id]) => id));
}

async function openSource() {
  const from = $("ed-source").value;
  if (from === "computer") {
    // Windows only shares its sound along with a screen. The picture is dropped.
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true, systemAudio: "include" });
    stream.getVideoTracks().forEach((t) => (t.enabled = false));
    if (stream.getAudioTracks().length) return stream;
    stream.getTracks().forEach((t) => t.stop());
    throw new Error("No sound was shared. Pick a whole screen and turn on “Also share system audio”.");
  }
  // Clean-up meant for calls would spoil music.
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  if (from) audio.deviceId = { exact: from };
  return navigator.mediaDevices.getUserMedia({ audio });
}

async function record() {
  if (recording) return stopRecording();
  pause();
  pausePlayer();
  $("ed-rec").disabled = true;
  try {
    const stream = await openSource();
    listSources(); // microphones only have names once one has been allowed
    await audio().resume();
    if (!ctx.recorderReady) {
      await ctx.audioWorklet.addModule("recorder.js");
      ctx.recorderReady = true;
    }
    await loadAll();
    let t = doc.tracks.find((other) => other.id === track);
    if (!t || t.clips.some((c) => endOf(c) > head)) t = addTrack(`Recording ${doc.tracks.filter((o) => o.name.startsWith("Recording")).length + 1}`);
    const input = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    const node = new AudioWorkletNode(ctx, "recorder");
    const meter = ctx.createAnalyser();
    meter.fftSize = 1024;
    input.connect(node);
    input.connect(meter);
    const muted = ctx.createGain(); // a node is only run if it leads somewhere
    muted.gain.value = 0;
    node.connect(muted).connect(ctx.destination);
    play(head);
    recording = { stream, input, node, analyser: meter, track: t.id, start: head, chunks: [], peaks: [], first: null };
    node.port.onmessage = ({ data }) => {
      if (!recording) return;
      recording.first ??= data.time;
      recording.chunks.push(data);
      recording.peaks.push(Math.max(...data.left.map(Math.abs), ...data.right.map(Math.abs)));
    };
    stream.getAudioTracks()[0].onended = stopRecording;
    $("ed-rec").lastElementChild.textContent = "Stop";
    $("ed-rec").classList.add("on");
    status("Recording…");
    render();
  } catch (err) {
    const refused = err.name === "NotAllowedError";
    toast(refused ? "Recording wasn't allowed. Check Windows Settings > Privacy & security > Microphone."
      : err.name === "NotFoundError" ? "No microphone was found." : err.message ?? String(err));
  }
  $("ed-rec").disabled = false;
}

async function stopRecording() {
  const r = recording;
  if (!r) return;
  // What was heard live reached you this much later than it was sent.
  const late = playing ? (ctx.outputLatency || ctx.baseLatency || 0) + (r.stream.getAudioTracks()[0]?.getSettings().latency ?? 0) : 0;
  const began = playing?.at ?? r.first;
  recording = null;
  pause();
  r.stream.getTracks().forEach((t) => t.stop());
  r.input.disconnect();
  r.node.disconnect();
  $("ed-rec").lastElementChild.textContent = "Record";
  $("ed-rec").classList.remove("on");
  status("Saving the recording…");

  const length = r.chunks.reduce((n, c) => n + c.left.length, 0);
  const pcm = new Int16Array(length * 2);
  let i = 0;
  const whole = (v) => clamp(Math.round(v * 32767), -32768, 32767);
  for (const { left, right } of r.chunks) {
    for (let s = 0; s < left.length; s++) {
      pcm[i++] = whole(left[s]);
      pcm[i++] = whole(right[s]);
    }
  }
  try {
    const sound = await invoke("studio_store", new Uint8Array(pcm.buffer));
    await loadSound(sound.id);
    const t = doc.tracks.find((other) => other.id === r.track) ?? addTrack("Recording");
    const skip = clamp(began - r.first + late, 0, sound.duration - 0.01);
    const clip = makeClip(sound.id, `Recording ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`, r.start, sound.duration - skip, skip);
    t.clips.push(clip);
    chosen.clear();
    chosen.add(clip.id);
  } catch (err) {
    toast(String(err));
  }
  status("");
  commit();
}

/** The recording so far, drawn where its clip will be. */
function drawRecording() {
  const box = $("ed-tracks").querySelector(".clip.live");
  if (!box) return;
  const width = Math.max(2, (position() - recording.start) * zoom);
  box.style.width = `${width}px`;
  const canvas = box.firstElementChild;
  const shown = Math.min(width, 1200);
  canvas.style.left = `${width - shown}px`;
  canvas.style.width = `${shown}px`;
  const each = 128 / RATE; // seconds in each chunk
  paint(canvas, shown, (x) => {
    const at = recording.peaks.length - (shown - x) / zoom / each;
    const peaks = recording.peaks.slice(Math.max(0, Math.floor(at)), Math.max(1, Math.ceil(at + 1 / zoom / each)));
    return Math.max(0, ...peaks);
  });
}

// ---- On screen ----

function paint(canvas, width, peakAt) {
  const height = canvas.clientHeight;
  if (width < 1 || !height) return;
  canvas.width = Math.round(width * devicePixelRatio);
  canvas.height = Math.round(height * devicePixelRatio);
  const g = canvas.getContext("2d");
  g.scale(devicePixelRatio, devicePixelRatio);
  g.fillStyle = cssColor("--ink");
  for (let x = 0; x < width; x++) {
    const h = Math.max(1, Math.min(1, peakAt(x)) * (height - 4));
    g.fillRect(x, (height - h) / 2, 1, h);
  }
}

/** Draws the part of a clip that's in view. */
function drawClip(box, c) {
  const canvas = box.querySelector("canvas");
  const sound = ready.get(c.sound);
  const left = Math.max(0, scroll.scrollLeft - 200 - c.start * zoom);
  const right = Math.min(c.duration * zoom, scroll.scrollLeft + scroll.clientWidth + 200 - c.start * zoom);
  canvas.hidden = !sound || right <= left;
  if (canvas.hidden) return;
  canvas.style.left = `${left}px`;
  canvas.style.width = `${right - left}px`;
  const { peaks, buffer } = sound;
  const perPixel = RATE / zoom;
  const data = buffer.getChannelData(0);
  paint(canvas, right - left, (x) => {
    const t = (left + x) / zoom;
    const from = (c.offset + t) * RATE;
    let peak = 0;
    if (perPixel > BLOCK) {
      const last = Math.min(peaks.length, Math.ceil((from + perPixel) / BLOCK));
      for (let i = Math.floor(from / BLOCK); i < last; i++) if (peaks[i] > peak) peak = peaks[i];
    } else {
      const last = Math.min(data.length, Math.ceil(from + perPixel));
      for (let i = Math.floor(from); i < last; i++) peak = Math.max(peak, Math.abs(data[i]));
    }
    return peak * loudness(c, t);
  });
}

function drawClips() {
  const byId = new Map(clipsOf().map((c) => [c.id, c]));
  for (const box of $("ed-tracks").querySelectorAll(".clip[data-id]")) drawClip(box, byId.get(box.dataset.id));
}

function drawRuler() {
  const canvas = $("ed-ruler").querySelector("canvas");
  const width = scroll.clientWidth - HEAD;
  if (width < 1) return;
  canvas.style.left = `${scroll.scrollLeft}px`;
  canvas.style.width = `${width}px`;
  canvas.width = Math.round(width * devicePixelRatio);
  canvas.height = Math.round(28 * devicePixelRatio);
  const g = canvas.getContext("2d");
  g.scale(devicePixelRatio, devicePixelRatio);
  g.fillStyle = cssColor("--muted");
  g.font = "11px Segoe UI, sans-serif";
  const step = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800].find((s) => s * zoom >= 64) ?? 3600;
  const from = scroll.scrollLeft / zoom;
  for (let i = Math.floor(from / step); i * step <= from + width / zoom; i++) {
    const x = (i * step - from) * zoom;
    g.fillRect(x, 18, 1, 10);
    g.fillText(step < 1 ? fineClock(i * step) : clock(i * step), x + 4, 13);
    for (let k = 1; k < 5; k++) g.fillRect(x + (k * step * zoom) / 5, 23, 1, 5);
  }
}

function showHead() {
  const now = position();
  const x = now * zoom;
  $("ed-head").style.left = `${HEAD + x}px`;
  $("ed-time").textContent = `${fineClock(now)} / ${clock(total())}`;
  if (!playing) return;
  const view = scroll.clientWidth - HEAD;
  if (x > scroll.scrollLeft + view - 20 || x < scroll.scrollLeft) scroll.scrollLeft = x - view * 0.1;
}

function setZoom(value, around = position()) {
  const at = around * zoom - scroll.scrollLeft;
  zoom = clamp(value, 1, 4000);
  layout();
  scroll.scrollLeft = around * zoom - clamp(at, 0, scroll.clientWidth - HEAD);
  drawAll();
}

function fit() {
  const width = scroll.clientWidth - HEAD - 40;
  if (total() && width > 0) setZoom(width / total(), 0);
}

function drawAll() {
  drawRuler();
  drawClips();
  showHead();
  showRange();
}

/** Places everything without rebuilding it. */
function layout() {
  const length = Math.max(total() + 10, position() + 10);
  $("ed-canvas").style.width = `${HEAD + Math.max(scroll.clientWidth - HEAD, length * zoom)}px`;
  const byId = new Map(clipsOf().map((c) => [c.id, c]));
  for (const box of $("ed-tracks").querySelectorAll(".clip[data-id]")) place(box, byId.get(box.dataset.id));
  const live = $("ed-tracks").querySelector(".clip.live");
  if (live && recording) live.style.left = `${recording.start * zoom}px`;
}

function place(box, c) {
  box.style.left = `${c.start * zoom}px`;
  box.style.width = `${Math.max(2, c.duration * zoom)}px`;
  box.querySelector(".fade.in").style.left = `${c.fadeIn * zoom}px`;
  box.querySelector(".fade.out").style.right = `${c.fadeOut * zoom}px`;
}

function showRange() {
  $("ed-range").hidden = !range;
  if (!range) return;
  $("ed-range").style.left = `${HEAD + range.from * zoom}px`;
  $("ed-range").style.width = `${(range.to - range.from) * zoom}px`;
  if (!playing && !recording) status(`Selected ${fineClock(range.from)} to ${fineClock(range.to)} on ${track ? "one track" : "every track"}`);
}

function clipBox(c) {
  const box = el("div", { className: "clip", tabIndex: 0, title: c.name },
    el("canvas"), el("span", { className: "clip-name", textContent: c.name }),
    el("i", { className: "edge left" }), el("i", { className: "edge right" }),
    el("i", { className: "fade in", title: "Drag to fade in" }), el("i", { className: "fade out", title: "Drag to fade out" }));
  box.dataset.id = c.id;
  box.setAttribute("role", "button");
  box.setAttribute("aria-label", `Clip ${c.name}`);
  return box;
}

function trackRow(t) {
  const change = (key, value) => {
    t[key] = value;
    setStrips();
  };
  const flip = (key, text, title) => {
    const b = el("button", { textContent: text, title, onclick: () => { change(key, !t[key]); commit(); } });
    b.setAttribute("aria-pressed", String(t[key]));
    return b;
  };
  const slider = (key, label, min, max, scale, reset) => el("input", {
    type: "range", min, max, value: t[key] * scale, title: `${label}. Double-click to reset.`, ariaLabel: `${label} of ${t.name}`,
    oninput: (e) => change(key, e.target.value / scale),
    onchange: () => commit(),
    ondblclick: () => { change(key, reset); commit(); },
  });
  const name = el("input", { type: "text", value: t.name, maxLength: 60, ariaLabel: "Track name" });
  name.onchange = () => {
    t.name = name.value.trim() || t.name;
    commit();
  };
  const more = el("button", { className: "quiet", textContent: "⋯", ariaLabel: `More for ${t.name}` });
  const shift = (way) => () => {
    const i = doc.tracks.indexOf(t);
    if (!doc.tracks[i + way]) return;
    doc.tracks.splice(i, 1);
    doc.tracks.splice(i + way, 0, t);
    commit();
  };
  more.onclick = () => openMenu(more, [["Move up", shift(-1)], ["Move down", shift(1)], ["Delete track", () => {
    doc.tracks = doc.tracks.filter((other) => other !== t);
    if (track === t.id) track = doc.tracks[0]?.id ?? null;
    commit();
  }]]);
  const row = el("div", { className: "track" },
    el("div", { className: "track-head" },
      el("div", { className: "track-top" }, name, flip("mute", "M", "Mute"), flip("solo", "S", "Solo: only play this one"), more),
      el("label", {}, "Vol", slider("gain", "Volume", 0, 200, 100, 1)),
      el("label", {}, "Pan", slider("pan", "Left to right", -100, 100, 100, 0))),
    el("div", { className: "lane" }, ...t.clips.map(clipBox)));
  row.dataset.id = t.id;
  if (recording?.track === t.id) row.lastElementChild.append(el("div", { className: "clip live" }, el("canvas")));
  return row;
}

function render() {
  const focused = document.activeElement?.closest(".clip")?.dataset.id;
  if (!doc.tracks.some((t) => t.id === track)) track = doc.tracks[0]?.id ?? null;
  const ids = new Set(clipsOf().map((c) => c.id));
  for (const id of chosen) if (!ids.has(id)) chosen.delete(id);
  $("ed-tracks").replaceChildren(...doc.tracks.map(trackRow));
  $("ed-empty").hidden = doc.tracks.length > 0;
  $("ed-export").disabled = !ids.size;
  $("ed-edit").querySelector("[data-do=undo]").disabled = !past.length;
  $("ed-edit").querySelector("[data-do=redo]").disabled = !future.length;
  layout();
  drawAll();
  showChoice();
  if (focused) $("ed-tracks").querySelector(`[data-id="${focused}"].clip`)?.focus({ preventScroll: true });
}

/** Marks what's chosen and fills in the panel beside the tracks. */
function showChoice() {
  for (const row of $("ed-tracks").children) row.classList.toggle("current", row.dataset.id === track);
  for (const box of $("ed-tracks").querySelectorAll(".clip[data-id]")) box.classList.toggle("chosen", chosen.has(box.dataset.id));
  showRange();
  const list = chosenClips();
  const one = list.length === 1 ? list[0] : null;
  $("ed-side-title").textContent = list.length > 1 ? `${list.length} clips` : "Clip";
  $("ed-side-empty").hidden = list.length > 0;
  $("ed-clip").hidden = !one;
  if (!one) return;
  $("clip-name").value = one.name;
  $("clip-gain").max = Math.max(300, Math.ceil(one.gain * 100));
  $("clip-gain").value = one.gain * 100;
  $("clip-gain").previousElementSibling.textContent = `${Math.round(one.gain * 100)}%`;
  $("clip-start").value = one.start.toFixed(2);
  $("clip-in").value = Number(one.fadeIn.toFixed(2));
  $("clip-out").value = Number(one.fadeOut.toFixed(2));
}

// ---- Mouse ----

const timeAt = (e) => Math.max(0, (e.clientX - scroll.getBoundingClientRect().left + scroll.scrollLeft - HEAD) / zoom);

/** Pulls a time to the nearest clip edge or the playhead, if it's close. */
function snap(time, ignore) {
  const points = [0, head, ...clipsOf().filter((c) => !ignore.has(c.id)).flatMap((c) => [c.start, endOf(c)])];
  const near = points.reduce((best, p) => (Math.abs(p - time) < Math.abs(best - time) ? p : best), Infinity);
  return Math.abs(near - time) * zoom < 8 ? near : time;
}

/** Selects a stretch of time, or just moves the playhead if nothing is dragged over. */
function dragRange(e, on) {
  const from = timeAt(e);
  track = on ?? track;
  const everyTrack = on === null;
  if (everyTrack) track = null;
  chosen.clear();
  range = null;
  drag(e, (event) => {
    const to = timeAt(event);
    range = Math.abs(to - from) * zoom > 4 ? { from: Math.min(from, to), to: Math.max(from, to) } : null;
    showRange();
  }, () => {
    if (!range) status("");
    setHead(range ? range.from : from);
    showChoice();
  });
  showChoice();
}

function dragClips(e, clip) {
  const origin = timeAt(e);
  const moved = chosenClips().map((c) => ({ c, start: c.start }));
  const ids = new Set(moved.map((m) => m.c.id));
  const first = Math.min(...moved.map((m) => m.start));
  const own = moved.find((m) => m.c === clip);
  drag(e, (event) => {
    let shift = timeAt(event) - origin;
    const start = snap(own.start + shift, ids);
    const end = snap(own.start + clip.duration + shift, ids) - clip.duration;
    shift = Math.max(-first, (start !== own.start + shift ? start : end) - own.start);
    for (const { c, start } of moved) c.start = start + shift;
    // One clip can also go to another track.
    const over = document.elementsFromPoint(event.clientX, event.clientY).find((n) => n.matches?.(".track"));
    const to = doc.tracks.find((t) => t.id === over?.dataset.id);
    if (moved.length === 1 && to && !to.clips.includes(clip)) {
      for (const t of doc.tracks) t.clips = t.clips.filter((c) => c !== clip);
      to.clips.push(clip);
      track = to.id;
      render();
    } else layout();
    $("clip-start").value = clip.start.toFixed(2);
  }, commit);
}

function dragEdge(e, clip, left) {
  const was = { ...clip };
  const longest = clip.offset + clip.duration; // up to here on the left edge
  const sound = ready.get(clip.sound);
  const ids = new Set([clip.id]);
  drag(e, (event) => {
    const at = snap(timeAt(event), ids);
    if (left) {
      const start = clamp(at, Math.max(0, was.start - was.offset), endOf(was) - 0.02);
      clip.start = start;
      clip.offset = was.offset + start - was.start;
      clip.duration = endOf(was) - start;
    } else {
      const most = (sound?.buffer.duration ?? longest) - clip.offset;
      clip.duration = clamp(at - clip.start, 0.02, most);
    }
    clip.fadeIn = Math.min(was.fadeIn, clip.duration);
    clip.fadeOut = Math.min(was.fadeOut, clip.duration - clip.fadeIn);
    layout();
    drawClips();
  }, commit);
}

function dragFade(e, clip, fadeIn) {
  drag(e, (event) => {
    const at = timeAt(event);
    if (fadeIn) clip.fadeIn = clamp(at - clip.start, 0, clip.duration - clip.fadeOut);
    else clip.fadeOut = clamp(endOf(clip) - at, 0, clip.duration - clip.fadeIn);
    layout();
    drawClips();
    showChoice();
  }, commit);
}

function choose(clip, more) {
  if (more) chosen.has(clip.id) ? chosen.delete(clip.id) : chosen.add(clip.id);
  else if (!chosen.has(clip.id)) {
    chosen.clear();
    chosen.add(clip.id);
  }
  if (range) status("");
  range = null;
  track = doc.tracks.find((t) => t.clips.includes(clip)).id;
  showChoice();
}

function setUpMouse() {
  $("ed-ruler").querySelector(".lane").onpointerdown = (e) => e.button === 0 && !recording && dragRange(e, null);
  $("ed-tracks").onpointerdown = (e) => {
    if (e.button !== 0 || recording) return;
    const row = e.target.closest(".track");
    if (!e.target.closest(".lane")) {
      if (row && !e.target.closest("button, input") && track !== row.dataset.id) {
        track = row.dataset.id;
        showChoice();
      }
      return;
    }
    document.activeElement?.blur();
    const box = e.target.closest(".clip[data-id]");
    if (!box) return dragRange(e, row.dataset.id);
    const clip = clipsOf().find((c) => c.id === box.dataset.id);
    box.focus({ preventScroll: true });
    choose(clip, e.shiftKey || e.ctrlKey);
    if (!chosen.has(clip.id)) return;
    const kind = e.target.classList;
    if (kind.contains("edge")) dragEdge(e, clip, kind.contains("left"));
    else if (kind.contains("fade")) dragFade(e, clip, kind.contains("in"));
    else dragClips(e, clip);
  };
  scroll.addEventListener("scroll", () => {
    drawRuler();
    drawClips();
  });
  scroll.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    setZoom(zoom * (e.deltaY < 0 ? 1.25 : 0.8), timeAt(e));
  }, { passive: false });
}

function onKey(e) {
  if (page() !== "editor" || document.querySelector("dialog[open], .menu")) return;
  if (e.target.matches("input:not([type=range], [type=checkbox]), select")) return;
  const box = e.target.closest(".clip[data-id]");
  // Buttons and sliders keep the keys they use themselves.
  const control = e.target.matches("button, input, [role=tab]");
  const key = e.ctrlKey ? `Ctrl+${e.key.toLowerCase()}` : e.key;
  const far = e.shiftKey ? 5 : 1;
  const keys = {
    "Ctrl+z": e.shiftKey ? ACTIONS.redo : ACTIONS.undo,
    "Ctrl+y": ACTIONS.redo,
    "Ctrl+c": ACTIONS.copy,
    "Ctrl+x": ACTIONS.cut,
    "Ctrl+v": ACTIONS.paste,
    "Ctrl+d": ACTIONS.duplicate,
    "Ctrl+s": () => saveProject(false),
    Delete: e.shiftKey ? ACTIONS.ripple : ACTIONS.remove,
    s: ACTIONS.split,
    r: record,
    "+": ACTIONS.zoomIn,
    "=": ACTIONS.zoomIn,
    "-": ACTIONS.zoomOut,
    ...(control ? {} : {
      " ": toggle,
      Home: () => setHead(0),
      End: () => setHead(total()),
      ArrowLeft: () => setHead(position() - far),
      ArrowRight: () => setHead(position() + far),
      Enter: () => box && choose(clipsOf().find((c) => c.id === box.dataset.id), e.shiftKey),
    }),
  };
  if (recording && !["r", " "].includes(key)) return;
  if (!keys[key]) return;
  e.preventDefault();
  keys[key]();
}

// ---- Projects and exporting ----

async function saveProject(elsewhere) {
  const path = (!elsewhere && file) || (await invoke("pick_save", { folder: settings.audioFolder, name: doc.name, ext: "clipsox" }));
  if (!path) return;
  doc.name = stem(path);
  before = JSON.stringify(doc);
  const used = [...new Set(clipsOf().map((c) => c.sound))].map((id) => ({ id }));
  try {
    await invoke("studio_save", { path, project: { app: "clipsox", version: 1, doc, sounds: used } });
    file = path;
    save("studio", { doc, file });
    toast(`Saved ${path}. Its sounds are in the folder beside it.`);
  } catch (err) {
    toast(String(err));
  }
}

async function openProject() {
  const [path] = await invoke("pick_files", { kind: "project" });
  if (path) await openProjectFile(path);
}

async function openProjectFile(path) {
  try {
    const project = await invoke("studio_open", { path });
    if (!Array.isArray(project.doc?.tracks)) throw "That isn't a Clipsox project.";
    replaceProject(project.doc, path);
  } catch (err) {
    toast(String(err));
  }
}

function newProject() {
  if (doc.tracks.length) toast("Started a new project. Save the old one first next time if you want to keep it.");
  replaceProject(blank(), null);
}

/** What the backend needs to make the same mix you hear. */
const mixTracks = () =>
  doc.tracks.filter((t) => isHeard(t) && t.clips.length).map(({ gain, pan, clips }) => ({
    gain, pan,
    clips: clips.map(({ sound, start, offset, duration, gain, fadeIn, fadeOut }) => ({ sound, start, offset, duration, gain, fadeIn, fadeOut })),
  }));

async function exportTo(path, format, quality) {
  const task = startTask("studio_mix", { tracks: mixTracks(), format, quality, path }, (p) => status(`Exporting ${Math.floor(p)}%`));
  status("Exporting…");
  $("ed-export").disabled = true;
  try {
    toast(`Saved ${await task.result}`);
  } catch (err) {
    toast(String(err));
  }
  $("ed-export").disabled = false;
  status("");
}

function setUpExport() {
  const showQuality = () => ($("export-quality").hidden = $("export-format").value !== "mp3");
  $("ed-export").onclick = () => {
    if (!mixTracks().length) return toast("Every track is muted, so there's nothing to export.");
    pause();
    fillSelect($("export-format"), AUDIO_FORMATS, settings.audioFormat);
    fillSelect($("export-quality"), BITRATES, settings.bitrate);
    $("export-name").value = doc.name;
    showQuality();
    $("export-dialog").returnValue = "";
    $("export-dialog").showModal();
  };
  $("export-format").onchange = showQuality;
  $("export-cancel").onclick = () => $("export-dialog").close();
  $("export-dialog").onclose = async () => {
    if ($("export-dialog").returnValue !== "ok") return;
    const format = $("export-format").value;
    const path = await invoke("pick_save", { folder: settings.audioFolder, name: $("export-name").value || "Mix", ext: format });
    if (path) exportTo(path, format, Number($("export-quality").value));
  };
}

// ---- Startup ----

function setUpPanel() {
  const edit = (id, event, change) => {
    $(id).addEventListener(event, () => {
      const [clip] = chosenClips();
      if (clip) change(clip, $(id).value);
    });
  };
  edit("clip-name", "change", (c, v) => { c.name = v.trim() || c.name; commit(); });
  edit("clip-gain", "input", (c, v) => {
    c.gain = v / 100;
    $("clip-gain").previousElementSibling.textContent = `${v}%`;
    drawClips();
  });
  edit("clip-gain", "change", () => commit());
  edit("clip-start", "change", (c, v) => { c.start = Math.max(0, Number(v) || 0); commit(); });
  edit("clip-in", "change", (c, v) => { c.fadeIn = clamp(Number(v) || 0, 0, c.duration - c.fadeOut); commit(); });
  edit("clip-out", "change", (c, v) => { c.fadeOut = clamp(Number(v) || 0, 0, c.duration - c.fadeIn); commit(); });
}

export function setUpEditor() {
  const saved = load("studio", null);
  if (Array.isArray(saved?.doc?.tracks)) {
    doc = saved.doc;
    file = saved.file;
    before = JSON.stringify(doc);
  }
  invoke("studio_clean", { keep: [...new Set(clipsOf().map((c) => c.sound))] });

  for (const button of $("ed-edit").querySelectorAll("[data-do]")) button.onclick = () => !recording && ACTIONS[button.dataset.do]();
  $("ed-start").onclick = () => !recording && setHead(0);
  $("ed-play").onclick = toggle;
  $("ed-rec").onclick = record;
  showSources([]);
  $("ed-source").onchange = () => save("recordFrom", $("ed-source").value);
  $("ed-track").onclick = () => {
    addTrack();
    commit();
  };
  $("ed-add").onclick = async () => {
    const paths = await invoke("pick_files", { kind: "audio" });
    if (paths.length) addToEditor(paths);
  };
  $("ed-effects").setAttribute("aria-haspopup", "menu");
  $("ed-effects").onclick = () => openMenu($("ed-effects"), Object.entries(EFFECTS).map(([name, [title]]) => [title, () => applyEffect(name)]));
  $("effect-cancel").onclick = () => $("effect-dialog").close();
  $("ed-project").setAttribute("aria-haspopup", "menu");
  $("ed-project").onclick = () => openMenu($("ed-project"), [
    ["New", newProject],
    ["Open…", openProject],
    ["Save", () => saveProject(false)],
    ["Save as…", () => saveProject(true)],
  ]);
  setUpMouse();
  setUpPanel();
  setUpExport();
  document.addEventListener("keydown", onKey);
  new ResizeObserver(() => {
    layout();
    drawAll();
  }).observe(scroll);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", drawAll);
  let opened = false;
  onPage("editor", async () => {
    if (!opened) {
      opened = true;
      listSources();
      render();
      await loadAll().catch((err) => toast(String(err)));
      fit();
    }
    render();
  });
  requestAnimationFrame(frame);
}
