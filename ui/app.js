import { $, listen } from "./util.js";
import { setUpSettings, checkTools } from "./settings.js";
import { setUpNav, go, page } from "./nav.js";
import { setUpFind } from "./find.js";
import { setUpDownloads } from "./downloads.js";
import { setUpFollow } from "./follow.js";
import { setUpLibrary } from "./library.js";
import { setUpPlayer } from "./player.js";
import { setUpLyrics } from "./lyrics.js";
import { setUpPresets } from "./presets.js";
import { setUpBackup } from "./backup.js";
import { setUpRoll } from "./roll.js";
import { setUpTools, addToTools } from "./tools.js";
import { setUpJoiner, addToJoiner } from "./joiner.js";
import { setUpEditor, addToEditor } from "./editor.js";
import { setUpPreview, loopBehind } from "./preview.js";

const AD = {
  url: "https://www.youtube.com/watch?v=lpFOdkLgHi4",
  title: "Divine Oblivion",
  text: "Arcaea Main Story Act II, by lowiro",
  thumbnail: "https://i.ytimg.com/vi/lpFOdkLgHi4/maxresdefault.jpg",
};

function setUpAd() {
  $("ad").querySelector("h2").textContent = AD.title;
  $("ad").querySelector("p").textContent = AD.text;
  const pause = loopBehind($("ad-backdrop"), AD);
  setUpPreview($("ad-watch"), $("ad"), AD, "Watch with sound", pause);
}

/** Files dropped on the window go to the page that's open, or to Tools. */
function setUpDrops() {
  const places = {
    joiner: ["Drop to add to the joiner", addToJoiner],
    editor: ["Drop to add to the editor", addToEditor],
    tools: ["Drop to add these files", addToTools],
  };
  const place = () => places[page()] ?? places.tools;
  const hint = (on) => {
    $("drop-hint").firstElementChild.textContent = place()[0];
    $("drop-hint").hidden = !on;
  };
  listen("tauri://drag-enter", () => hint(true));
  listen("tauri://drag-leave", () => hint(false));
  listen("tauri://drag-drop", ({ payload }) => {
    hint(false);
    const add = place()[1];
    if (!places[page()]) go("tools");
    add(payload.paths);
  });
}

await setUpSettings();
setUpPlayer();
setUpLyrics();
setUpPresets();
setUpBackup();
setUpRoll();
setUpDownloads();
setUpFollow();
setUpLibrary();
setUpTools();
setUpJoiner();
setUpEditor();
setUpAd();
setUpDrops();
setUpNav();
checkTools();
await setUpFind();
