import { describe, expect, it } from "vitest";
import { OWNER_TARGETS, decideCandidate, type CandidateEvidence } from "../index.ts";

/** Evidence that meets every #218 release target on the reference host. */
function passing(): CandidateEvidence {
  return {
    candidate: "example-duplex",
    implementation: "real",
    speechStack: "complete",
    peakVramMiB: 12_000,
    competingInference: true,
    firstAudioMs: [400, 450, 500, 520, 610],
    firstAudioByLanguage: { en: [400, 450, 500], it: [500, 520, 610] },
    interruptionStopMs: [60, 80, 90, 120],
    languages: { it: true, en: true },
    overlap: true,
    contextInjection: true,
    soak: { minutes: 30, earlyP50Ms: 480, lateP50Ms: 500, failures: 0 },
  };
}

describe("decideCandidate", () => {
  it("qualifies a complete real speech stack that meets every target", () => {
    expect(decideCandidate(passing())).toEqual({ decision: "go", misses: [] });
  });

  it("never qualifies a mock, whatever it measured", () => {
    const result = decideCandidate({ ...passing(), implementation: "fake" });
    expect(result.decision).toBe("no-go");
    expect(result.misses).toContain("A mock provider cannot qualify.");
  });

  it("never qualifies a text-only quantization as a speech stack", () => {
    const result = decideCandidate({ ...passing(), speechStack: "text-only" });
    expect(result).toEqual({
      decision: "no-go",
      misses: ["A text-only model cannot listen or speak."],
    });
  });

  it("reports a median first-audio delay over the 700 ms target", () => {
    const result = decideCandidate({ ...passing(), firstAudioMs: [600, 900, 950] });
    expect(result).toEqual({
      decision: "no-go",
      misses: ["Median first audio is 900 ms; the target is at most 700 ms."],
    });
  });

  it("reports peak GPU memory over 14 GB, including the competing workload", () => {
    expect(decideCandidate({ ...passing(), peakVramMiB: 15_100 }).misses).toEqual([
      "Peak GPU memory is 15100 MiB with competing inference; the target is at most 14336 MiB.",
    ]);
  });

  it("refuses to qualify a candidate whose GPU memory was never measured", () => {
    expect(decideCandidate({ ...passing(), peakVramMiB: undefined }).misses).toEqual([
      "Peak GPU memory was not measured.",
    ]);
  });

  it("requires a full 30-minute soak", () => {
    const soak = { minutes: 12, earlyP50Ms: 480, lateP50Ms: 490, failures: 0 };
    expect(decideCandidate({ ...passing(), soak }).misses).toEqual([
      "The soak lasted 12 minutes; the target is 30 minutes of continuous conversation.",
    ]);
  });

  it("reports progressive degradation when late turns are over 25% slower", () => {
    const soak = { minutes: 30, earlyP50Ms: 400, lateP50Ms: 520, failures: 0 };
    expect(decideCandidate({ ...passing(), soak }).misses).toEqual([
      "Median first audio degraded from 400 ms to 520 ms over the soak.",
    ]);
  });

  it("reports turns that failed during the soak", () => {
    const soak = { minutes: 30, earlyP50Ms: 400, lateP50Ms: 410, failures: 3 };
    expect(decideCandidate({ ...passing(), soak }).misses).toEqual([
      "3 turns failed during the soak.",
    ]);
  });

  it("reports a provider that keeps speaking for over 150 ms after barge-in", () => {
    expect(decideCandidate({ ...passing(), interruptionStopMs: [90, 240, 260] }).misses).toEqual([
      "Median stop after interruption is 240 ms; the target is at most 150 ms.",
    ]);
  });

  it("requires the #218 memory figure to include competing inference", () => {
    expect(decideCandidate({ ...passing(), competingInference: false }).misses).toEqual([
      "Peak GPU memory was measured without competing inference; the target requires it.",
    ]);
  });

  describe("with the Owner's relaxed targets", () => {
    it("qualifies a hosted-Agent setup without local competing inference under 15 GB", () => {
      const evidence = {
        ...passing(),
        competingInference: false,
        peakVramMiB: 14_600,
        firstAudioMs: [1100, 1250, 1400],
        firstAudioByLanguage: { en: [1100, 1250], it: [1300, 1400] },
        interruptionStopMs: [170, 230, 290],
      };
      expect(decideCandidate(evidence, OWNER_TARGETS)).toEqual({ decision: "go", misses: [] });
    });

    it("checks each language's median, so a slow language cannot hide behind a fast one", () => {
      const evidence = {
        ...passing(),
        competingInference: false,
        firstAudioMs: [1000, 1100, 1200, 2000, 2050],
        firstAudioByLanguage: { en: [1000, 1100, 1200], it: [2000, 2050, 2100] },
      };
      expect(decideCandidate(evidence, OWNER_TARGETS).misses).toEqual([
        "Median first audio in Italian is 2050 ms; the target is at most 1500 ms.",
      ]);
    });
  });

  it("lists each conversational capability the candidate failed", () => {
    const result = decideCandidate({
      ...passing(),
      languages: { it: false, en: true },
      overlap: false,
      contextInjection: false,
    });
    expect(result.misses).toEqual([
      "Continuous Italian conversation failed.",
      "Overlapping speech failed.",
      "Context injection failed.",
    ]);
  });
});
