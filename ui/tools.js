// Converting, cutting, compressing and making GIFs from files on this PC.

import { $, el, invoke, baseName, clock, fileSize, fileUrl, fillSelect, fineClock, folderOf, parseClock, showError, startTask } from "./util.js";
import { VIDEO_FORMATS, AUDIO_FORMATS, GIF, settings } from "./settings.js";
import { setUpTabs } from "./nav.js";
import { getWave, trimmer } from "./wave.js";
import { playFiles } from "./player.js";

const TOOLS = {
  "tool-convert": { title: "Convert", text: "Change videos, songs and GIFs to another format. Pick an audio format to keep only the sound.", run: "Convert" },
  "tool-cut": { title: "Cut", text: "Keep only part of a video, song or GIF.", run: "Save the cut" },
  "tool-compress": { title: "Compress", text: "Shrink files to fit a size limit. Videos and GIFs may get a smaller picture.", run: "Compress" },
  "tool-gif": { title: "Make a GIF", text: "Turn part of a video into a GIF, up to a minute long.", run: "Make GIF" },
};
const ONE_AT_A_TIME = ["tool-cut", "tool-gif"];

let tool = "tool-convert";
let openTool;
let files = []; // { info, row, status, bar, actions, task, out? }
let current = null; // the file being cut
let range = { start: 0, end: 0 };
let bar = null;

export async function addToTools(paths, which) {
  if (which) openTool(which);
  showError($("tool-error"));
  const known = new Set(files.map((f) => f.info.path));
  const infos = await invoke("media_infos", { paths: paths.filter((p) => !known.has(p)) });
  if (!infos.length && !paths.some((p) => known.has(p))) return showError($("tool-error"), "Those aren't video, audio or GIF files.");
  infos.forEach(addFile);
  select(files.find((f) => f.info.path === paths.at(-1)) ?? files.at(-1));
}

function addFile(info) {
  const file = {
    info,
    status: el("p", { className: "item-status" }),
    bar: el("div", { className: "bar", hidden: true }, el("div")),
    actions: el("div", { className: "actions" }),
  };
  file.row = el("li", {},
    el("div", { className: "item-text" }, el("p", { className: "item-title", textContent: info.name, title: info.path }), file.status),
    file.actions, file.bar);
  file.row.onclick = (e) => !e.target.closest("button") && select(file);
  files.push(file);
  $("tool-files").append(file.row);
  idle(file);
}

const facts = ({ duration, height, size }) => [duration && clock(duration), height && `${height}p`, fileSize(size)].filter(Boolean).join(" · ");

function idle(file, message) {
  file.task = null;
  file.bar.hidden = true;
  file.status.textContent = message ?? facts(file.info);
  const buttons = [el("button", { textContent: "Remove", onclick: () => removeFile(file) })];
  if (ONE_AT_A_TIME.includes(tool) && files.length > 1) buttons.unshift(el("button", { textContent: "Use this", onclick: () => select(file) }));
  if (file.out) {
    buttons.unshift(
      el("button", { textContent: "Play", onclick: () => playFiles([file.out]) }),
      el("button", { textContent: "Show in folder", onclick: () => invoke("reveal", { path: file.out }) }));
  }
  file.actions.replaceChildren(...buttons);
  refresh();
}

function removeFile(file) {
  files = files.filter((f) => f !== file);
  file.row.remove();
  if (current === file) select(files.at(-1) ?? null);
  refresh();
}

/** Picks the file that Cut and GIF work on. */
async function select(file) {
  current = file;
  for (const f of files) f.row.classList.toggle("current", f === file);
  refresh();
  const video = $("tool-video");
  if (!file) return video.removeAttribute("src");
  const { path, duration, video: picture } = file.info;
  range = { start: 0, end: duration };
  fillFormats();
  showTimes();
  bar = duration ? trimmer($("tool-trim"), {
    duration,
    change: (start, end) => {
      if (start !== range.start) video.currentTime = start;
      else if (end !== range.end) video.currentTime = end;
      range = { start, end };
      showTimes();
    },
  }) : null;
  video.classList.toggle("sound-only", !picture);
  video.src = await fileUrl(path);
  const mine = bar;
  getWave(path, 1500).then((wave) => mine?.draw(wave), () => {});
}

function showTimes() {
  $("tool-start").value = fineClock(range.start);
  $("tool-end").value = fineClock(range.end);
}

function setTimes(start, end) {
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
    range = { start: Math.max(0, start), end: Math.min(end, current.info.duration) };
    bar?.set(range.start, range.end);
  }
  showTimes();
}

function fillFormats() {
  if (tool !== "tool-cut") return fillSelect($("tool-format"), [...VIDEO_FORMATS, GIF, ...AUDIO_FORMATS], $("tool-format").value || "mp3");
  // Cutting keeps the file's own format where it can.
  const own = current?.info.name.split(".").pop().toLowerCase();
  const formats = current && !current.info.video ? AUDIO_FORMATS : [...VIDEO_FORMATS, GIF, ...AUDIO_FORMATS];
  fillSelect($("tool-format"), formats, own);
}

function refresh() {
  const one = ONE_AT_A_TIME.includes(tool);
  $("tool-preview").hidden = !one || !current;
  $("tool-options").hidden = !files.length;
  $("tool-format").hidden = !["tool-convert", "tool-cut"].includes(tool);
  $("tool-files").classList.toggle("pickable", one);
  const ready = (one ? [current] : files).filter((f) => f && !f.task);
  $("tool-run").textContent = !one && ready.length > 1 ? `${TOOLS[tool].run} ${ready.length} files` : TOOLS[tool].run;
  $("tool-run").disabled = !ready.length;
}

function job({ path }) {
  const folder = folderOf(path);
  const format = $("tool-format").value;
  switch (tool) {
    case "tool-convert":
      return ["convert", { options: { path, folder, format, quality: settings.bitrate, evenVolume: $("tool-even").checked } }];
    case "tool-cut":
      return ["convert", { options: { path, folder, format, quality: settings.bitrate, ...range } }];
    case "tool-compress":
      return ["compress", { path, folder, mb: Number($("tool-mb").value) }];
    case "tool-gif":
      return ["make_gif", { options: { path, folder, ...range, width: Number($("tool-width").value), fps: Number($("tool-fps").value) } }];
  }
}

async function run() {
  const one = ONE_AT_A_TIME.includes(tool);
  const jobs = (one ? [current] : files).filter((f) => !f.task).map((f) => [f, job(f.info)]);
  for (const [f] of jobs) {
    f.task = { cancel: () => {} };
    f.cancelled = false;
    f.status.textContent = "Waiting";
    f.actions.replaceChildren(el("button", {
      textContent: "Cancel",
      onclick: () => {
        f.cancelled = true;
        f.task?.cancel();
      },
    }));
  }
  refresh();
  // One after the other: each already uses the whole processor.
  for (const [f, [command, args]] of jobs) {
    if (f.cancelled) {
      idle(f, "Cancelled");
      continue;
    }
    f.bar.hidden = false;
    f.status.textContent = "Starting…";
    f.task = startTask(command, args, (percent) => {
      f.bar.firstElementChild.style.width = `${percent}%`;
      f.status.textContent = `Working ${Math.floor(percent)}%`;
    });
    try {
      f.out = await f.task.result;
      const [made] = await invoke("media_infos", { paths: [f.out] });
      idle(f, `Saved ${baseName(f.out)}${made ? ` · ${fileSize(made.size)}` : ""}`);
    } catch (err) {
      idle(f, err === "Cancelled" ? "Cancelled" : `Failed: ${err}`);
    }
    f.bar.firstElementChild.style.width = "";
  }
}

export function setUpTools() {
  openTool = setUpTabs($("tool-tabs"), (name) => {
    tool = name;
    $("tool-title").textContent = TOOLS[name].title;
    $("tool-text").textContent = TOOLS[name].text;
    fillFormats();
    for (const f of files) if (!f.task) idle(f, f.status.textContent);
    refresh();
  });
  $("tool-add").onclick = async () => {
    const paths = await invoke("pick_files", { kind: "media" });
    if (paths.length) addToTools(paths);
  };
  $("tool-run").onclick = run;
  $("tool-start").onchange = () => setTimes(parseClock($("tool-start").value) ?? 0, range.end);
  $("tool-end").onchange = () => setTimes(range.start, parseClock($("tool-end").value) ?? current.info.duration);
  $("tool-start-here").onclick = () => setTimes($("tool-video").currentTime, range.end);
  $("tool-end-here").onclick = () => setTimes(range.start, $("tool-video").currentTime);
}
