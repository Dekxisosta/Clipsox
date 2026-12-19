// Keeps a "Clipsox" button next to the buttons under a YouTube video.
function addButton() {
  if (location.pathname !== "/watch" || document.getElementById("send-to-clipsox")) return;
  const row = document.querySelector("ytd-watch-metadata #top-level-buttons-computed");
  if (!row) return;
  const button = document.createElement("button");
  button.id = "send-to-clipsox";
  button.textContent = "Clipsox";
  button.title = "Open this video in Clipsox";
  button.style.cssText =
    "height:36px;margin-left:8px;padding:0 16px;border:0;cursor:pointer;font:500 14px Roboto,Arial,sans-serif;background:#1e1f22;color:#fff";
  button.onclick = () => {
    location.href = `clipsox://open?url=${encodeURIComponent(location.href)}`;
  };
  row.append(button);
}

// YouTube swaps pages without reloading and redraws this row, so keep checking.
setInterval(addButton, 1000);
