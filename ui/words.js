// Lyrics and subtitles that follow along with what's playing.

import { $, el, invoke, load, save, isVideoFile } from "./util.js";
import { openLyrics } from "./lyrics.js";

const media = $("media");
let lines = []; // timed lyrics: { at, node }
let tracks = []; // subtitles: [language, cues]
let cues = [];
let current = null;

/** "[01:02.50]Words" lines -> [{ at, text }], in order. */
export function parseLyrics(text) {
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const words = line.replace(/\[[^\]]*\]/g, "").trim();
    for (const [, m, s] of line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)) found.push({ at: m * 60 + Number(s), text: words });
  }
  return found.sort((a, b) => a.at - b.at);
}

/** An .srt or .vtt file -> [{ from, to, text }]. */
export function parseSubtitles(text) {
  const time = "(?:(\\d+):)?(\\d+):(\\d+)[.,](\\d+)";
  const span = new RegExp(`${time}\\s*-->\\s*${time}`);
  const seconds = (h, m, s, ms) => (h ?? 0) * 3600 + m * 60 + Number(s) + Number(`0.${ms}`);
  return text.replace(/\r/g, "").split(/\n{2,}/).flatMap((block) => {
    const rows = block.split("\n");
    const i = rows.findIndex((row) => span.test(row));
    if (i < 0) return [];
    const t = rows[i].match(span).slice(1);
    const words = rows.slice(i + 1).join("\n").replace(/<[^>]*>|\{\\[^}]*\}/g, "").trim();
    return words ? [{ from: seconds(...t.slice(0, 4)), to: seconds(...t.slice(4)), text: words }] : [];
  });
}

function chooseSubtitles(language) {
  cues = tracks.find(([name]) => name === language)?.[1] ?? [];
  follow();
}

/** Switches subtitles on or off. False if the file has none. */
export function toggleSubtitles() {
  if (!tracks.length) return false;
  $("captions").value = $("captions").value ? "" : tracks[0][0];
  $("captions").onchange();
  return true;
}

/** Shows the line being sung and the subtitle being spoken. */
export function follow() {
  const now = media.currentTime;
  const cue = cues.find((c) => now >= c.from && now < c.to);
  $("caption").textContent = cue?.text ?? "";
  $("caption").hidden = !cue;
  const line = lines.findLast((l) => l.at <= now + 0.15)?.node ?? null;
  if (line === current) return;
  current?.classList.remove("now-line");
  current = line;
  if (!line) return;
  line.classList.add("now-line");
  const box = $("side-lyrics");
  if (!box.hidden && !box.matches(":hover")) box.scrollTo({ top: line.offsetTop - box.clientHeight / 2, behavior: "smooth" });
}

let latest = 0;
export async function showWords(path) {
  const mine = ++latest;
  lines = [];
  tracks = [];
  cues = [];
  current = null;
  const box = $("side-lyrics");
  box.replaceChildren();
  $("captions").hidden = true;
  const words = await invoke("media_words", { path }).catch(() => ({ timed: "", plain: "", subtitles: [] }));
  if (mine !== latest) return;

  const timed = parseLyrics(words.timed);
  if (timed.length) {
    lines = timed.map(({ at, text }) => ({ at, node: el("button", { className: "line", textContent: text || "♪", onclick: () => (media.currentTime = at) }) }));
    box.append(...lines.map((l) => l.node));
  } else if (words.plain) {
    box.append(el("p", { className: "plain-lyrics", textContent: words.plain }));
  } else {
    box.append(el("p", { className: "muted", textContent: "No lyrics saved with this file." }));
    if (!isVideoFile(path)) box.append(el("button", { textContent: "Find lyrics", onclick: () => openLyrics(path) }));
  }

  tracks = words.subtitles.map(([name, text]) => [name || "on", parseSubtitles(text)]).filter(([, list]) => list.length);
  $("captions").hidden = !tracks.length;
  $("captions").replaceChildren(new Option("No subtitles", ""), ...tracks.map(([name]) => new Option(name === "on" ? "Subtitles" : `Subtitles: ${name}`, name)));
  $("captions").value = load("captions", false) && tracks.length ? tracks[0][0] : "";
  chooseSubtitles($("captions").value);
}

export function setUpWords() {
  $("captions").onchange = () => {
    save("captions", Boolean($("captions").value));
    chooseSubtitles($("captions").value);
  };
}
