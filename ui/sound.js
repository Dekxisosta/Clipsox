// Sound presets for the player. The sound is only routed through here once one is chosen.

import { $ } from "./util.js";

// [label, low, middle, high (dB), gain, whether to even out loud and quiet]
const PRESETS = {
  normal: ["Normal sound", 0, 0, 0, 1, false],
  bass: ["More bass", 7, 0, 0, 0.9, false],
  treble: ["More treble", 0, 0, 6, 0.9, false],
  voice: ["Clearer voices", -6, 5, 2, 1, false],
  night: ["Night: softer peaks", -3, 1, 0, 1.2, true],
  loud: ["Extra loud", 0, 0, 0, 2.2, true],
};
let chain = null;

function build() {
  const context = new AudioContext();
  const filter = (type, frequency) => new BiquadFilterNode(context, { type, frequency, Q: 0.7 });
  const low = filter("lowshelf", 160);
  const middle = filter("peaking", 2200);
  const high = filter("highshelf", 6000);
  const even = new DynamicsCompressorNode(context);
  const gain = new GainNode(context);
  // Catches anything the boosts push past full volume.
  const limit = new DynamicsCompressorNode(context, { threshold: -2, knee: 0, ratio: 20, attack: 0.002, release: 0.1 });
  [context.createMediaElementSource($("media")), low, middle, high, even, gain, limit, context.destination].reduce((a, b) => a.connect(b));
  return { context, low, middle, high, even, gain };
}

async function setSound(name) {
  if (!chain && name === "normal") return;
  chain ??= build();
  const [, low, middle, high, gain, night] = PRESETS[name];
  chain.low.gain.value = low;
  chain.middle.gain.value = middle;
  chain.high.gain.value = high;
  chain.gain.gain.value = gain;
  chain.even.threshold.value = night ? -35 : 0;
  chain.even.ratio.value = night ? 8 : 1;
  await chain.context.resume();
}

export function setUpSound() {
  $("sound").replaceChildren(...Object.entries(PRESETS).map(([key, [label]]) => new Option(label, key)));
  $("sound").onchange = () => setSound($("sound").value);
}
