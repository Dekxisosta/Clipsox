// Browsing what's been saved.

import { $, el, invoke, convertFileSrc, baseName, fileSize, isGif, isVideoFile, openMenu, stem, toast } from "./util.js";
import { settings, onSetting } from "./settings.js";
import { onPage, page } from "./nav.js";
import { onSaved } from "./downloads.js";
import { playFiles, addToQueue } from "./player.js";
import { ask, confirm } from "./dialogs.js";
import { fileActions, choosePlaylist, deleteFiles, onFileChange } from "./files.js";
import { allPlaylists, addPlaylist, changePlaylist, favoritePaths, isFavorite, onShelf, playedInfo, playlist, removePlaylist, setFavorite } from "./shelf.js";

const PAGE = 60;
const PLACES = [["all", "All files"], ["favorites", "Favorites"], ["recent", "Recently played"], ["most", "Most played"]];
let files = [];
let shown = []; // after the list, search and filters
let count = PAGE;
let place = "all"; // one of PLACES, or a playlist's id
let picked = null; // a Set of paths while selecting

// Thumbnails are made one by one, as they scroll into view.
const pictures = new Map(); // path -> Promise of an address, or null
let line = Promise.resolve();
const watcher = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    watcher.unobserve(target);
    const { path } = target.dataset;
    if (!pictures.has(path)) {
      line = line.then(() => invoke("media_thumb", { path }).then(convertFileSrc, () => null));
      pictures.set(path, line);
    }
    pictures.get(path).then((src) => {
      if (src) target.src = src;
      else target.closest(".thumb").classList.add("plain");
    });
  }
}, { rootMargin: "200px" });

function tile(file, queue, selecting = null) {
  const { path, name } = file;
  const img = el("img", { alt: "" });
  img.dataset.path = path;
  watcher.observe(img);
  const thumb = el("button", { className: "thumb" }, img, el("span", { textContent: selecting ? "Select" : "Play" }));
  const box = el("article", { className: "tile" }, thumb, el("p", { className: "result-title", textContent: stem(name), title: name }));
  const details = [name.split(".").pop().toUpperCase()];
  if (file.size) details.push(fileSize(file.size), new Date(file.modified).toLocaleDateString([], { dateStyle: "medium" }));
  if (isFavorite(path)) details.unshift("★");
  const foot = el("div", { className: "tile-foot" }, el("p", { className: "item-status", textContent: details.join(" · ") }));
  box.append(foot);
  if (selecting) {
    const mark = (on) => {
      box.classList.toggle("picked", on);
      thumb.setAttribute("aria-pressed", String(on));
    };
    mark(selecting.has(path));
    thumb.ariaLabel = `Select ${name}`;
    thumb.onclick = () => {
      const on = !selecting.has(path);
      on ? selecting.add(path) : selecting.delete(path);
      mark(on);
      renderPicked();
    };
    return box;
  }
  thumb.ariaLabel = `Play ${name}`;
  thumb.onclick = () => playFiles(queue.map((f) => f.path), queue.indexOf(file));
  const more = el("button", { className: "quiet", textContent: "More", ariaLabel: `More for ${name}` });
  more.setAttribute("aria-haspopup", "menu");
  more.onclick = () => openMenu(more, [...fileActions(more, path), ...(queue === shown ? playlistActions(path) : [])]);
  foot.append(more);
  return box;
}

function playlistActions(path) {
  const list = playlist(place);
  if (!list) return [];
  const at = list.paths.indexOf(path);
  const move = (to) => () => {
    const paths = list.paths.filter((p) => p !== path);
    paths.splice(to, 0, path);
    changePlaylist(list.id, { paths });
  };
  return [
    ...(at > 0 ? [["Move earlier", move(at - 1)]] : []),
    ...(at < list.paths.length - 1 ? [["Move later", move(at + 1)]] : []),
    ["Remove from playlist", () => changePlaylist(list.id, { paths: list.paths.filter((p) => p !== path) })],
  ];
}

const SORTS = {
  new: (a, b) => b.modified - a.modified,
  old: (a, b) => a.modified - b.modified,
  name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
  size: (a, b) => b.size - a.size,
};

/** The files in the open list, in its own order if it has one. */
function inPlace() {
  const played = (f) => playedInfo(f.path);
  if (place === "recent") return files.filter(played).sort((a, b) => played(b).at - played(a).at);
  if (place === "most") return files.filter(played).sort((a, b) => played(b).times - played(a).times);
  const sort = SORTS[$("lib-sort").value];
  if (place === "all") return [...files].sort(sort);
  // These can hold files from folders the library doesn't look in.
  const known = new Map(files.map((f) => [f.path, f]));
  const listed = (paths) => paths.map((path) => known.get(path) ?? { path, name: baseName(path), size: 0, modified: 0 });
  return place === "favorites" ? listed(favoritePaths()).sort(sort) : listed(playlist(place).paths);
}

const EMPTY = {
  all: "Videos and music in your save folders show up here.",
  favorites: "Use More on a file to add it to your favorites.",
  recent: "Files you play show up here.",
  most: "Files you play show up here.",
};

function render() {
  if (!PLACES.some(([id]) => id === place) && !playlist(place)) place = "all";
  const words = $("lib-search").value.toLowerCase().split(/\s+/).filter(Boolean);
  const kind = $("lib-kind").value;
  const all = inPlace();
  shown = all
    .filter((f) => words.every((w) => f.name.toLowerCase().includes(w)))
    .filter((f) => !kind || kind === (isGif(f.name) ? "gif" : isVideoFile(f.name) ? "video" : "audio"));
  $("lib-title").textContent = playlist(place)?.name ?? PLACES.find(([id]) => id === place)[1];
  $("lib-sort").hidden = !["all", "favorites"].includes(place);
  $("lib-list-more").hidden = !playlist(place);
  $("lib-play").disabled = $("lib-shuffle").disabled = $("lib-select").disabled = !shown.length;
  $("lib-grid").replaceChildren(...shown.slice(0, count).map((f) => tile(f, shown, picked)));
  $("lib-more").hidden = shown.length <= count;
  const size = shown.reduce((sum, f) => sum + f.size, 0);
  $("lib-note").textContent = shown.length
    ? `${shown.length} ${shown.length === 1 ? "file" : "files"}, ${fileSize(size)}`
    : all.length ? "Nothing matches." : EMPTY[place] ?? "Use More on a file to add it to this playlist.";
  renderLists();
  renderPicked();
}

function renderLists() {
  const button = (id, name) => {
    const b = el("button", { title: name, onclick: () => open(id) }, el("span", { className: "item-title", textContent: name }));
    if (id === place) b.setAttribute("aria-current", "true");
    return b;
  };
  $("lib-places").replaceChildren(...PLACES.map(([id, name]) => button(id, name)));
  $("lib-playlists").replaceChildren(...allPlaylists().map((p) => button(p.id, p.name)));
}

function open(id) {
  place = id;
  count = PAGE;
  picked = null;
  render();
  $("lib-grid").closest(".content").scrollTop = 0;
}

function renderPicked() {
  $("lib-select").textContent = picked ? "Done" : "Select";
  $("lib-select").setAttribute("aria-pressed", String(Boolean(picked)));
  $("lib-picked").hidden = !picked;
  if (!picked) return;
  const there = new Set(shown.map((f) => f.path));
  for (const path of picked) if (!there.has(path)) picked.delete(path);
  $("lib-picked-note").textContent = picked.size ? `${picked.size} selected` : "Click files to select them";
  $("picked-all").textContent = picked.size === shown.length ? "Select none" : "Select all";
  for (const b of $("lib-picked").querySelectorAll("[data-picked]")) b.disabled = !picked.size;
}

function setUpPicking() {
  $("lib-select").onclick = () => {
    picked = picked ? null : new Set();
    render();
  };
  $("picked-all").onclick = () => {
    picked = new Set(picked.size === shown.length ? [] : shown.map((f) => f.path));
    render();
  };
  const run = {
    play: (paths) => playFiles(paths),
    queue: (paths) => addToQueue(paths),
    favorite: (paths) => setFavorite(paths, !paths.every(isFavorite)),
    playlist: (paths, button) => choosePlaylist(button, paths),
    delete: (paths) => deleteFiles(paths),
  };
  for (const b of $("lib-picked").querySelectorAll("[data-picked]")) {
    b.onclick = () => run[b.dataset.picked](shown.map((f) => f.path).filter((p) => picked.has(p)), b);
  }
}

function playlistMenu() {
  const list = playlist(place);
  openMenu($("lib-list-more"), [
    ["Rename…", async () => {
      const answer = await ask("Rename playlist", { name: ["Name", list.name] });
      if (answer?.name) changePlaylist(list.id, { name: answer.name });
    }],
    ["Delete playlist", async () => {
      const { yes } = await confirm({ title: `Delete “${list.name}”?`, text: "Only the list goes. The files in it stay where they are.", ok: "Delete" });
      if (yes) removePlaylist(list.id);
    }],
  ]);
}

function renderRecent() {
  const recent = files.slice(0, 8);
  $("start-saved").hidden = !recent.length;
  $("start-saved").querySelector(".grid").replaceChildren(...recent.map((f) => tile(f, recent)));
}

function show() {
  if (page() === "library") render();
  if (page() === "home") renderRecent();
}

async function refresh() {
  const folders = [...new Set([settings.videoFolder, settings.audioFolder, ...settings.extraFolders])];
  files = (await invoke("scan_media", { folders })).sort(SORTS.new);
  show();
}

export function setUpLibrary() {
  onPage("library", refresh);
  onPage("home", refresh);
  onSaved(refresh);
  onShelf(show);
  let soon;
  onFileChange((from) => {
    pictures.delete(from);
    files = files.filter((f) => f.path !== from);
    clearTimeout(soon);
    soon = setTimeout(refresh, 50); // once, after deleting many
  });
  onSetting((key) => /Folders?$/.test(key) && refresh());
  $("lib-refresh").onclick = refresh;
  for (const id of ["lib-search", "lib-kind", "lib-sort"]) {
    $(id).oninput = () => {
      count = PAGE;
      render();
    };
  }
  $("lib-more").onclick = () => {
    count += PAGE;
    render();
  };
  $("lib-play").onclick = () => playFiles(shown.map((f) => f.path));
  $("lib-shuffle").onclick = () => playFiles(shown.map((f) => f.path), 0, true);
  $("lib-list-more").onclick = playlistMenu;
  $("lib-new").onclick = async () => {
    const answer = await ask("New playlist", { name: ["Name", ""] }, "Create");
    if (answer) open(addPlaylist(answer.name || "Playlist").id);
  };
  setUpPicking();
}
