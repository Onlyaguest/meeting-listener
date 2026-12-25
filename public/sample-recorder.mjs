// Mono, 16 kHz, 16-bit. No audio is routed to the worklet's output.
class LocalVoiceRecorder extends AudioWorkletProcessor {
  process(inputs) {
    const mono = inputs[0]?.[0];
    if (mono) {
      const samples = new Int16Array(mono.length);
      for (let i = 0; i < mono.length; i++) samples[i] = Math.round(Math.max(-1, Math.min(1, mono[i])) * 32767);
      this.port.postMessage(samples, [samples.buffer]);
    }
    return true;
  }
}
registerProcessor('local-voice', LocalVoiceRecorder);
