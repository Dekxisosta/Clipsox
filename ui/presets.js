// Named sets of download options.

import { $, load, save, openMenu, toast } from "./util.js";
import { ask } from "./dialogs.js";

let presets = load("presets", []); // { name, values }
const CHECKS = ["even", "lyrics", "sponsors", "chapters", "save-thumb", "save-desc"];

const read = () => ({
  kind: $("options").elements.kind.value,
  format: $("format").value,
  quality: $("quality").hidden ? null : Number($("quality").value),
  subtitles: $("subtitles").value,
  ...Object.fromEntries(CHECKS.map((id) => [id, $(id).checked])),
});

function apply({ name, values }) {
  const form = $("options");
  const change = (control) => control.dispatchEvent(new Event("change", { bubbles: true }));
  const kind = form.querySelector(`[name=kind][value=${values.kind}]`);
  if (kind.disabled) return toast("This has no video to save.");
  kind.checked = true;
  change(kind); // refills the formats, which refill the qualities
  if (![...$("format").options].some((o) => o.value === values.format)) return toast(`${values.format.toUpperCase()} only works for a single video.`);
  $("format").value = values.format;
  change($("format"));
  if (values.quality) {
    // The nearest one this video has, without going over.
    const all = [...$("quality").options].map((o) => Number(o.value)).sort((a, b) => b - a);
    $("quality").value = all.find((q) => q <= values.quality) ?? all.at(-1);
  }
  $("subtitles").value = values.subtitles;
  for (const id of CHECKS) if (!$(id).closest(".check").hidden) $(id).checked = values[id];
  change(form);
  toast(`Using ${name}.`);
}

async function add() {
  const answer = await ask("Save these options", { name: ["Name", ""] });
  if (!answer) return;
  const name = answer.name || `Preset ${presets.length + 1}`;
  presets = [...presets.filter((p) => p.name !== name), { name, values: read() }];
  save("presets", presets);
  toast(`Saved ${name}.`);
}

export function setUpPresets() {
  const button = $("presets-btn");
  button.onclick = () => openMenu(button, [
    ...presets.map((p) => [p.name, () => apply(p)]),
    ["Save these options…", add],
    ...(presets.length ? [["Remove a preset…", () => openMenu(button, presets.map((p) => [`Remove ${p.name}`, () => {
      presets = presets.filter((other) => other !== p);
      save("presets", presets);
    }]))]] : []),
  ]);
}
