// The toolbar button works on any page yt-dlp understands, not just YouTube.
chrome.action.onClicked.addListener((tab) => {
  if (!/^https?:/.test(tab.url ?? "")) return;
  chrome.tabs.update(tab.id, { url: `clipsox://open?url=${encodeURIComponent(tab.url)}` });
});
