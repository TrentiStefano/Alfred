import { describe, expect, it } from "vitest";
import { OWNER_TARGETS, SPEC_TARGETS, decideStored, type StoredEvidence } from "../index.ts";

function stored(): StoredEvidence {
  const checks = (language: "en" | "it", ms: number) => ({
    language,
    turns: [{ firstAudioMs: ms }, { firstAudioMs: ms }, { firstAudioMs: undefined }],
    interruptionStopMs: [200, 220],
    overlap: true,
    contextInjection: true,
    languageHeld: true,
  });
  return {
    candidate: { id: "example-duplex", implementation: "real", speechStack: "complete" },
    gpuMemory: { peakMiB: 14_800, competingInference: false },
    languages: [checks("en", 1200), checks("it", 1300)],
    soak: {
      minutes: 30,
      earlyP50Ms: 1200,
      lateP50Ms: 1250,
      failures: 0,
      samples: [
        { firstAudioMs: 2100, language: "it" },
        { firstAudioMs: 2200, language: "it" },
        { firstAudioMs: 2300, language: "it" },
      ],
    },
  };
}

describe("decideStored", () => {
  it("re-decides one stored run against every target profile, counting soak turns per language", () => {
    expect(decideStored(stored(), [SPEC_TARGETS, OWNER_TARGETS])).toEqual({
      [SPEC_TARGETS.name]: {
        decision: "no-go",
        misses: [
          "Median first audio is 1300 ms; the target is at most 700 ms.",
          "Median first audio in English is 1200 ms; the target is at most 700 ms.",
          "Median first audio in Italian is 2100 ms; the target is at most 700 ms.",
          "Peak GPU memory was measured without competing inference; the target requires it.",
          "Median stop after interruption is 200 ms; the target is at most 150 ms.",
        ],
      },
      [OWNER_TARGETS.name]: {
        decision: "no-go",
        misses: ["Median first audio in Italian is 2100 ms; the target is at most 1500 ms."],
      },
    });
  });
});
