import { describe, expect, it } from "vitest";
import { soakDrift, summarize } from "../index.ts";

const MINUTE = 60_000;

describe("soakDrift", () => {
  it("compares the median delay of the first and last five minutes of a soak", () => {
    const turns = [
      { atMs: 0, firstAudioMs: 400 },
      { atMs: 2 * MINUTE, firstAudioMs: 420 },
      { atMs: 4 * MINUTE, firstAudioMs: 380 },
      { atMs: 15 * MINUTE, firstAudioMs: 9_000 },
      { atMs: 26 * MINUTE, firstAudioMs: 610 },
      { atMs: 28 * MINUTE, firstAudioMs: 650 },
      { atMs: 30 * MINUTE, firstAudioMs: 700 },
    ];
    expect(soakDrift(turns)).toEqual({ minutes: 30, earlyP50Ms: 400, lateP50Ms: 650 });
  });
});

describe("summarize", () => {
  it("reports nearest-rank p50 and p95 with the sample count", () => {
    // Ten samples in shuffled order: rank 5 is 500 ms and rank 10 is 1000 ms.
    const samples = [700, 100, 1000, 300, 500, 200, 900, 400, 800, 600];
    expect(summarize(samples)).toEqual({ count: 10, p50: 500, p95: 1000, max: 1000 });
  });

  it("reports nothing for an empty series instead of inventing a value", () => {
    expect(summarize([])).toEqual({ count: 0, p50: undefined, p95: undefined, max: undefined });
  });
});
