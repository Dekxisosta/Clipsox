// Things you can do to a saved file, wherever it's shown.

import { invoke, isVideoFile, isGif, openMenu, stem, toast } from "./util.js";
import { settings, set } from "./settings.js";
import { confirm, ask } from "./dialogs.js";
import { go } from "./nav.js";
import { allPlaylists, addPlaylist, addToPlaylist, isFavorite, setFavorite, moveOnShelf } from "./shelf.js";
import { openLyrics } from "./lyrics.js";
import { addToJoiner } from "./joiner.js";
import { addToEditor } from "./editor.js";
import { addToTools } from "./tools.js";
import { addToQueue } from "./player.js";

const watchers = [];
/** Calls `f(from, to)` when a file is renamed or edited, or with `to` null when it's deleted. */
export const onFileChange = (f) => watchers.push(f);
function changed(from, to) {
  if (from !== to) moveOnShelf(from, to);
  watchers.forEach((f) => f(from, to));
}

/** Moves files to the Recycle Bin, after asking. True if they're gone. */
export async function deleteFiles(paths) {
  if (!paths.length) return false;
  const what = paths.length === 1 ? `“${stem(paths[0])}”` : `${paths.length} files`;
  if (settings.askDelete) {
    const { yes, never } = await confirm({
      title: "Are you sure?",
      text: `${what} will be moved to the Recycle Bin.`,
      ok: "Delete",
      remind: true,
    });
    if (!yes) return false;
    if (never) set("askDelete", false);
  }
  const { gone, error } = await invoke("delete_media", { paths });
  for (const path of gone) changed(path, null);
  toast(error ?? `Moved ${what} to the Recycle Bin.`);
  return !error;
}

async function renameFile(path) {
  const answer = await ask("Rename", { name: ["New name", stem(path)] }, "Rename");
  if (!answer) return;
  try {
    changed(path, await invoke("rename_media", { path, name: answer.name }));
  } catch (err) {
    toast(String(err));
  }
}

async function editDetails(path) {
  try {
    const now = await invoke("read_tags", { path });
    const tags = await ask("Song details", { title: ["Title", now.title], artist: ["Artist", now.artist], album: ["Album", now.album] });
    if (!tags) return;
    await invoke("write_tags", { path, tags });
    changed(path, path);
    toast("Song details saved.");
  } catch (err) {
    toast(String(err));
  }
}

/** A menu of playlists to put files in. */
export function choosePlaylist(button, paths) {
  const add = (list) => {
    addToPlaylist(list.id, paths);
    toast(`Added to ${list.name}.`);
  };
  openMenu(button, [
    ...allPlaylists().map((list) => [list.name, () => add(list)]),
    ["New playlist…", async () => {
      const answer = await ask("New playlist", { name: ["Name", ""] }, "Create");
      if (answer) add(addPlaylist(answer.name || "Playlist"));
    }],
  ]);
}

const send = (page, add, path, tab) => () => (go(page), add([path], tab));

/** The entries for a file's More menu. `queue` adds the ones about the queue. */
export function fileActions(button, path, queue = true) {
  const video = isVideoFile(path);
  return [
    ...(queue ? [["Play next", () => addToQueue([path], true)], ["Add to queue", () => addToQueue([path])]] : []),
    [isFavorite(path) ? "Remove from favorites" : "Add to favorites", () => setFavorite([path], !isFavorite(path))],
    ["Add to playlist…", () => choosePlaylist(button, [path])],
    ["Edit or convert…", () => openMenu(button, [
      ["Cut", send("tools", addToTools, path, "tool-cut")],
      ["Convert", send("tools", addToTools, path, "tool-convert")],
      ["Compress", send("tools", addToTools, path, "tool-compress")],
      ...(video ? [[isGif(path) ? "Trim or resize the GIF" : "Make a GIF", send("tools", addToTools, path, "tool-gif")]] : []),
      ...(isGif(path) ? [] : [["Add to joiner", send("joiner", addToJoiner, path)], ["Add to editor", send("editor", addToEditor, path)]]),
    ])],
    ...(video ? [] : [["Song details…", () => editDetails(path)], ["Find lyrics", () => openLyrics(path)]]),
    ["Rename…", () => renameFile(path)],
    ["Show in folder", () => invoke("reveal", { path }).catch((err) => toast(String(err)))],
    ["Delete", () => deleteFiles([path])],
  ];
}
