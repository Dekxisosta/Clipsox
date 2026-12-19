// Finding song words on lrclib.net and adding them to files.

import { $, invoke, showError, stem, toast } from "./util.js";

/** Drops the extras people put in video titles, which no lyrics site knows. */
export const cleanTitle = (title) =>
  title
    .replace(/[([【][^)\]】]*(official|video|audio|lyric|visuali[sz]er|remaster|hd|4k|mv|m\/v|kbps)[^)\]】]*[)\]】]/gi, " ")
    .replace(/\[[\w-]{11}\]/g, " ") // a video ID from our own file names
    .replace(/\b\d+\s?(kbps|p)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
const cleanArtist = (artist) => (artist ?? "").replace(/\s*-\s*topic$/i, "").replace(/vevo$/i, "").trim();

async function search(query) {
  const answer = await fetch(`https://lrclib.net/api/search?${new URLSearchParams({ q: query })}`);
  if (!answer.ok) throw new Error("lrclib.net isn't answering right now.");
  const songs = await answer.json();
  return songs
    .filter((s) => s.plainLyrics)
    .map((s) => ({ title: s.trackName, artist: s.artistName, duration: s.duration, plain: s.plainLyrics, timed: s.syncedLyrics ?? "" }));
}

/** The words for a song, or null. Only a match of about the same length counts. */
export async function lyricsFor(title, artist, duration) {
  const name = cleanTitle(title);
  const by = cleanArtist(artist);
  const tries = name.toLowerCase().includes(by.toLowerCase()) ? [name] : [`${name} ${by}`, name];
  for (const query of tries) {
    const close = (await search(query)).filter((s) => !duration || Math.abs(s.duration - duration) <= 12);
    close.sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration));
    if (close.length) return close[0];
  }
  return null;
}

let path = null;
let matches = [];

function showMatch() {
  const match = matches[$("lyrics-matches").selectedIndex];
  $("lyrics-text").textContent = match?.plain ?? "";
  $("lyrics-add").disabled = !match;
}

async function find() {
  showError($("lyrics-error"));
  matches = [];
  $("lyrics-matches").hidden = true;
  showMatch();
  const mine = path;
  try {
    const found = await search($("lyrics-query").value.trim());
    if (mine !== path) return;
    matches = found;
    if (!found.length) return showError($("lyrics-error"), "No lyrics found. Try just the song's name and artist.");
    $("lyrics-matches").replaceChildren(...found.map((m) => new Option(`${m.title} · ${m.artist}${m.timed ? " · timed" : ""}`)));
    $("lyrics-matches").hidden = false;
    showMatch();
  } catch (err) {
    showError($("lyrics-error"), err.message);
  }
}

/** Opens the lyrics window for a saved song. */
export function openLyrics(file) {
  path = file;
  $("lyrics-query").value = cleanTitle(stem(file));
  $("lyrics-dialog").showModal();
  find();
}

export function setUpLyrics() {
  $("lyrics-form").onsubmit = (e) => {
    e.preventDefault();
    find();
  };
  $("lyrics-matches").onchange = showMatch;
  $("lyrics-close").onclick = () => $("lyrics-dialog").close();
  $("lyrics-add").onclick = async () => {
    const { plain, timed } = matches[$("lyrics-matches").selectedIndex];
    try {
      await invoke("add_lyrics", { path, plain, timed });
      $("lyrics-dialog").close();
      document.dispatchEvent(new CustomEvent("lyrics-added", { detail: path }));
      toast("Lyrics added to the song.");
    } catch (err) {
      showError($("lyrics-error"), `They couldn't be added: ${err}`);
    }
  };
}
