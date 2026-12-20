// Public entry point of @alfred/e2e: the end-to-end checks for Slice 1.
// `run-web-e2e.ts` and `run-desktop-smoke.ts` are thin CLI runners over these.
export { runWebE2e } from "./lib/web-e2e.ts";
export { runDesktopSmoke } from "./lib/desktop-smoke.ts";
export { isWebBuildStale } from "./lib/harness.ts";

// Voice-stack benchmark (#219): `run-voice-bench.ts` is the CLI over these.
export { decideStored, verdictInput, type StoredEvidence } from "./lib/voice-bench/evidence.ts";
export { sanitizeEvidence, type HostIdentity } from "./lib/voice-bench/sanitize.ts";
export { soakDrift, summarize } from "./lib/voice-bench/stats.ts";
export {
  OWNER_TARGETS,
  SPEC_TARGETS,
  decideCandidate,
  type CandidateEvidence,
  type Decision,
  type Targets,
} from "./lib/voice-bench/verdict.ts";
