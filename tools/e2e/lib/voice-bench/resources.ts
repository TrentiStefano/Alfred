// Resource probes for the voice-stack benchmark: whole-GPU memory sampling and a competing
// inference workload that stands in for the Thread's Agent working while the Profile talks.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface GpuSampler {
  /** Peak GPU memory in use (MiB) across all processes since start, desktop included. */
  peakMiB(): number | undefined;
  samples(): number;
  stop(): void;
}

export function sampleGpuMemory(intervalMs = 250): GpuSampler {
  let peak: number | undefined;
  let count = 0;
  const child = spawn(
    "nvidia-smi",
    ["--query-gpu=memory.used", "--format=csv,noheader,nounits", `-lms`, String(intervalMs)],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  createInterface({ input: child.stdout }).on("line", (line) => {
    const value = Number.parseInt(line.trim(), 10);
    if (Number.isNaN(value)) return;
    count += 1;
    peak = peak === undefined ? value : Math.max(peak, value);
  });
  return {
    peakMiB: () => peak,
    samples: () => count,
    stop: () => child.kill(),
  };
}

export interface CompetingLoad {
  stats(): { requests: number; failures: number; tokens: number; seconds: number };
  stop(): Promise<void>;
}

const AGENT_TASK =
  "Write a detailed, numbered checklist for preparing a small apartment for a week-long trip: " +
  "appliances, plants, mail, security, groceries and packing. Use at least 25 items.";

/** Keeps one long generation in flight against an OpenAI-compatible endpoint until stopped. */
export function competingInference(url: string, model: string): CompetingLoad {
  const state = { running: true };
  let requests = 0;
  let failures = 0;
  let tokens = 0;
  const started = performance.now();
  const loop = (async () => {
    while (state.running) {
      requests += 1;
      try {
        const response = await fetch(`${url}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: AGENT_TASK }],
            max_tokens: 512,
            chat_template_kwargs: { enable_thinking: false },
          }),
        });
        const body = (await response.json()) as { usage?: { completion_tokens?: number } };
        if (!response.ok) failures += 1;
        tokens += body.usage?.completion_tokens ?? 0;
      } catch {
        failures += 1;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  })();
  return {
    stats: () => ({ requests, failures, tokens, seconds: (performance.now() - started) / 1000 }),
    async stop() {
      state.running = false;
      await loop;
    },
  };
}
