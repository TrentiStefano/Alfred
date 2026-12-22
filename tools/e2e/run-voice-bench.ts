// Voice-stack benchmark (#219, #232). Runs the same synthetic Italian and English dialogue against a
// local voice candidate on the reference GPU and writes sanitized evidence with a go/no-go.
//
//   node tools/e2e/run-voice-bench.ts prepare --prompts <dir> [--tts <url>]
//   node tools/e2e/run-voice-bench.ts run --candidate sophon|cascade|alfred --prompts <dir> --out <file.json>
//        [--provider openai-realtime|classic-asr-tts]  (alfred: through the daemon's /voice/realtime)
//        [--soak-minutes 30] [--soak-language en|it]  (default: an English call with prompts in both)
//        [--competing-url http://127.0.0.1:9931/v1 --competing-model <id>]

import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { cpus, hostname, totalmem, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { MIC_RATE, readWav, resample, type Pcm } from "./lib/voice-bench/audio.ts";
import { alfredCandidate, alfredFramesSeen } from "./lib/voice-bench/alfred-candidate.ts";
import { cascadeCandidate } from "./lib/voice-bench/cascade-candidate.ts";
import { makeTempDir, spawnE2eDaemon, type SpawnedDaemon } from "./lib/harness.ts";
import { DIALOGUE, INSTRUCTIONS, replyLanguage } from "./lib/voice-bench/dialogue.ts";
import { protocolSeen, realtimeCandidate } from "./lib/voice-bench/realtime-candidate.ts";
import { competingInference, sampleGpuMemory } from "./lib/voice-bench/resources.ts";
import { sanitizeEvidence } from "./lib/voice-bench/sanitize.ts";
import { runLanguage, runSoak, type Prompts } from "./lib/voice-bench/scenario.ts";
import type { Candidate, Language } from "./lib/voice-bench/session.ts";
import { decideStored, type StoredEvidence } from "./lib/voice-bench/evidence.ts";
import { soakDrift, summarize } from "./lib/voice-bench/stats.ts";
import { OWNER_TARGETS, SPEC_TARGETS, type Decision } from "./lib/voice-bench/verdict.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    candidate: { type: "string" },
    prompts: { type: "string" },
    out: { type: "string" },
    tts: { type: "string", default: "http://127.0.0.1:8080/v1/audio/speech" },
    asr: { type: "string", default: "ws://127.0.0.1:8080/v1/audio/transcriptions/realtime" },
    realtime: { type: "string", default: "ws://127.0.0.1:8000/v1/realtime" },
    "chat-url": { type: "string", default: "http://127.0.0.1:9931/v1" },
    "chat-model": { type: "string", default: "alfred-local" },
    "competing-url": { type: "string" },
    "competing-model": { type: "string", default: "alfred-local" },
    "soak-minutes": { type: "string", default: "30" },
    "soak-language": { type: "string" },
    "endpointing-ms": { type: "string", default: "300" },
    "turn-language": { type: "string" },
    provider: { type: "string", default: "openai-realtime" },
    "realtime-model": { type: "string", default: "sophon-realtime-flash" },
    "realtime-voice": { type: "string", default: "chelsie" },
    note: { type: "string", multiple: true, default: [] },
  },
});

const KEYS = ["long", "interrupter", "backchannel", "contextQuestion"] as const;

function promptTexts(language: Language): [string, string][] {
  const dialogue = DIALOGUE[language];
  return [
    ...dialogue.turns.map((text, index): [string, string] => [`turn${String(index)}`, text]),
    ...KEYS.map((key): [string, string] => [key, dialogue[key]]),
  ];
}

async function prepare(dir: string): Promise<void> {
  for (const language of ["en", "it"] as const) {
    await mkdir(join(dir, language), { recursive: true });
    for (const [name, text] of promptTexts(language)) {
      const response = await fetch(values.tts, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: text, language, response_format: "wav" }),
      });
      if (!response.ok)
        throw new Error(`Synthesis failed for ${language}/${name}: ${String(response.status)}`);
      await writeFile(
        join(dir, language, `${name}.wav`),
        Buffer.from(await response.arrayBuffer()),
      );
      console.log(`prepared ${language}/${name}`);
    }
  }
}

/** Peak amplitude below which synthesized audio counts as quiet (about -36 dBFS). */
const SILENCE = 0.015;

async function loadPrompts(dir: string, language: Language): Promise<Prompts> {
  const load = async (name: string): Promise<Pcm> => {
    const pcm = resample(await readWav(join(dir, language, `${name}.wav`)), MIC_RATE);
    // The microphone streams silence between prompts, so quiet from synthesis is trimmed at both
    // ends: first-audio delays run from the last prompt frame (the end of speech) and barge-in
    // delays from the first (the speech onset), and any quiet there would count as provider latency.
    let first = 0;
    while (first < pcm.samples.length && Math.abs(pcm.samples[first] ?? 0) < SILENCE) first += 1;
    let last = pcm.samples.length - 1;
    while (last > first && Math.abs(pcm.samples[last] ?? 0) < SILENCE) last -= 1;
    return { rate: MIC_RATE, samples: pcm.samples.slice(first, last + 1) };
  };
  return {
    turns: await Promise.all(
      DIALOGUE[language].turns.map((_, index) => load(`turn${String(index)}`)),
    ),
    long: await load("long"),
    interrupter: await load("interrupter"),
    backchannel: await load("backchannel"),
    contextQuestion: await load("contextQuestion"),
  };
}

/** What the test Agent answers: the engines are measured, not an Agent. */
const AGENT_REPLY: Record<Language, string> = {
  en: "Here is what I found for you. It should take about ten minutes, and you have everything you need.",
  it: "Ecco cosa ho trovato per te. Ci vogliono circa dieci minuti e hai già tutto quello che ti serve.",
};

/** The test daemons the alfred candidate talks to, one per language, with the engines set. */
const daemons = new Map<Language, SpawnedDaemon>();

async function testDaemon(language: Language) {
  const daemon = daemons.get(language) ?? (await startTestDaemon(language));
  return {
    origin: `http://127.0.0.1:${String(daemon.port)}`,
    username: "fixture-owner",
    password: "synthetic-password",
  };
}

async function startTestDaemon(language: Language): Promise<SpawnedDaemon> {
  const daemon = await spawnE2eDaemon({
    ALFRED_E2E_AUTO_REPLY: AGENT_REPLY[language],
    ALFRED_E2E_DATA_DIR: makeTempDir("alfred-voice-bench-"),
    ALFRED_OPENAI_REALTIME_VOICE_URL: values.realtime,
    ALFRED_OPENAI_REALTIME_VOICE_MODEL: values["realtime-model"],
    ALFRED_OPENAI_REALTIME_VOICE_VOICE: values["realtime-voice"],
    ALFRED_OPENAI_REALTIME_VOICE_TRANSCRIPTION_URL: values.asr,
    ALFRED_OPENAI_REALTIME_VOICE_SYNTHESIS_URL: values.tts,
    ALFRED_SPEECH_RECOGNITION_URL: values.asr,
    ALFRED_SPEECH_SYNTHESIS_URL: values.tts,
  });
  daemons.set(language, daemon);
  return daemon;
}

function candidateFor(name: string): Candidate {
  if (name === "alfred") {
    return alfredCandidate({
      id: `alfred-${values.provider}`,
      providerId: values.provider,
      daemon: testDaemon,
      settings: {
        protocol: "Alfred /voice/realtime, pcm16 16 kHz in",
        engineUrl: values.provider === "openai-realtime" ? values.realtime : values.asr,
        agent: "the test daemon's scripted Agent, which answers at once",
      },
    });
  }
  if (name === "sophon") {
    return realtimeCandidate({
      id: "sophon-realtime-4b-flash",
      url: values.realtime,
      voice: "chelsie",
      instructions: { it: INSTRUCTIONS.it },
      ...(values["turn-language"] === undefined ? {} : { turnLanguage: values["turn-language"] }),
      settings: {
        protocol: "OpenAI Realtime-compatible WebSocket, pcm_f32le 16 kHz in, pcm16 24 kHz out",
        turnLanguage: values["turn-language"] ?? "the call's language",
      },
    });
  }
  if (name === "cascade") {
    return cascadeCandidate({
      id: "nemo-asr-llama-nemo-tts-cascade",
      recognitionUrl: values.asr,
      synthesisUrl: values.tts,
      chatUrl: values["chat-url"],
      chatModel: values["chat-model"],
      endpointingMs: Number(values["endpointing-ms"]),
      instructions: INSTRUCTIONS,
      settings: { protocol: "NeMo realtime ASR WebSocket + OpenAI chat stream + sentence TTS" },
    });
  }
  throw new Error(`Unknown candidate ${name}; use sophon, cascade or alfred.`);
}

function gpuInfo(): Record<string, string> {
  const line = execFileSync(
    "nvidia-smi",
    ["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"],
    { encoding: "utf8" },
  ).trim();
  const [name = "", memory = "", driver = ""] = line.split(", ");
  return { name, memory, driver };
}

function gpuUsedMiB(): number {
  return Number.parseInt(
    execFileSync("nvidia-smi", ["--query-gpu=memory.used", "--format=csv,noheader,nounits"], {
      encoding: "utf8",
    }),
    10,
  );
}

async function run(): Promise<void> {
  const { candidate: name, prompts: dir, out } = values;
  if (name === undefined || dir === undefined || out === undefined) {
    throw new Error("run needs --candidate, --prompts and --out.");
  }
  const candidate = candidateFor(name);
  const prompts = { en: await loadPrompts(dir, "en"), it: await loadPrompts(dir, "it") };
  const gpuWithStackLoadedMiB = gpuUsedMiB();
  const gpu = sampleGpuMemory();
  const competing =
    values["competing-url"] === undefined
      ? undefined
      : competingInference(values["competing-url"], values["competing-model"]);
  const startedAt = new Date().toISOString();
  try {
    const languages = [];
    for (const language of ["en", "it"] as const) {
      console.log(`conversation checks: ${language}`);
      const result = await runLanguage(candidate, language, prompts[language]);
      for (const record of result.turns) {
        console.log(
          `  ${record.outcome} ${String(record.firstAudioMs ?? "-")} ms  ${record.reply.slice(0, 90)}`,
        );
      }
      languages.push(result);
    }
    const soakMinutes = Number(values["soak-minutes"]);
    console.log(`soak: ${String(soakMinutes)} minutes`);
    const soakLanguage = values["soak-language"];
    if (soakLanguage !== undefined && soakLanguage !== "en" && soakLanguage !== "it") {
      throw new Error("--soak-language is en or it.");
    }
    const soak = await runSoak(
      candidate,
      soakMinutes,
      prompts,
      (done, record) => {
        if (done % 10 === 0)
          console.log(
            `  soak turn ${String(done)}: ${record.outcome} ${String(record.firstAudioMs ?? "-")} ms`,
          );
      },
      soakLanguage === undefined ? ["en", "it"] : [soakLanguage],
    );
    const firstAudioMs = [
      ...languages.flatMap((result) =>
        result.turns.flatMap((t) => (t.firstAudioMs === undefined ? [] : [t.firstAudioMs])),
      ),
      ...soak.turns.map((t) => t.firstAudioMs),
    ];
    const interruptionStopMs = languages.flatMap((result) => result.interruptionStopMs);
    const peakVramMiB = gpu.peakMiB();
    const drift = soakDrift(soak.turns);
    const measured = {
      ticket: name === "alfred" ? 232 : 219,
      startedAt,
      finishedAt: new Date().toISOString(),
      candidate: {
        id: candidate.id,
        implementation: candidate.implementation,
        speechStack: candidate.speechStack,
        settings: candidate.settings,
      },
      notes: values.note,
      host: {
        gpu: gpuInfo(),
        cpu: cpus()[0]?.model ?? "",
        cpuThreads: cpus().length,
        memoryGiB: Math.round(totalmem() / 2 ** 30),
      },
      gpuMemory: {
        withStackLoadedMiB: gpuWithStackLoadedMiB,
        peakMiB: peakVramMiB,
        samples: gpu.samples(),
        competingInference: competing !== undefined,
      },
      competingInference: competing?.stats(),
      firstAudio: summarize(firstAudioMs),
      interruption: summarize(interruptionStopMs),
      languages,
      soak: {
        ...drift,
        callLanguage: soakLanguage ?? "en",
        promptLanguages: soakLanguage === undefined ? ["en", "it"] : [soakLanguage],
        failures: soak.failedTurns.length,
        failedTurns: soak.failedTurns,
        interruptions: soak.interruptions,
        missedInterruptions: soak.missedInterruptions,
        reconnects: soak.reconnects,
        turns: soak.turns.length,
        firstAudio: summarize(soak.turns.map((t) => t.firstAudioMs)),
        samples: soak.turns.map(({ firstAudioMs: ms, language, reply }) => ({
          firstAudioMs: ms,
          language,
          replyLanguage: replyLanguage(reply) ?? "unclear",
          reply,
        })),
        replies: replyQuality([
          ...languages.flatMap((result) => result.turns),
          ...soak.turns.map((t) => ({ language: t.language, reply: t.reply })),
        ]),
      },
      protocolEventsSeen: Object.fromEntries(protocolSeen),
      ...(alfredFramesSeen.size > 0
        ? { alfredFramesSeen: Object.fromEntries(alfredFramesSeen) }
        : {}),
    };
    const decisions = decideStored(measured, PROFILES);
    await writeEvidence(out, { ...measured, decisions });
    printDecisions(decisions);
  } finally {
    gpu.stop();
    await competing?.stop();
    for (const daemon of daemons.values()) await daemon.stopGracefully();
  }
}

const PROFILES = [SPEC_TARGETS, OWNER_TARGETS];

/** Phrases from the harness's own instructions: hearing one means the model read its prompt aloud. */
const INSTRUCTION_ECHOES = [
  "Write only the words",
  "Scrivi solo le parole",
  "Rispondi sempre",
  "Sei Alfred, un",
];

function replyQuality(turns: readonly { language: Language; reply: string }[]) {
  const answered = turns.filter((turn) => turn.reply.length > 0);
  return {
    replies: answered.length,
    inPromptLanguage: answered.filter((turn) => replyLanguage(turn.reply) === turn.language).length,
    instructionEchoes: answered.filter((turn) =>
      INSTRUCTION_ECHOES.some((phrase) => turn.reply.includes(phrase)),
    ).length,
  };
}

async function writeEvidence(out: string, evidence: object): Promise<void> {
  await mkdir(dirname(out), { recursive: true });
  const json = sanitizeEvidence(JSON.stringify(evidence, null, 2), {
    userName: userInfo().username,
    machineName: hostname(),
  });
  await writeFile(out, `${json}\n`);
}

function printDecisions(decisions: Record<string, Decision>): void {
  for (const [profile, decision] of Object.entries(decisions)) {
    console.log(`${profile}: ${decision.decision}`);
    for (const miss of decision.misses) console.log(`  - ${miss}`);
  }
}

/** Re-decides stored evidence files against every target profile, in place. */
async function decide(files: string[]): Promise<void> {
  for (const file of files) {
    const stored = JSON.parse(await readFile(file, "utf8")) as StoredEvidence & object;
    const decisions = decideStored(stored, PROFILES);
    console.log(file);
    printDecisions(decisions);
    await writeEvidence(file, { ...stored, decision: undefined, decisions });
  }
}

const command = positionals[0];
if (command === "prepare") {
  if (values.prompts === undefined) throw new Error("prepare needs --prompts.");
  await prepare(values.prompts);
} else if (command === "run") {
  await run();
} else if (command === "decide") {
  await decide(positionals.slice(1));
} else {
  console.error("Usage: run-voice-bench.ts prepare|run [options]");
  process.exitCode = 2;
}
