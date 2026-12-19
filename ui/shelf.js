// What you've done with saved files: favorites, playlists, what was played, and where you stopped.

import { load, save } from "./util.js";

const MAX_PLAYED = 1000;
let favorites = new Set(load("favorites", []));
let playlists = load("playlists", []); // { id, name, paths }
let played = load("played", {}); // path -> { at, times }
let spots = load("spots", {}); // path -> seconds
const watchers = [];
/** Calls `f` after favorites or playlists change. */
export const onShelf = (f) => watchers.push(f);

function keep(key, value) {
  save(key, value);
  if (key === "favorites" || key === "playlists") watchers.forEach((f) => f());
}

export const isFavorite = (path) => favorites.has(path);
export const favoritePaths = () => [...favorites];
export function setFavorite(paths, on) {
  for (const path of paths) on ? favorites.add(path) : favorites.delete(path);
  keep("favorites", [...favorites]);
}

export const allPlaylists = () => playlists;
export const playlist = (id) => playlists.find((p) => p.id === id);
export function addPlaylist(name) {
  const made = { id: Math.max(Date.now(), ...playlists.map((p) => p.id + 1)), name, paths: [] };
  playlists.push(made);
  keep("playlists", playlists);
  return made;
}
export function changePlaylist(id, change) {
  Object.assign(playlist(id), change);
  keep("playlists", playlists);
}
export function addToPlaylist(id, paths) {
  changePlaylist(id, { paths: [...new Set([...playlist(id).paths, ...paths])] });
}
export function removePlaylist(id) {
  playlists = playlists.filter((p) => p.id !== id);
  keep("playlists", playlists);
}

export const playedInfo = (path) => played[path];
export function notePlayed(path) {
  played[path] = { at: Date.now(), times: (played[path]?.times ?? 0) + 1 };
  const all = Object.entries(played);
  if (all.length > MAX_PLAYED) {
    played = Object.fromEntries(all.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_PLAYED));
  }
  keep("played", played);
}

export const spot = (path) => spots[path] ?? 0;
/** Remembers where a file was stopped. 0 forgets it. */
export function setSpot(path, seconds) {
  if (!seconds && !(path in spots)) return;
  if (seconds) spots[path] = Math.floor(seconds);
  else delete spots[path];
  keep("spots", spots);
}

/** Follows a file to its new name, or forgets it when `to` is null. */
export function moveOnShelf(from, to) {
  const swap = (paths) => paths.flatMap((p) => (p !== from ? [p] : to ? [to] : []));
  if (favorites.has(from)) favorites = new Set(swap([...favorites]));
  for (const list of playlists) list.paths = swap(list.paths);
  for (const map of [played, spots]) {
    if (!(from in map)) continue;
    const value = map[from];
    delete map[from];
    if (to) map[to] = value;
  }
  save("played", played);
  save("spots", spots);
  save("favorites", [...favorites]);
  keep("playlists", playlists);
}
