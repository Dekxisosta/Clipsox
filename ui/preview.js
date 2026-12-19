// Thumbnails that open YouTube's own player underneath.

import { youtubeId } from "./util.js";

let close = () => {};
export const closePreview = () => close();

const PLAYER = "https://www.youtube-nocookie.com";

/**
 * Makes a button, usually a thumbnail, open and close a player at the end of
 * `container`. `toggled` is told whether it's now open.
 */
export function setUpPreview(button, container, source, verb = "Preview", toggled = () => {}) {
  const id = youtubeId(source.url);
  const image = button.querySelector("img");
  const label = button.querySelector("span");
  const thumbnail = source.thumbnail ?? (id && `https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
  if (image && thumbnail) image.src = thumbnail;
  else image?.removeAttribute("src");
  button.disabled = !id;
  button.setAttribute("aria-label", `${verb} ${source.title}`);
  button.setAttribute("aria-expanded", "false");
  label.textContent = verb;

  button.onclick = () => {
    const wasOpen = button.getAttribute("aria-expanded") === "true";
    close(); // only one plays at a time
    if (wasOpen) return;
    const player = document.createElement("div");
    player.className = "player";
    const frame = document.createElement("iframe");
    frame.title = `Preview of ${source.title}`;
    frame.allow = "autoplay; encrypted-media; fullscreen";
    frame.referrerPolicy = "strict-origin-when-cross-origin"; // YouTube refuses to play without it
    frame.src = `${PLAYER}/embed/${encodeURIComponent(id)}?autoplay=1&rel=0`;
    player.append(frame);
    container.append(player);
    player.scrollIntoView({ block: "nearest" });
    button.setAttribute("aria-expanded", "true");
    label.textContent = "Close";
    toggled(true);
    close = () => {
      player.remove();
      button.setAttribute("aria-expanded", "false");
      label.textContent = verb;
      close = () => {};
      toggled(false);
    };
  };
}

/**
 * Plays a YouTube link silently on a loop behind other content. Returns a
 * function that pauses it (true) or lets it play again (false). It also rests
 * while it can't be seen, and stays a still image if Windows has animations off.
 */
export function loopBehind(container, source) {
  container.querySelector("img").src = source.thumbnail;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return () => {};

  const id = youtubeId(source.url);
  const frame = document.createElement("iframe");
  frame.tabIndex = -1;
  frame.allow = "autoplay; encrypted-media";
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  const options = { autoplay: 1, mute: 1, loop: 1, playlist: id, controls: 0, disablekb: 1, playsinline: 1, enablejsapi: 1, origin: location.origin };
  frame.src = `${PLAYER}/embed/${id}?${new URLSearchParams(options)}`;
  container.append(frame);

  const tell = (message) => frame.contentWindow.postMessage(JSON.stringify(message), PLAYER);
  frame.onload = () => tell({ event: "listening" });
  window.addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow || e.origin !== PLAYER) return;
    try {
      // Cover YouTube's loading screen with the still image until it's moving.
      if (JSON.parse(e.data).info?.playerState === 1) frame.classList.add("playing");
    } catch {}
  });

  let paused = false;
  let inView = true;
  const update = () => {
    const play = !paused && inView && !document.hidden;
    tell({ event: "command", func: play ? "playVideo" : "pauseVideo", args: [] });
  };
  document.addEventListener("visibilitychange", update);
  new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    update();
  }).observe(container);
  return (value) => {
    paused = value;
    update();
  };
}
