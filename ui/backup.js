// Saving settings and lists to a file, and getting them back.

import { $, invoke, toast } from "./util.js";
import { confirm } from "./dialogs.js";

const KEYS = ["settings", "follows", "uploads", "saved", "later", "recent", "favorites", "playlists", "played", "spots", "presets", "volume"];

/** The saved data in a backup's text. Throws if it isn't one. */
export function readBackup(text) {
  const { app, data } = JSON.parse(text);
  if (app !== "clipsox" || typeof data !== "object") throw new Error();
  const found = KEYS.filter((key) => typeof data[key] === "string").map((key) => [key, data[key]]);
  for (const [, value] of found) JSON.parse(value);
  return found;
}

export function setUpBackup() {
  $("backup-save").onclick = async () => {
    const data = Object.fromEntries(KEYS.map((key) => [key, localStorage.getItem(key)]).filter(([, value]) => value != null));
    try {
      if (await invoke("export_backup", { data: JSON.stringify({ app: "clipsox", saved: new Date().toISOString(), data }, null, 1) })) toast("Backup saved.");
    } catch (err) {
      toast(`The backup couldn't be saved: ${err}`);
    }
  };
  $("backup-load").onclick = async () => {
    let found;
    try {
      const text = await invoke("import_backup");
      if (text === null) return;
      found = readBackup(text);
    } catch {
      return toast("That isn't a Clipsox backup.");
    }
    const { yes } = await confirm({
      title: "Restore this backup?",
      text: "It replaces your current settings, playlists, favorites and followed channels. Your files aren't touched.",
      ok: "Restore",
    });
    if (!yes) return;
    for (const [key, value] of found) localStorage.setItem(key, value);
    location.reload();
  };
}
