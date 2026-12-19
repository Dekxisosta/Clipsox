// Runs on the audio thread and passes everything it hears to the editor.
registerProcessor("recorder", class extends AudioWorkletProcessor {
  process([input]) {
    if (input.length) {
      const [left, right = left] = input;
      this.port.postMessage({ time: currentTime, left: left.slice(), right: right.slice() });
    }
    return true;
  }
});
