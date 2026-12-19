import { $, el, invoke, load, save, showError, fillSelect, toast } from "./util.js";
import { setUpTabs } from "./nav.js";

export const VIDEO_FORMATS = [["mp4", "MP4"], ["mkv", "MKV"], ["webm", "WebM"]];
export const GIF = ["gif", "GIF"];
export const GIF_WIDTHS = [[800, "800 px wide"], [640, "640 px wide"], [480, "480 px wide"], [320, "320 px wide"]];
export const AUDIO_FORMATS = [["mp3", "MP3"], ["m4a", "M4A"], ["opus", "Opus"], ["flac", "FLAC"], ["wav", "WAV"]];
export const HEIGHTS = [2160, 1440, 1080, 720, 480, 360];
export const BITRATES = [[320, "320 kbps"], [192, "192 kbps"], [128, "128 kbps"]];

const DEFAULTS = {
  theme: "system",
  kind: "video",
  videoFormat: "mp4",
  audioFormat: "mp3",
  height: 1080, // the highest YouTube serves as H.264, which plays everywhere
  bitrate: 320,
  filename: "id",
  limit: 2,
  subLang: "en",
  clipboard: true,
  notify: true,
  videoFolder: "",
  audioFolder: "",
  speedLimit: 0,
  tray: false,
  checkHours: 3,
  notifyNew: true,
  askDelete: true,
  extraFolders: [],
};

export const settings = { ...DEFAULTS, ...load("settings", {}) };
const watchers = [];
/** Calls `f(key)` whenever a setting changes. */
export const onSetting = (f) => watchers.push(f);

export function set(key, value) {
  settings[key] = value;
  save("settings", settings);
  if (key === "theme") applyTheme();
  if (key === "tray") invoke("set_to_tray", { on: value });
  const control = document.querySelector(`[type=checkbox][data-setting=${key}]`);
  if (control) control.checked = value;
  showFolders();
  watchers.forEach((f) => f(key));
}

function applyTheme() {
  const { theme } = settings;
  document.documentElement.style.colorScheme = theme === "system" ? "" : theme;
  invoke("set_theme", { theme });
}

export async function pickFolder(key) {
  const picked = await invoke("pick_folder", { current: settings[key] });
  if (picked) set(key, picked);
}

function showFolders() {
  for (const button of document.querySelectorAll("[data-folder]")) {
    button.textContent = button.title = settings[button.dataset.folder];
  }
  $("extra-folders").replaceChildren(...settings.extraFolders.map((folder) => el("li", {},
    el("p", { className: "item-title", textContent: folder, title: folder }),
    el("button", { textContent: "Remove", ariaLabel: `Remove ${folder}`, onclick: () => set("extraFolders", settings.extraFolders.filter((f) => f !== folder)) }))));
}

export async function checkTools() {
  const tools = await invoke("check_tools");
  $("version").textContent = tools.ytdlp ?? "is missing";
  const missing = [!tools.ytdlp && "yt-dlp", !tools.ffmpeg && "ffmpeg"].filter(Boolean);
  showError($("tools-missing"), missing.length > 0 && `${missing.join(" and ")} can't be found. Reinstall Clipsox to fix this.`);
}

async function setUpAppUpdate() {
  const button = $("app-update");
  const note = $("app-update-note");
  const check = async () => {
    const state = await invoke("check_update");
    $("app-version").textContent = state.version;
    button.hidden = !state.ready;
    button.textContent = state.available ? "Install and restart" : "Check";
    note.textContent = !state.ready
      ? "Automatic updates start once this app has somewhere online to get them from."
      : state.available ? `Version ${state.available} is ready.` : "You have the latest version.";
    return state.available;
  };
  let available = null;
  const run = async (work) => {
    button.disabled = true;
    try {
      available = await work();
    } catch (err) {
      note.textContent = `Couldn't update: ${err}`;
    }
    button.disabled = false;
  };
  button.onclick = () => run(available ? () => invoke("install_update") : check);
  await run(check);
  if (available) toast(`Clipsox ${available} is out. Install it from Settings > Updates.`);
}

export async function setUpSettings() {
  // Versions before settings existed saved only this.
  const folder = localStorage.getItem("folder") ?? (await invoke("default_folder"));
  settings.videoFolder ||= folder;
  settings.audioFolder ||= folder;

  const control = (key) => document.querySelector(`[data-setting=${key}]`);
  fillSelect(control("videoFormat"), VIDEO_FORMATS, settings.videoFormat);
  fillSelect(control("audioFormat"), AUDIO_FORMATS, settings.audioFormat);
  fillSelect(control("height"), HEIGHTS.map((h) => [h, `Up to ${h}p`]), settings.height);
  fillSelect(control("bitrate"), BITRATES, settings.bitrate);

  for (const input of document.querySelectorAll("[data-setting]")) {
    const key = input.dataset.setting;
    const isCheck = input.type === "checkbox";
    if (isCheck) input.checked = settings[key];
    else input.value = settings[key];
    input.addEventListener("change", () => {
      if (isCheck) return set(key, input.checked);
      const text = input.value.trim() || String(DEFAULTS[key]);
      input.value = text;
      set(key, typeof DEFAULTS[key] === "number" ? Number(text) : text);
    });
  }
  for (const button of document.querySelectorAll("[data-folder]")) {
    button.onclick = () => pickFolder(button.dataset.folder);
  }
  $("extra-add").onclick = async () => {
    const folder = await invoke("pick_folder", { current: settings.videoFolder });
    if (folder) set("extraFolders", [...new Set([...settings.extraFolders, folder])]);
  };
  showFolders();
  applyTheme();
  invoke("set_to_tray", { on: settings.tray });
  setUpTabs($("settings-tabs"));
  $("extension-btn").onclick = () => invoke("show_extension").catch((err) => toast(String(err)));
  setUpAppUpdate();
  $("update-btn").onclick = async () => {
    const button = $("update-btn");
    button.disabled = true;
    button.textContent = "Updating…";
    showError($("update-error"));
    try {
      await invoke("update_ytdlp");
      await checkTools();
      $("version").textContent += " (latest)";
    } catch (err) {
      showError($("update-error"), `yt-dlp couldn't update: ${err}`);
    }
    button.disabled = false;
    button.textContent = "Update";
  };
}
