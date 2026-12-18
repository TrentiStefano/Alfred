// Go/no-go decision for one local voice-stack candidate against a set of release targets.

import type { Language } from "./session.ts";
import { summarize, type Drift } from "./stats.ts";

export interface Targets {
  name: string;
  firstAudioP50Ms: number;
  /** Barge-in onset to the provider signalling it heard the interruption. */
  interruptionStopP50Ms: number;
  peakVramMiB: number;
  /** Whether the memory figure must include a competing local inference workload. */
  requireCompetingInference: boolean;
  soakMinutes: number;
  /** "Without progressive degradation": the last five minutes at most this much slower than the first. */
  soakDriftRatio: number;
}

/** Proposed release targets from the full-duplex Voice mode spec (#218), on the reference host. */
export const SPEC_TARGETS: Targets = {
  name: "#218 proposed release targets",
  firstAudioP50Ms: 700,
  interruptionStopP50Ms: 150,
  /** 14 GB on the 16 GB host, including concurrent workloads. */
  peakVramMiB: 14 * 1024,
  requireCompetingInference: true,
  soakMinutes: 30,
  soakDriftRatio: 1.25,
};

/**
 * The Owner's relaxed targets for ticket 219 (decided 2026-12-18): latency the Owner judged usable,
 * and a hosted Agent, so no local Agent model shares the GPU with the voice stack.
 */
export const OWNER_TARGETS: Targets = {
  name: "Owner targets for a hosted Agent (2026-12-18)",
  firstAudioP50Ms: 1500,
  interruptionStopP50Ms: 300,
  peakVramMiB: 15 * 1024,
  requireCompetingInference: false,
  soakMinutes: 30,
  soakDriftRatio: 1.25,
};

const LANGUAGE_NAMES: Record<Language, string> = { en: "English", it: "Italian" };

/** Everything the benchmark measured for one candidate on the reference host. */
export interface CandidateEvidence {
  candidate: string;
  /** A fake provider is useful in CI but cannot prove hardware compatibility. */
  implementation: "real" | "fake";
  /** A text-only quantization cannot listen or speak. */
  speechStack: "complete" | "text-only";
  /** Peak whole-GPU memory during the run. */
  peakVramMiB: number | undefined;
  /** Whether a competing local inference workload ran throughout. */
  competingInference: boolean;
  /** End of user speech to first conversational audio, one sample per turn. */
  firstAudioMs: readonly number[];
  /** The same delays split by the turn's language. */
  firstAudioByLanguage: Partial<Record<Language, readonly number[]>>;
  /** Barge-in onset to the provider signalling it, one sample per interruption. */
  interruptionStopMs: readonly number[];
  languages: Record<Language, boolean>;
  overlap: boolean;
  contextInjection: boolean;
  soak: Soak | undefined;
}

export interface Soak extends Drift {
  /** Turns that errored, timed out or lost the session. */
  failures: number;
}

export interface Decision {
  decision: "go" | "no-go";
  /** Each target the candidate missed, in plain words. Empty for "go". */
  misses: string[];
}

function soakMisses(soak: Soak | undefined, targets: Targets): string[] {
  if (soak === undefined) return ["No soak was run."];
  const misses: string[] = [];
  if (soak.minutes < targets.soakMinutes) {
    misses.push(
      `The soak lasted ${String(soak.minutes)} minutes; ` +
        `the target is ${String(targets.soakMinutes)} minutes of continuous conversation.`,
    );
  }
  const { earlyP50Ms: early, lateP50Ms: late } = soak;
  if (early === undefined || late === undefined) {
    misses.push("The soak has no turns at its start or end.");
  } else if (late > early * targets.soakDriftRatio) {
    misses.push(
      `Median first audio degraded from ${String(early)} ms to ${String(late)} ms over the soak.`,
    );
  }
  if (soak.failures > 0) misses.push(`${String(soak.failures)} turns failed during the soak.`);
  return misses;
}

function firstAudioMisses(evidence: CandidateEvidence, targets: Targets): string[] {
  const limit = `the target is at most ${String(targets.firstAudioP50Ms)} ms.`;
  const overall = summarize(evidence.firstAudioMs).p50;
  if (overall === undefined) return ["First audio was not measured."];
  const misses =
    overall > targets.firstAudioP50Ms
      ? [`Median first audio is ${String(overall)} ms; ${limit}`]
      : [];
  for (const language of ["en", "it"] as const) {
    const median = summarize(evidence.firstAudioByLanguage[language] ?? []).p50;
    if (median !== undefined && median > targets.firstAudioP50Ms) {
      misses.push(
        `Median first audio in ${LANGUAGE_NAMES[language]} is ${String(median)} ms; ${limit}`,
      );
    }
  }
  return misses;
}

function memoryMisses(evidence: CandidateEvidence, targets: Targets): string[] {
  if (evidence.peakVramMiB === undefined) return ["Peak GPU memory was not measured."];
  if (targets.requireCompetingInference && !evidence.competingInference) {
    return ["Peak GPU memory was measured without competing inference; the target requires it."];
  }
  if (evidence.peakVramMiB <= targets.peakVramMiB) return [];
  const load = evidence.competingInference ? "with" : "without";
  return [
    `Peak GPU memory is ${String(evidence.peakVramMiB)} MiB ${load} competing inference; ` +
      `the target is at most ${String(targets.peakVramMiB)} MiB.`,
  ];
}

export function decideCandidate(
  evidence: CandidateEvidence,
  targets: Targets = SPEC_TARGETS,
): Decision {
  const misses: string[] = [];
  if (evidence.implementation === "fake") misses.push("A mock provider cannot qualify.");
  if (evidence.speechStack === "text-only") {
    misses.push("A text-only model cannot listen or speak.");
  }
  misses.push(...firstAudioMisses(evidence, targets), ...memoryMisses(evidence, targets));
  const stop = summarize(evidence.interruptionStopMs).p50;
  if (stop === undefined) misses.push("Interruption was not measured.");
  else if (stop > targets.interruptionStopP50Ms) {
    misses.push(
      `Median stop after interruption is ${String(stop)} ms; ` +
        `the target is at most ${String(targets.interruptionStopP50Ms)} ms.`,
    );
  }
  if (!evidence.languages.it) misses.push("Continuous Italian conversation failed.");
  if (!evidence.languages.en) misses.push("Continuous English conversation failed.");
  if (!evidence.overlap) misses.push("Overlapping speech failed.");
  if (!evidence.contextInjection) misses.push("Context injection failed.");
  misses.push(...soakMisses(evidence.soak, targets));
  return { decision: misses.length === 0 ? "go" : "no-go", misses };
}
