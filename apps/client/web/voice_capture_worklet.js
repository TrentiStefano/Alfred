class AlfredVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.phase = 0;
    this.sampleSum = 0;
    this.sampleCount = 0;
    this.offset = 0;
    this.pcm = new DataView(new ArrayBuffer(640));
  }

  process(inputs) {
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    for (const sample of mono) {
      this.sampleSum += sample;
      this.sampleCount += 1;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      const average = Math.max(-1, Math.min(1, this.sampleSum / this.sampleCount));
      this.pcm.setInt16(this.offset, Math.round(average * 32767), true);
      this.offset += 2;
      if (this.offset === this.pcm.byteLength) {
        this.port.postMessage(this.pcm.buffer, [this.pcm.buffer]);
        this.pcm = new DataView(new ArrayBuffer(640));
        this.offset = 0;
      }
      this.phase -= sampleRate;
      this.sampleSum = 0;
      this.sampleCount = 0;
    }
    return true;
  }
}

registerProcessor("alfred-voice-capture", AlfredVoiceCapture);
