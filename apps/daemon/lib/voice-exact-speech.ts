import type { NormalizedVoiceEvent, VoiceSpokenLanguage } from "@alfred/protocol";
import { pcm16DurationMs, pcm16ToWav } from "./voice-provider.ts";
import { synthesizeWav, wavPcm16 } from "./voice-reply.ts";

const FRAME_SECONDS = 0.2;

/** Alfred's acknowledgments are short and always the same; saying them again needs no synthesis. */
const REMEMBERED_CHARACTERS = 40;
const REMEMBERED_SENTENCES = 32;

interface SpokenAudio {
  pcm: Buffer;
  sampleRateHz: number;
}

/** The latest short sentences said, oldest first; kept in memory only. */
const remembered = new Map<string, SpokenAudio>();

async function sentenceAudio(
  synthesisUrl: URL,
  sentence: string,
  language: VoiceSpokenLanguage,
  signal: AbortSignal,
): Promise<SpokenAudio> {
  const key = JSON.stringify([synthesisUrl.href, language, sentence]);
  const known = remembered.get(key);
  if (known !== undefined) {
    remembered.delete(key);
    remembered.set(key, known);
    return known;
  }
  const { wav } = await synthesizeWav(synthesisUrl, sentence, language, signal);
  const audio = wavPcm16(wav);
  if (audio === undefined) throw new Error("The speech synthesizer returned bad audio.");
  if (sentence.length <= REMEMBERED_CHARACTERS) {
    remembered.set(key, audio);
    const oldest = remembered.keys().next();
    if (remembered.size > REMEMBERED_SENTENCES && oldest.done !== true) {
      remembered.delete(oldest.value);
    }
  }
  return audio;
}

/**
 * Says `text` word for word through the loopback synthesizer, as audio events a call plays in
 * order. It goes sentence by sentence, so a long text starts as soon as its first sentence is ready.
 */
export async function speakExactly(
  synthesisUrl: URL,
  text: string,
  language: VoiceSpokenLanguage,
  signal: AbortSignal,
  emit: (event: NormalizedVoiceEvent) => void,
): Promise<{ text: string; audioBase64: string | null; durationMs: number }> {
  const spoken: Buffer[] = [];
  let sampleRateHz = 0;
  for (const { segment } of new Intl.Segmenter(language, { granularity: "sentence" }).segment(
    text,
  )) {
    const sentence = segment.trim();
    if (sentence.length === 0) continue;
    const audio = await sentenceAudio(synthesisUrl, sentence, language, signal);
    signal.throwIfAborted();
    ({ sampleRateHz } = audio);
    const frameBytes = Math.round(sampleRateHz * FRAME_SECONDS) * 2;
    for (let start = 0; start < audio.pcm.length; start += frameBytes) {
      emit({
        type: "audio_out",
        pcm16Base64: audio.pcm.subarray(start, start + frameBytes).toString("base64"),
        sampleRateHz,
        verbatim: true,
        ...(start === 0 ? { text: sentence } : {}),
      });
    }
    spoken.push(audio.pcm);
  }
  const pcm = Buffer.concat(spoken);
  return {
    text,
    audioBase64: pcm.length === 0 ? null : pcm16ToWav(pcm, sampleRateHz).toString("base64"),
    durationMs: pcm.length === 0 ? 0 : pcm16DurationMs(pcm.length, sampleRateHz),
  };
}
