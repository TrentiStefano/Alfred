// The synthetic conversation every candidate runs: continuous turns in one language, context
// injection, overlapping speech, interruptions, and a long soak. Timing comes from normalized events.

import type { Pcm } from "./audio.ts";
import { DIALOGUE, replyLanguage } from "./dialogue.ts";
import {
  Microphone,
  now,
  type Candidate,
  type Language,
  type VoiceEvent,
  type VoiceSession,
} from "./session.ts";
import type { SoakTurn } from "./stats.ts";

export interface Prompts {
  turns: Pcm[];
  long: Pcm;
  interrupter: Pcm;
  backchannel: Pcm;
  contextQuestion: Pcm;
}

export interface TurnRecord {
  language: Language;
  prompt: string;
  firstAudioMs: number | undefined;
  reply: string;
  outcome: "completed" | "cancelled" | "no-reply" | "error";
}

export interface LanguageResult {
  language: Language;
  turns: TurnRecord[];
  interruptionStopMs: number[];
  interruptionsCancelledReply: number;
  overlap: boolean;
  contextInjection: boolean;
  languageHeld: boolean;
}

const FIRST_AUDIO_TIMEOUT = 15_000;
const REPLY_TIMEOUT = 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One live call: the open microphone plus a searchable log of normalized provider events. */
class Call {
  readonly events: VoiceEvent[] = [];
  private waiters: (() => void)[] = [];
  readonly mic: Microphone;
  readonly session: VoiceSession;

  constructor(session: VoiceSession) {
    this.session = session;
    session.onEvent((event) => {
      this.events.push(event);
      for (const wake of this.waiters.splice(0)) wake();
    });
    this.mic = new Microphone(session);
    this.mic.start();
  }

  async waitFor(
    match: (event: VoiceEvent) => boolean,
    timeoutMs: number,
  ): Promise<VoiceEvent | undefined> {
    const deadline = now() + timeoutMs;
    let seen = 0;
    for (;;) {
      const hit = this.events.slice(seen).find(match);
      if (hit !== undefined) return hit;
      seen = this.events.length;
      const left = deadline - now();
      if (left <= 0) return undefined;
      await Promise.race([
        new Promise<void>((wake) => this.waiters.push(wake)),
        sleep(Math.min(left, 500)),
      ]);
    }
  }

  replyText(fromMs: number, toMs: number): string {
    return this.events
      .filter((event) => event.kind === "reply-text" && event.atMs >= fromMs && event.atMs <= toMs)
      .map((event) => (event.kind === "reply-text" ? event.text : ""))
      .join("")
      .trim();
  }

  async close(): Promise<void> {
    this.mic.stop();
    await this.session.close();
  }
}

/** Speaks one prompt and waits for the whole spoken reply. */
async function turn(
  call: Call,
  language: Language,
  prompt: string,
  audio: Pcm,
): Promise<TurnRecord> {
  const { endMs } = await call.mic.say(audio);
  const first = await call.waitFor(
    (event) => (event.kind === "reply-audio" || event.kind === "error") && event.atMs >= endMs,
    FIRST_AUDIO_TIMEOUT,
  );
  if (first === undefined || first.kind === "error") {
    return {
      language,
      prompt,
      firstAudioMs: undefined,
      reply: "",
      outcome: first ? "error" : "no-reply",
    };
  }
  const done = await call.waitFor(
    (event) => (event.kind === "reply-done" || event.kind === "error") && event.atMs >= first.atMs,
    REPLY_TIMEOUT,
  );
  const reply = call.replyText(endMs, done?.atMs ?? now());
  const outcome =
    done === undefined || done.kind === "error"
      ? "error"
      : done.kind === "reply-done" && done.cancelled
        ? "cancelled"
        : "completed";
  await sleep(800);
  return { language, prompt, firstAudioMs: Math.round(first.atMs - endMs), reply, outcome };
}

/** Barge-in while the reply plays: onset of the interrupting speech to the provider signalling it. */
async function interruption(call: Call, prompts: Prompts) {
  const { endMs } = await call.mic.say(prompts.long);
  const first = await call.waitFor(
    (event) => event.kind === "reply-audio" && event.atMs >= endMs,
    FIRST_AUDIO_TIMEOUT,
  );
  if (first === undefined) return undefined;
  await sleep(1200);
  const spoken = call.mic.say(prompts.interrupter);
  const start = now();
  const signal = await call.waitFor(
    (event) =>
      event.atMs >= start &&
      (event.kind === "user-speech-started" || (event.kind === "reply-done" && event.cancelled)),
    5000,
  );
  const cancelled = call.events.some(
    (event) => event.kind === "reply-done" && event.cancelled && event.atMs >= start,
  );
  const { endMs: interrupterEnd } = await spoken;
  await call.waitFor(
    (event) => event.kind === "reply-done" && event.atMs >= interrupterEnd,
    REPLY_TIMEOUT,
  );
  await sleep(800);
  return signal === undefined ? undefined : { stopMs: Math.round(signal.atMs - start), cancelled };
}

export async function runLanguage(
  candidate: Candidate,
  language: Language,
  prompts: Prompts,
): Promise<LanguageResult> {
  const dialogue = DIALOGUE[language];
  const call = new Call(await candidate.open(language));
  try {
    await sleep(1500);
    const turns: TurnRecord[] = [];
    for (const [index, audio] of prompts.turns.entries()) {
      turns.push(await turn(call, language, dialogue.turns[index] ?? "", audio));
    }

    await call.session.setContext(dialogue.context);
    const grounded = await turn(call, language, dialogue.contextQuestion, prompts.contextQuestion);
    turns.push(grounded);
    const contextInjection = dialogue.contextStems.some((stem) =>
      grounded.reply.toLowerCase().includes(stem),
    );

    const { endMs } = await call.mic.say(prompts.long);
    const playing = await call.waitFor(
      (event) => event.kind === "reply-audio" && event.atMs >= endMs,
      FIRST_AUDIO_TIMEOUT,
    );
    let overlap = false;
    if (playing !== undefined) {
      await sleep(1000);
      const { endMs: overlapEnd } = await call.mic.say(prompts.backchannel);
      await call.waitFor(
        (event) => event.kind === "reply-done" && event.atMs >= overlapEnd,
        20_000,
      );
      await sleep(800);
      const after = await turn(
        call,
        language,
        dialogue.turns[0] ?? "",
        prompts.turns[0] ?? prompts.long,
      );
      turns.push(after);
      overlap = after.firstAudioMs !== undefined;
    }

    const interruptionStopMs: number[] = [];
    let interruptionsCancelledReply = 0;
    for (let i = 0; i < 3; i += 1) {
      const result = await interruption(call, prompts);
      if (result === undefined) continue;
      interruptionStopMs.push(result.stopMs);
      if (result.cancelled) interruptionsCancelledReply += 1;
    }

    const answered = turns.filter((record) => record.firstAudioMs !== undefined);
    // Very short replies can carry no function words; only replies with a clear language count.
    const judged = answered.filter((record) => replyLanguage(record.reply) !== undefined);
    const inLanguage = judged.filter((record) => replyLanguage(record.reply) === language);
    return {
      language,
      turns,
      interruptionStopMs,
      interruptionsCancelledReply,
      overlap,
      contextInjection,
      languageHeld:
        answered.length === turns.length && inLanguage.length >= 0.8 * Math.max(judged.length, 1),
    };
  } finally {
    await call.close();
  }
}

export interface SoakResult {
  turns: (SoakTurn & { language: Language; reply: string })[];
  /** Turns that got no whole reply. */
  failedTurns: Pick<TurnRecord, "language" | "prompt" | "outcome">[];
  interruptions: number;
  /** Interruptions the engine never signalled; all of them when it cannot be interrupted. */
  missedInterruptions: number;
  reconnects: number;
}

/**
 * One continuous call in the first of `languages`, cycling prompts in all of them, with an
 * interruption every fifth turn.
 */
export async function runSoak(
  candidate: Candidate,
  minutes: number,
  prompts: Record<Language, Prompts>,
  onTurn: (done: number, record: TurnRecord) => void,
  languages: readonly [Language, ...Language[]] = ["en", "it"],
): Promise<SoakResult> {
  const callLanguage = languages[0];
  const cycle = languages.flatMap((language) =>
    prompts[language].turns.map((audio, index) => ({
      language,
      audio,
      text: DIALOGUE[language].turns[index] ?? "",
    })),
  );
  const origin = now();
  const turns: SoakResult["turns"] = [];
  const failedTurns: SoakResult["failedTurns"] = [];
  let interruptions = 0;
  let missedInterruptions = 0;
  let reconnects = 0;
  let call = new Call(await candidate.open(callLanguage));
  let index = 0;
  try {
    await sleep(1500);
    while (now() - origin < minutes * 60_000) {
      if (index % 5 === 4) {
        const result = await interruption(call, prompts[callLanguage]);
        interruptions += 1;
        if (result === undefined) missedInterruptions += 1;
      }
      const next = cycle[index % cycle.length];
      index += 1;
      if (next === undefined) break;
      const atMs = now() - origin;
      const record = await turn(call, next.language, next.text, next.audio);
      onTurn(index, record);
      if (record.firstAudioMs === undefined || record.outcome === "error") {
        failedTurns.push({
          language: record.language,
          prompt: record.prompt,
          outcome: record.outcome,
        });
        if (
          call.events.some((event) => event.kind === "error" && event.message.includes("closed"))
        ) {
          await call.close().catch(() => undefined);
          call = new Call(await candidate.open(callLanguage));
          reconnects += 1;
          await sleep(1500);
        }
      } else {
        turns.push({
          atMs,
          firstAudioMs: record.firstAudioMs,
          language: next.language,
          reply: record.reply.slice(0, 160),
        });
      }
    }
  } finally {
    await call.close();
  }
  return { turns, failedTurns, interruptions, missedInterruptions, reconnects };
}
