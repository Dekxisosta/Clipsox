// The bar that decides how things are downloaded.

import { $, clock, parseClock, fillSelect } from "./util.js";
import { trimmer } from "./wave.js";
import { settings, onSetting, VIDEO_FORMATS, AUDIO_FORMATS, GIF, GIF_WIDTHS, HEIGHTS, BITRATES } from "./settings.js";

let video = null; // the single video on show, or null for a list
const form = $("options");
let bar = null; // the cutting handles, for a video with a known length

export const kind = () => form.elements.kind.value;
const isGif = () => $("format").value === "gif";
export const folderKey = () => (kind() === "audio" ? "audioFolder" : "videoFolder");

/** Sets the bar up for one video, or for a list when given null. */
export function showOptionsFor(source) {
  video = source;
  const noVideo = video != null && !video.heights.length;
  form.querySelector("[value=video]").disabled = noVideo;
  if (noVideo) form.elements.kind.value = "audio";
  for (const id of ["start", "end", "tag-title", "tag-artist", "tag-album"]) $(id).value = "";
  if (video) {
    $("end").placeholder = video.duration ? clock(video.duration) : "End";
    $("tag-title").placeholder = video.title;
    $("tag-artist").placeholder = video.channel;
  }
  bar = null;
  $("trim-bar").replaceChildren();
  if (video?.duration && !video.live) {
    bar = trimmer($("trim-bar"), {
      duration: video.duration,
      step: 1,
      change: (start, end) => {
        $("start").value = start > 0 ? clock(start) : "";
        $("end").value = end < video.duration ? clock(end) : "";
        form.dispatchEvent(new Event("change"));
      },
    });
  }
  $("chapters-label").textContent = video
    ? `Also split into its ${video.chapters} chapters`
    : "Also split into chapters, where there are any";
  if (video && !video.chapters) $("chapters").checked = false;
  fillFormats();
}

function fillFormats() {
  const audio = kind() === "audio";
  // GIFs are short, so they need one video to take a part of.
  const videos = video && !video.live ? [...VIDEO_FORMATS, GIF] : VIDEO_FORMATS;
  fillSelect($("format"), audio ? AUDIO_FORMATS : videos, audio ? settings.audioFormat : settings.videoFormat);
  fillQualities();
}

function fillQualities() {
  const audio = kind() === "audio";
  const select = $("quality");
  select.hidden = audio && $("format").value !== "mp3";
  if (audio) {
    fillSelect(select, BITRATES, settings.bitrate);
  } else if (isGif()) {
    fillSelect(select, GIF_WIDTHS, 480);
  } else {
    const heights = video?.heights ?? HEIGHTS;
    const best = heights.find((h) => h <= settings.height) ?? heights.at(-1);
    fillSelect(select, heights.map((h) => [h, video ? `${h}p` : `Up to ${h}p`]), best);
  }
  const live = video?.live;
  const gif = isGif();
  $("even").closest(".check").hidden = gif;
  $("subs-field").hidden = audio || live || gif;
  $("trim").hidden = !video || live;
  $("lyrics-field").hidden = !audio || live;
  $("sponsors-field").hidden = live;
  $("tags").hidden = !video || !audio || live;
  $("chapters-field").hidden = gif || (video != null && !video.chapters);
}

/** The chosen options as { label, request }. Throws a readable Error if they don't work. */
export function chosenOptions() {
  const audio = kind() === "audio";
  const quality = $("quality").hidden ? "" : $("quality").selectedOptions[0].text.replace("Up", "up");
  let label = [quality, $("format").selectedOptions[0].text].filter(Boolean).join(" ");
  const request = {
    format: $("format").value,
    quality: Number($("quality").value) || 0,
    folder: settings[folderKey()],
    filename: settings.filename,
    subtitles: audio || isGif() ? "" : $("subtitles").value,
    subLang: settings.subLang,
    skipSponsors: $("sponsors").checked,
    splitChapters: $("chapters").checked && !isGif(),
    evenVolume: $("even").checked && !isGif(),
    saveThumbnail: $("save-thumb").checked,
    saveDescription: $("save-desc").checked,
    speedLimit: settings.speedLimit,
    lyrics: audio && $("lyrics").checked,
  };

  if (video && !video.live) {
    const start = parseClock($("start").value);
    const end = parseClock($("end").value);
    if (Number.isNaN(start) || Number.isNaN(end)) throw new Error("Write times like 1:30 or 1:02:30.");
    if (end != null && end <= (start ?? 0)) throw new Error("The end time has to be after the start time.");
    if (video.duration && start >= video.duration) throw new Error("The start time is past the end of the video.");
    const length = (end ?? video.duration ?? Infinity) - (start ?? 0);
    if (isGif() && length > 60) throw new Error("GIFs can be up to a minute long. Set a start and end to keep a shorter part.");
    if (start || end != null) {
      Object.assign(request, { start: start ?? 0, end });
      label += `, ${clock(start ?? 0)} to ${end != null ? clock(end) : "end"}`;
    }
    if (audio) {
      for (const tag of ["title", "artist", "album"]) request[tag] = $(`tag-${tag}`).value.trim();
    }
  }
  return { label, request };
}

/** The same, but straight from Settings: for downloads nobody is there to set up. */
export function usualOptions(kind = settings.kind) {
  const audio = kind === "audio";
  const format = audio ? settings.audioFormat : settings.videoFormat;
  const quality = audio ? (format === "mp3" ? settings.bitrate : 0) : settings.height;
  const name = [...VIDEO_FORMATS, ...AUDIO_FORMATS].find(([f]) => f === format)[1];
  const amount = audio ? quality && `${quality} kbps` : `up to ${quality}p`;
  return {
    label: [amount, name].filter(Boolean).join(" "),
    request: {
      format,
      quality,
      folder: settings[audio ? "audioFolder" : "videoFolder"],
      filename: settings.filename,
      subtitles: "",
      subLang: settings.subLang,
      skipSponsors: false,
      splitChapters: false,
      speedLimit: settings.speedLimit,
    },
  };
}

function showMore(on) {
  $("more").hidden = !on;
  $("more-btn").setAttribute("aria-expanded", String(on));
}

/** `changed` runs after any change to the options. */
export function setUpOptions(changed) {
  form.elements.kind.value = settings.kind;
  fillFormats();
  form.addEventListener("change", (e) => {
    if (e.target.name === "kind") fillFormats();
    if (e.target === $("format")) {
      fillQualities();
      if (isGif() && !(video.duration <= 60)) showMore(true); // a part has to be chosen
    }
    if (["start", "end"].includes(e.target.id)) bar?.set(parseClock($("start").value) || 0, parseClock($("end").value) || video.duration);
    changed();
  });
  $("more-btn").onclick = () => showMore($("more").hidden);
  onSetting((key) => {
    if (key === "kind" && !form.querySelector("[value=video]").disabled) form.elements.kind.value = settings.kind;
    if (["kind", "videoFormat", "audioFormat", "height", "bitrate"].includes(key)) fillFormats();
    changed();
  });
}
