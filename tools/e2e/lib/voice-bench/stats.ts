// Latency summaries for the voice-stack benchmark. Nearest-rank percentiles, so every
// reported value is a delay that was actually observed.

export interface Summary {
  count: number;
  p50: number | undefined;
  p95: number | undefined;
  max: number | undefined;
}

function nearestRank(sorted: readonly number[], percentile: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length));
  return sorted[rank - 1];
}

export interface SoakTurn {
  /** When the turn started, relative to any fixed origin. */
  atMs: number;
  firstAudioMs: number;
}

export interface Drift {
  minutes: number;
  earlyP50Ms: number | undefined;
  lateP50Ms: number | undefined;
}

const WINDOW_MS = 5 * 60_000;

/** Median first-audio delay in the first and last five minutes, to expose progressive degradation. */
export function soakDrift(turns: readonly SoakTurn[]): Drift {
  const times = turns.map((turn) => turn.atMs);
  const start = Math.min(...times);
  const end = Math.max(...times);
  const median = (inWindow: (atMs: number) => boolean) =>
    summarize(turns.filter((turn) => inWindow(turn.atMs)).map((turn) => turn.firstAudioMs)).p50;
  return {
    minutes: turns.length === 0 ? 0 : Math.round((end - start) / 60_000),
    earlyP50Ms: median((atMs) => atMs < start + WINDOW_MS),
    lateP50Ms: median((atMs) => atMs > end - WINDOW_MS),
  };
}

export function summarize(samples: readonly number[]): Summary {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: nearestRank(sorted, 50),
    p95: nearestRank(sorted, 95),
    max: sorted.at(-1),
  };
}
