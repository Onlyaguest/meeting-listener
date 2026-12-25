// Post one 64 ms mono packet at a time from the room's 16 kHz AudioContext.
class RelayInput extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(1024);
    this.offset = 0;
  }
  process(inputs) {
    const samples = inputs[0][0];
    if (!samples) return true;
    for (const sample of samples) {
      this.frame[this.offset++] = Math.round(Math.max(-1, Math.min(sample, 1)) * 32767);
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame.buffer);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('relay-input', RelayInput);
