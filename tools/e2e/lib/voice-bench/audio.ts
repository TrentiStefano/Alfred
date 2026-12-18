// PCM helpers for the voice-stack benchmark: read synthetic WAV prompts, resample, frame and encode.

import { readFile } from "node:fs/promises";

export const MIC_RATE = 16_000;
/** Sophon's voice stage and the harness's microphone both work in 80 ms frames. */
export const FRAME_MS = 80;
export const FRAME_SAMPLES = (MIC_RATE * FRAME_MS) / 1000;

/** Mono float samples in [-1, 1] at `rate` Hz. */
export interface Pcm {
  rate: number;
  samples: Float32Array;
}

/** Reads a 16-bit PCM WAV (mono or the first channel of stereo). */
export async function readWav(path: string): Promise<Pcm> {
  const bytes = await readFile(path);
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`${path} is not a WAV file.`);
  }
  let offset = 12;
  let rate = 0;
  let channels = 1;
  let bits = 16;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      channels = bytes.readUInt16LE(body + 2);
      rate = bytes.readUInt32LE(body + 4);
      bits = bytes.readUInt16LE(body + 14);
    } else if (id === "data") {
      if (bits !== 16) throw new Error(`${path} is ${String(bits)}-bit; expected 16-bit PCM.`);
      const frames = Math.floor(Math.min(size, bytes.length - body) / (2 * channels));
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i += 1)
        samples[i] = bytes.readInt16LE(body + i * 2 * channels) / 32768;
      return { rate, samples };
    }
    offset = body + size + (size % 2);
  }
  throw new Error(`${path} has no audio data.`);
}

/** Linear-interpolation resampler, adequate for speech prompts and reply checks. */
export function resample(pcm: Pcm, rate: number): Pcm {
  if (pcm.rate === rate) return pcm;
  const length = Math.round((pcm.samples.length * rate) / pcm.rate);
  const out = new Float32Array(length);
  const step = pcm.rate / rate;
  for (let i = 0; i < length; i += 1) {
    const position = i * step;
    const left = Math.floor(position);
    const a = pcm.samples[left] ?? 0;
    const b = pcm.samples[left + 1] ?? a;
    out[i] = a + (b - a) * (position - left);
  }
  return { rate, samples: out };
}

export function toPcm16(samples: Float32Array): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return out;
}

export function fromPcm16(bytes: Buffer, rate: number): Pcm {
  const samples = new Float32Array(Math.floor(bytes.length / 2));
  for (let i = 0; i < samples.length; i += 1) samples[i] = bytes.readInt16LE(i * 2) / 32768;
  return { rate, samples };
}

export function wavBytes(pcm: Pcm): Buffer {
  const data = toPcm16(pcm.samples);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(pcm.rate, 24);
  header.writeUInt32LE(pcm.rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
