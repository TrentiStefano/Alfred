// Turns a stored evidence file back into verdict inputs, so any published run can be re-decided
// against a different set of targets without being measured again.

import type { Language } from "./session.ts";
import { decideCandidate, type CandidateEvidence, type Decision, type Targets } from "./verdict.ts";

/** The parts of an evidence file the verdict reads. Older files lack soak samples. */
export interface StoredEvidence {
  candidate: { id: string; implementation: "real" | "fake"; speechStack: "complete" | "text-only" };
  gpuMemory: { peakMiB?: number | undefined; competingInference: boolean };
  languages: {
    language: Language;
    turns: { firstAudioMs?: number | undefined }[];
    interruptionStopMs: number[];
    overlap: boolean;
    contextInjection: boolean;
    languageHeld: boolean;
  }[];
  soak: {
    minutes: number;
    earlyP50Ms?: number | undefined;
    lateP50Ms?: number | undefined;
    failures: number;
    samples?: { firstAudioMs: number; language: Language }[];
  };
}

export function verdictInput(stored: StoredEvidence): CandidateEvidence {
  // Per-language medians come only from each language's own call. The soak is one call with one
  // turn-taking setting, so its turns count toward the overall median and the drift only.
  const byLanguage: Record<Language, number[]> = { en: [], it: [] };
  for (const result of stored.languages) {
    for (const turn of result.turns) {
      if (turn.firstAudioMs !== undefined) byLanguage[result.language].push(turn.firstAudioMs);
    }
  }
  const soakMs = (stored.soak.samples ?? []).map((sample) => sample.firstAudioMs);
  const held = (language: Language) =>
    stored.languages.find((result) => result.language === language)?.languageHeld ?? false;
  return {
    candidate: stored.candidate.id,
    implementation: stored.candidate.implementation,
    speechStack: stored.candidate.speechStack,
    peakVramMiB: stored.gpuMemory.peakMiB,
    competingInference: stored.gpuMemory.competingInference,
    firstAudioMs: [...byLanguage.en, ...byLanguage.it, ...soakMs],
    firstAudioByLanguage: byLanguage,
    interruptionStopMs: stored.languages.flatMap((result) => result.interruptionStopMs),
    languages: { en: held("en"), it: held("it") },
    overlap: stored.languages.every((result) => result.overlap),
    contextInjection: stored.languages.every((result) => result.contextInjection),
    soak: {
      minutes: stored.soak.minutes,
      earlyP50Ms: stored.soak.earlyP50Ms,
      lateP50Ms: stored.soak.lateP50Ms,
      failures: stored.soak.failures,
    },
  };
}

export function decideStored(
  stored: StoredEvidence,
  profiles: readonly Targets[],
): Record<string, Decision> {
  const input = verdictInput(stored);
  return Object.fromEntries(
    profiles.map((targets) => [targets.name, decideCandidate(input, targets)]),
  );
}
