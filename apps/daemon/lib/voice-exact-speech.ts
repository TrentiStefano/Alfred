import type { NormalizedVoiceEvent, VoiceSpokenLanguage } from "@alfred/protocol";
import { pcm16DurationMs, pcm16ToWav } from "./voice-provider.ts";
import { synthesizeWav, wavPcm16 } from "./voice-reply.ts";

const FRAME_SECONDS = 0.2;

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
    const { wav } = await synthesizeWav(synthesisUrl, sentence, language, signal);
    signal.throwIfAborted();
    const decoded = wavPcm16(wav);
    if (decoded === undefined) throw new Error("The speech synthesizer returned bad audio.");
    ({ sampleRateHz } = decoded);
    const frameBytes = Math.round(sampleRateHz * FRAME_SECONDS) * 2;
    for (let start = 0; start < decoded.pcm.length; start += frameBytes) {
      emit({
        type: "audio_out",
        pcm16Base64: decoded.pcm.subarray(start, start + frameBytes).toString("base64"),
        sampleRateHz,
        verbatim: true,
        ...(start === 0 ? { text: sentence } : {}),
      });
    }
    spoken.push(decoded.pcm);
  }
  const pcm = Buffer.concat(spoken);
  return {
    text,
    audioBase64: pcm.length === 0 ? null : pcm16ToWav(pcm, sampleRateHz).toString("base64"),
    durationMs: pcm.length === 0 ? 0 : pcm16DurationMs(pcm.length, sampleRateHz),
  };
}
