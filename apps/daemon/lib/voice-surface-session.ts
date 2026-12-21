import {
  VoiceSurfaceViewFrameSchema,
  type A2uiSurface,
  type VoiceSpokenLanguage,
} from "@alfred/protocol";
import type { AgentRuntime } from "./agent-runtime.ts";
import {
  projectVisibleSurface,
  referenceNote,
  resolveSpokenReference,
  validateReferenceTarget,
  type ReportedView,
} from "./voice-surface-references.ts";

/** What a spoken turn's reference came to: nothing, a question for the Profile, or a note. */
export type SpokenReferenceOutcome =
  { kind: "none" } | { kind: "clarify"; question: string } | { kind: "resolved"; note: string };

export interface VoiceSurfaceSessionOptions {
  runtime: AgentRuntime;
  threadId: string;
  /** Called when the visible Surface or the Thread's Surfaces changed, to refresh live context. */
  onChange: () => void;
  /** The clock, in milliseconds; tests supply their own. */
  now?: () => number;
}

/** A partial transcript that never became a final is forgotten after this long. */
const SPEECH_VIEW_TTL_MS = 20_000;
/** The most notes held for requests not yet submitted. */
const MAX_PENDING_NOTES = 32;

/**
 * The call's picture of what its device shows. The view is local to this call and device: it lives
 * only in memory, is never written to the Thread or a Surface and so never overwrites another
 * device's view choices. The Thread's durable Surfaces are the other half, kept up to date from
 * the Thread's own changes.
 */
export function createVoiceSurfaceSession(options: VoiceSurfaceSessionOptions) {
  const { runtime, threadId, onChange } = options;
  const now = options.now ?? Date.now;
  const surfaces = new Map<string, A2uiSurface>();
  let current: ReportedView | undefined;
  let lastSeq = -1;
  /** The view when the Profile began speaking; undefined while no speech is under way. */
  let atSpeech: { view: ReportedView | undefined; at: number } | undefined;

  return {
    /** Takes a `surface_view` frame from the device; returns whether it replaced the view. */
    report(raw: unknown): boolean {
      const parsed = VoiceSurfaceViewFrameSchema.safeParse(raw);
      if (!parsed.success || parsed.data.seq <= lastSeq) return false;
      lastSeq = parsed.data.seq;
      current = { shown: parsed.data.shown };
      onChange();
      return true;
    },

    /** The Profile began speaking: what is on screen now is what they are talking about. */
    speechStarted(): void {
      // A partial that never reached a final (barge-in, silence) must not pin a later turn.
      if (atSpeech !== undefined && now() - atSpeech.at > SPEECH_VIEW_TTL_MS) atSpeech = undefined;
      atSpeech ??= { view: current, at: now() };
    },

    /** Speech ended without a routed turn, or was not about the Surface: forget where it began. */
    speechEnded(): void {
      atSpeech = undefined;
    },

    /** Reads the Thread's durable Surfaces, keeping the latest of each. */
    async refresh(): Promise<void> {
      const snapshot = await runtime.getSnapshot(threadId);
      for (const message of snapshot.messages) {
        if (message.surface !== undefined) surfaces.set(message.surface.surfaceId, message.surface);
      }
    },

    /** Applies a Surface the Thread just rendered or updated. */
    apply(surface: A2uiSurface): void {
      surfaces.set(surface.surfaceId, surface);
      onChange();
    },

    /**
     * Matches a spoken turn to what the device showed when the Profile began speaking, then checks
     * that target still holds now, before anything is submitted.
     */
    resolveTurn(transcript: string, language: VoiceSpokenLanguage): SpokenReferenceOutcome {
      const fresh = atSpeech !== undefined && now() - atSpeech.at <= SPEECH_VIEW_TTL_MS;
      // No view before speech began: the one reported since is the best there is.
      const spokenView = (fresh ? atSpeech?.view : undefined) ?? current;
      atSpeech = undefined;
      const resolution = resolveSpokenReference({
        transcript,
        language,
        view: spokenView,
        surfaces,
      });
      if (resolution.kind === "none") return { kind: "none" };
      if (resolution.kind === "clarify") return { kind: "clarify", question: resolution.question };
      const check = validateReferenceTarget(resolution.target, current, surfaces, language);
      return check.ok
        ? { kind: "resolved", note: referenceNote(resolution.target) }
        : { kind: "clarify", question: check.question };
    },

    /** What this device shows now, for the voice model's live context. */
    contextSummary(): string | undefined {
      return projectVisibleSurface(current, surfaces);
    },
  };
}

export type VoiceSurfaceSession = ReturnType<typeof createVoiceSurfaceSession>;

/**
 * Wraps a runtime so a request submitted with a note registered for its request id carries that
 * note to the Agent. The Thread still shows only what the Profile said.
 */
export function withRequestNotes(runtime: AgentRuntime, notes: Map<string, string>) {
  return {
    ...runtime,
    submit: (input: Parameters<AgentRuntime["submit"]>[0]) => {
      const contextNote = notes.get(input.requestId);
      notes.delete(input.requestId);
      return runtime.submit(contextNote === undefined ? input : { ...input, contextNote });
    },
  } satisfies AgentRuntime;
}

/** Keeps a note for the request about to be submitted, dropping the oldest beyond a small bound. */
export function rememberRequestNote(
  notes: Map<string, string>,
  requestId: string,
  note: string,
): void {
  notes.set(requestId, note);
  while (notes.size > MAX_PENDING_NOTES) {
    const oldest = notes.keys().next();
    if (oldest.done === true) break;
    notes.delete(oldest.value);
  }
}
