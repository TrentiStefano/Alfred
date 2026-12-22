import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionTokenSchema,
  VoiceLanguageSchema,
  VoicePlaybackAckSchema,
  VoiceProviderIdSchema,
  VoiceSafetyStopReasonSchema,
  type NormalizedVoiceEvent,
  type VoiceLanguage,
  type VoiceSpokenLanguage,
} from "@alfred/protocol";
import type { ProfileAccess } from "./profiles.ts";
import {
  createVoiceDuplexController,
  negotiateDuplexStream,
  type VoiceDuplexControllerOptions,
} from "./voice-duplex-stream.ts";
import { buildVoiceThreadContext } from "./voice-thread-context.ts";
import { createVoiceTurnLedger } from "./voice-turn-ledger.ts";
import { createVoiceAgentWork, type VoiceAgentWork } from "./voice-agent-work.ts";
import {
  createVoiceSurfaceSession,
  rememberRequestNote,
  withRequestNotes,
  type VoiceSurfaceSession,
} from "./voice-surface-session.ts";
import {
  createControlTextFilter,
  removeControlText,
  routeSpokenTurn,
  stripControlText,
} from "./voice-work-router.ts";
import { ROUTED_CANCEL_REASON, createReplyGate } from "./voice-reply-gate.ts";
import { createRealtimeDecision, type RealtimeDecision } from "./voice-realtime-approval.ts";
import type { VoiceApprovalController } from "./voice-approval.ts";
import { classifySpokenControl, type SpokenControl } from "./voice-spoken-control.ts";
import {
  UnsupportedCapabilityError,
  resolveSpokenLanguage,
  type VoiceContextUpdate,
  type VoiceProviderSession,
} from "./voice-provider.ts";
import { VoiceProviderStateError, type VoiceProviderRegistry } from "./voice-providers.ts";

const START_TIMEOUT_MS = 5000;
/** How long a result waits for the voice model to start answering small talk before it is said. */
const REPLY_START_GRACE_MS = 1500;

/** Controls that still act while a spoken decision is open; other words go to the decision. */
const DECISION_CONTROLS = new Set<SpokenControl["kind"]>([
  "stop_playback",
  "end_call",
  "cancel",
  "nothing_to_cancel",
]);

const ALLOWED_START_KEYS = new Set([
  "type",
  "token",
  "providerId",
  "threadId",
  "language",
  "instructions",
  "sampleRateHz",
  "frameMs",
  "clientAec",
  "jitterBufferMs",
]);

function parseRealtimeStart(raw: Record<string, unknown>):
  | {
      token: string;
      providerId?: string;
      threadId?: string;
      language: VoiceLanguage;
      instructions?: string;
      sampleRateHz?: number;
      frameMs?: number;
      clientAec?: boolean;
      jitterBufferMs?: number;
    }
  | undefined {
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_START_KEYS.has(key)) return undefined;
  }
  if (raw.type !== "start") return undefined;
  const token = ProfileSessionTokenSchema.safeParse(raw.token);
  if (!token.success) return undefined;
  const language = VoiceLanguageSchema.safeParse(raw.language ?? "auto");
  if (!language.success) return undefined;
  const providerId =
    raw.providerId === undefined ? undefined : VoiceProviderIdSchema.safeParse(raw.providerId);
  if (providerId !== undefined && !providerId.success) return undefined;
  if (
    raw.threadId !== undefined &&
    (typeof raw.threadId !== "string" || raw.threadId.length === 0 || raw.threadId.length > 200)
  ) {
    return undefined;
  }
  if (
    raw.instructions !== undefined &&
    (typeof raw.instructions !== "string" || raw.instructions.length > 4000)
  ) {
    return undefined;
  }
  const sampleRateHz =
    typeof raw.sampleRateHz === "number" && Number.isFinite(raw.sampleRateHz)
      ? raw.sampleRateHz
      : undefined;
  const frameMs =
    typeof raw.frameMs === "number" && Number.isFinite(raw.frameMs) ? raw.frameMs : undefined;
  const clientAec = typeof raw.clientAec === "boolean" ? raw.clientAec : undefined;
  const jitterBufferMs =
    typeof raw.jitterBufferMs === "number" && Number.isFinite(raw.jitterBufferMs)
      ? raw.jitterBufferMs
      : undefined;
  return {
    token: token.data,
    language: language.data,
    ...(providerId?.success ? { providerId: providerId.data } : {}),
    ...(typeof raw.threadId === "string" ? { threadId: raw.threadId } : {}),
    ...(typeof raw.instructions === "string" ? { instructions: raw.instructions } : {}),
    ...(sampleRateHz === undefined ? {} : { sampleRateHz }),
    ...(frameMs === undefined ? {} : { frameMs }),
    ...(clientAec === undefined ? {} : { clientAec }),
    ...(jitterBufferMs === undefined ? {} : { jitterBufferMs }),
  };
}

function parseRawObject(data: RawData): Record<string, unknown> | undefined {
  const bytes = Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
  const parsed: unknown = JSON.parse(bytes.toString("utf8"));
  return typeof parsed === "object" && parsed !== null
    ? (parsed as Record<string, unknown>)
    : undefined;
}

/**
 * Authenticated WebSocket bridge (`/voice/realtime`) owning one pinned realtime voice
 * provider session per call. Enforces Thread read-only restrictions, host-only endpoints,
 * mid-call failure cleanup (no buffered audio replay), and capability explanations.
 */
export function createVoiceRealtimeEndpoint(
  registry: VoiceProviderRegistry,
  profiles: ProfileAccess,
  /** Spoken Approvals, shared with classic Voice mode; absent: Approvals are decided on screen. */
  voiceApproval?: VoiceApprovalController,
) {
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024,
  });
  let callCounter = 0;

  server.on("connection", (client: WebSocket) => {
    const callId = `rt-${String(Date.now())}-${String(++callCounter)}`;
    let phase: "authenticate" | "active" | "closed" = "authenticate";
    let session: VoiceProviderSession | undefined;
    let duplex: ReturnType<typeof createVoiceDuplexController> | undefined;
    let ledger: ReturnType<typeof createVoiceTurnLedger> | undefined;
    let work: VoiceAgentWork | undefined;
    let replyGate: ReturnType<typeof createReplyGate> | undefined;
    let captureStopped: (() => void) | undefined;
    let surfaceSession: VoiceSurfaceSession | undefined;
    let spokenDecision: RealtimeDecision | undefined;
    let unsubscribeSession: (() => void) | undefined;
    let unsubscribeThread: (() => void) | undefined;
    let unsubscribeRules: (() => void) | undefined;
    let sessionMonitor: NodeJS.Timeout | undefined;
    let accessToken = "";

    const send = (payload: Record<string, unknown>) => {
      if (client.readyState === client.OPEN) client.send(JSON.stringify(payload));
    };

    const timer = setTimeout(() => {
      if (phase === "authenticate") {
        fail("unauthorized", "Voice connection timed out.", false);
      }
    }, START_TIMEOUT_MS);
    timer.unref();

    const cleanup = async (code = 1000, reason = "closed") => {
      if (phase === "closed") return;
      phase = "closed";
      clearTimeout(timer);
      if (sessionMonitor !== undefined) clearInterval(sessionMonitor);
      unsubscribeSession?.();
      unsubscribeThread?.();
      unsubscribeRules?.();
      unsubscribeSession = undefined;
      unsubscribeThread = undefined;
      unsubscribeRules = undefined;
      spokenDecision?.close();
      spokenDecision = undefined;
      const activeWork = work;
      work = undefined;
      // Admitted work stays in the Thread; only its delivery to this call stops.
      await activeWork?.close().catch(() => undefined);
      const activeLedger = ledger;
      ledger = undefined;
      if (activeLedger !== undefined) {
        await activeLedger.flushPendingOnClose().catch(() => undefined);
      }
      duplex?.close();
      duplex = undefined;
      registry.releaseCall(callId);
      const active = session;
      session = undefined;
      if (active !== undefined) await active.close(reason).catch(() => undefined);
      if (client.readyState === client.OPEN || client.readyState === client.CONNECTING) {
        client.close(code, reason.slice(0, 60));
      }
    };

    const fail = (
      code:
        | "unauthorized"
        | "unset"
        | "unavailable"
        | "protocol_error"
        | "unsupported_capability"
        | "session_closed",
      message: string,
      retryable: boolean,
      extra: Record<string, unknown> = {},
    ) => {
      const fb = registry.fallback();
      send({
        type: "error",
        code,
        message,
        retryable,
        fallbackAvailable: fb !== undefined,
        fallbackProviderId: fb?.id ?? null,
        ...extra,
      });
      void cleanup(1000, code);
    };

    async function handleStart(raw: Record<string, unknown>) {
      const start = parseRealtimeStart(raw);
      if (start === undefined) {
        fail("protocol_error", "Invalid realtime voice handshake.", false);
        return;
      }
      const account = profiles.store.authenticate(start.token);
      if (account === undefined || account.temporary !== 0) {
        fail("unauthorized", "Sign in to use Voice mode.", false);
        return;
      }
      const targetThreadId = start.threadId ?? DEFAULT_MAIN_THREAD_ID;
      const resolvedThread = profiles.agentOfThread(account.id, targetThreadId);
      const isTrigger =
        resolvedThread?.trigger === true ||
        profiles.store.triggers.byThread(account.id, targetThreadId) !== undefined;
      const isDelegated =
        resolvedThread?.delegatedFrom !== undefined || targetThreadId.startsWith("delegated:");
      if (isTrigger || isDelegated) {
        fail(
          "unauthorized",
          "Trigger and Delegated Threads are read-only; Voice mode is disabled here.",
          false,
        );
        return;
      }
      if (targetThreadId !== DEFAULT_MAIN_THREAD_ID && resolvedThread === undefined) {
        fail("unauthorized", `Unknown Thread "${targetThreadId}".`, false);
        return;
      }
      accessToken = start.token;
      const agentId = resolvedThread?.agent.id ?? "main";
      const agentName = resolvedThread?.agent.name ?? "Alfred";

      let adapter;
      try {
        adapter = registry.pinCall(callId, start.providerId);
      } catch (error) {
        if (error instanceof VoiceProviderStateError) {
          fail(
            error.code === "unset" ? "unset" : "unavailable",
            error.message,
            error.fallbackProviderId !== null,
          );
          return;
        }
        throw error;
      }

      try {
        const seeded = await buildVoiceThreadContext({
          profiles,
          profileId: account.id,
          threadId: targetThreadId,
          language: start.language,
          ...(start.instructions === undefined ? {} : { extraInstructions: start.instructions }),
        });
        let lastContextDigest = seeded.digest;
        const runtime = await profiles.runtimeFor(account.id, agentId);
        const activeLedger = createVoiceTurnLedger({
          runtime,
          threadId: targetThreadId,
          callId,
        });
        ledger = activeLedger;

        const opened = await adapter.openSession({
          sessionId: callId,
          language: start.language,
          agentId,
          agentName: seeded.context.agentName || agentName,
          ...(seeded.context.instructions === undefined
            ? {}
            : { instructions: seeded.context.instructions }),
        });
        if (phase === "closed") {
          await opened.close("client_disconnected");
          return;
        }
        clearTimeout(timer);
        session = opened;
        phase = "active";

        if (opened.capabilities().contextRefresh) {
          await opened.updateContext(seeded.context).catch(() => undefined);
        }

        const isSessionActive = (): boolean => phase === "active";
        const refreshContext = async () => {
          if (!isSessionActive() || !opened.capabilities().contextRefresh) return;
          try {
            const visibleSurface = surfaceSession?.contextSummary();
            const next = await buildVoiceThreadContext({
              profiles,
              profileId: account.id,
              threadId: targetThreadId,
              language: start.language,
              ...(start.instructions === undefined
                ? {}
                : { extraInstructions: start.instructions }),
              ...(visibleSurface === undefined ? {} : { visibleSurface }),
            });
            if (isSessionActive() && next.digest !== lastContextDigest) {
              lastContextDigest = next.digest;
              await opened.updateContext(next.context);
            }
          } catch {
            // Keep existing session alive if background refresh races shutdown.
          }
        };

        /** The Agent's latest reply ends with a question, so a short yes or no answers it. */
        let agentAskedQuestion = false;
        const readAgentQuestion = async () => {
          const snapshot = await runtime.getSnapshot(targetThreadId);
          const last = snapshot.messages.findLast(
            (message) => message.role === "agent" && message.handoff === undefined,
          );
          agentAskedQuestion = last?.text.trim().endsWith("?") ?? false;
        };
        await readAgentQuestion().catch(() => undefined);
        const surfaces = createVoiceSurfaceSession({
          runtime,
          threadId: targetThreadId,
          onChange: () => {
            void refreshContext();
          },
        });
        surfaceSession = surfaces;
        await surfaces.refresh().catch(() => undefined);
        const requestNotes = new Map<string, string>();
        const threadSub = await runtime.subscribeThread(targetThreadId, (delta) => {
          if (delta.event.kind === "surface" || delta.event.kind === "surface_update") {
            surfaces.apply(delta.event.surface);
          }
          if (delta.event.kind === "turn_finish") void surfaces.refresh().catch(() => undefined);
          if (
            delta.event.kind === "turn_finish" ||
            delta.event.kind === "interrupted" ||
            delta.event.kind === "approval"
          ) {
            void refreshContext();
            void readAgentQuestion().catch(() => undefined);
          }
        });
        unsubscribeThread = () => {
          threadSub.unsubscribe();
        };
        unsubscribeRules = profiles.store.approvals.subscribeRules((_ruleEvent, ruleProfileId) => {
          if (ruleProfileId === null || ruleProfileId === account.id) {
            void refreshContext();
          }
        });

        const callLanguage = resolveSpokenLanguage(start.language);
        const callAgentName = seeded.context.agentName || agentName;
        /** Daemon-initiated speech in flight: its audio passes even while a reply is withheld. */
        let daemonSpeaking = 0;
        /** The Profile started a turn whose transcript is not final yet. */
        let profileSpeaking = false;
        /** The voice model's own reply is playing. */
        let replyPlaying = false;
        /**
         * The Profile asked Alfred to stop talking: nothing more is said until their next turn.
         * Results still reach the screen.
         */
        let quiet = false;
        /** Alfred or the voice model was talking when the Profile began the current turn. */
        let talkedOver = false;
        /** Nobody is talking: results that waited may be shown, and said unless it is quiet. */
        const isPause = () =>
          !profileSpeaking &&
          !replyPlaying &&
          daemonSpeaking === 0 &&
          spokenDecision?.active() !== true;
        /** Small talk the voice model answers: it is about to talk, unless it stays silent. */
        let replyExpected: NodeJS.Timeout | undefined;
        const expectReply = () => {
          replyPlaying = true;
          clearTimeout(replyExpected);
          replyExpected = setTimeout(() => {
            replyExpected = undefined;
            replyPlaying = false;
            work?.pause();
          }, REPLY_START_GRACE_MS);
          replyExpected.unref();
        };
        // Capture stopped mid-turn: no final transcript will end that turn.
        captureStopped = () => {
          profileSpeaking = false;
        };
        /** Daemon speech goes one utterance at a time, so none supersedes another mid-word. */
        let speechQueue: Promise<void> = Promise.resolve();
        const speak = (text: string, language: VoiceSpokenLanguage): Promise<void> => {
          const next = speechQueue.then(async () => {
            if (!isSessionActive() || quiet) return;
            daemonSpeaking += 1;
            try {
              await opened.speakVerbatim(text, language);
            } finally {
              daemonSpeaking -= 1;
              if (daemonSpeaking === 0) work?.pause();
            }
          });
          speechQueue = next.catch(() => undefined);
          return next;
        };
        const activeWork = createVoiceAgentWork({
          runtime: withRequestNotes(runtime, requestNotes),
          threadId: targetThreadId,
          callId,
          agentName: callAgentName,
          canSpeakVerbatim: opened.capabilities().verbatimDelivery,
          refreshContext,
          send,
          speak,
          isPause,
          // After "stop talking" nothing is read back: the decision waits on screen.
          askDecision: (pending, language) =>
            quiet || spokenDecision === undefined
              ? Promise.resolve(false)
              : spokenDecision.ask(pending, language),
        });
        work = activeWork;
        spokenDecision =
          voiceApproval === undefined
            ? undefined
            : createRealtimeDecision({
                approvals: voiceApproval,
                profileId: account.id,
                callId,
                threadId: targetThreadId,
                canSpeakVerbatim: opened.capabilities().verbatimDelivery,
                speak,
                send,
                stopCapture: () => {
                  duplex?.safetyStop("password_required");
                },
                onDone: () => {
                  work?.pause();
                },
                isMuted: () => duplex?.telemetry().muted === true,
              });
        /**
         * The voice model's own reply to a turn the daemon routes elsewhere never reaches the device
         * or the Thread, so it can never answer real work or invent a result.
         */
        const gate = createReplyGate({
          cancel: () => {
            if (!opened.capabilities().bargeIn) return;
            void opened.interrupt(ROUTED_CANCEL_REASON).catch(() => undefined);
          },
        });
        replyGate = gate;
        /** Control markup in the voice model's streamed reply never reaches a caption. */
        let captionFilter = createControlTextFilter();

        /** Asks a clarifying question for `turnId`; nothing is submitted. */
        const clarify = (turnId: string, question: string, language: VoiceSpokenLanguage) => {
          activeWork.noteSpoken(question);
          send({ type: "clarify", turnId, question });
          void activeLedger.answerWith(turnId, question).catch(() => undefined);
          if (opened.capabilities().verbatimDelivery) {
            void speak(question, language).catch(() => undefined);
          }
        };

        /** Acts on the Profile's control of playback, work or the call. */
        const control = (
          decision: Exclude<SpokenControl, { kind: "none" }>,
          turnId: string,
          language: VoiceSpokenLanguage,
        ) => {
          switch (decision.kind) {
            case "stop_playback":
              // Playback stops; work goes on, and its results are shown but not said until the
              // Profile's next turn.
              quiet = true;
              activeLedger.handOff(turnId);
              duplex?.requestInterrupt("stop_talking");
              return;
            case "end_call": {
              activeLedger.handOff(turnId);
              send({ type: "call_ended", reason: "spoken" });
              duplex?.safetyStop("ended");
              void cleanup(1000, "ended_by_voice");
              return;
            }
            case "cancel":
              activeLedger.handOff(turnId);
              void activeWork.cancel(decision.requestIds, language);
              return;
            case "nothing_to_cancel":
              activeLedger.handOff(turnId);
              void activeWork.cancel([], language);
              return;
            case "correct":
              activeLedger.handOff(turnId);
              void activeWork.correct(decision.requestId, decision.correction, turnId, language);
              return;
            case "clarify":
              clarify(turnId, decision.question, language);
              return;
          }
        };

        /** Routes one final Profile transcript; returns held reply events to replay. */
        const routeTurn = (event: Extract<NormalizedVoiceEvent, { type: "transcript_final" }>) => {
          profileSpeaking = false;
          const said = stripControlText(event.text);
          const tracked = activeLedger.registerOwnerUtterance(said, event.turnId);
          const language = event.language ?? callLanguage;
          const controlled = classifySpokenControl({
            transcript: event.text,
            language,
            open: activeWork.open(),
            speaking: talkedOver,
          });
          talkedOver = false;
          if (spokenDecision?.active() === true) {
            if (!DECISION_CONTROLS.has(controlled.kind)) {
              // A decision is being read back or is open: these words are for it alone.
              send({
                type: "transcript_final",
                text: said,
                ...(event.language === undefined ? {} : { language: event.language }),
                turnId: tracked.turnId,
                requestId: tracked.requestId,
                route: "decision",
              });
              gate.routed("ignore");
              surfaces.speechEnded();
              activeLedger.handOff(tracked.turnId);
              void spokenDecision.hear(said, language);
              return [];
            }
            // Cancelling the work or ending the call leaves the decision unanswered; "stop
            // talking" and a cancel with nothing to cancel leave it open.
            if (controlled.kind === "cancel") spokenDecision.abandon("cancelled");
            if (controlled.kind === "end_call") spokenDecision.abandon("call_ended");
          }
          if (controlled.kind !== "none") {
            if (controlled.kind !== "stop_playback") quiet = false;
            send({
              type: "transcript_final",
              text: said,
              ...(event.language === undefined ? {} : { language: event.language }),
              turnId: tracked.turnId,
              requestId: tracked.requestId,
              route: "control",
              control: controlled.kind,
            });
            // The voice model never answers a control: its reply is withheld.
            gate.routed("ignore");
            surfaces.speechEnded();
            control(controlled, tracked.turnId, language);
            return [];
          }
          quiet = false;
          let decision = routeSpokenTurn({
            transcript: event.text,
            language,
            ...(event.routeHint === undefined ? {} : { hint: event.routeHint }),
            context: {
              agentAskedQuestion,
              recentlySpoken: activeWork.recentlySpoken(),
              agentName: callAgentName,
            },
          });
          // A spoken reference to the visible Surface is matched to what the device showed when the
          // Profile spoke, and checked again now; an uncertain target is asked about, not submitted.
          let referenceNote: string | undefined;
          if (decision.route === "agent") {
            const reference = surfaces.resolveTurn(decision.text, language);
            if (reference.kind === "clarify") {
              decision = { route: "clarify", question: reference.question };
            } else if (reference.kind === "resolved") {
              referenceNote = reference.note;
            }
          }
          if (decision.route !== "agent") surfaces.speechEnded();
          send({
            type: "transcript_final",
            text: said,
            ...(event.language === undefined ? {} : { language: event.language }),
            turnId: tracked.turnId,
            requestId:
              decision.route === "agent"
                ? activeWork.requestIdFor(tracked.turnId)
                : tracked.requestId,
            route: decision.route,
          });
          const replay = gate.routed(decision.route);
          if (decision.route === "conversation" && replay.length === 0) expectReply();
          if (decision.route === "agent") {
            activeLedger.handOff(tracked.turnId);
            if (referenceNote !== undefined) {
              rememberRequestNote(
                requestNotes,
                activeWork.requestIdFor(tracked.turnId),
                referenceNote,
              );
            }
            void activeWork.admit(tracked.turnId, decision.text, language);
          } else if (decision.route === "clarify") {
            clarify(tracked.turnId, decision.question, language);
          } else if (decision.route === "ignore") {
            activeLedger.handOff(tracked.turnId);
            activeWork.pause();
          }
          return replay;
        };

        /** Sends one admitted reply event to the device and keeps the ledger in step. */
        const deliverReplyEvent = (event: NormalizedVoiceEvent) => {
          // The voice model's own reply is talking; Alfred's own speech is tracked by `speak`.
          if (
            daemonSpeaking === 0 &&
            (event.type === "response_delta" || event.type === "audio_out")
          ) {
            replyPlaying = true;
            clearTimeout(replyExpected);
          } else if (event.type === "response_done" || event.type === "interrupted") {
            replyPlaying = false;
            clearTimeout(replyExpected);
            // What waited is said once the device has this frame, never ahead of it.
            queueMicrotask(() => {
              activeWork.pause();
            });
          }
          if (event.type === "response_delta") {
            const text = captionFilter.push(event.text);
            activeLedger.noteReplyDelta(text, event.turnId);
            send({ ...event, text });
            return;
          }
          if (event.type === "audio_out") {
            const bytes = Buffer.from(event.pcm16Base64, "base64").length;
            const turnId = activeLedger.noteAudioChunk(
              bytes,
              event.playbackEpoch ?? 0,
              event.turnId,
            );
            send({
              ...event,
              turnId,
              ...(event.text === undefined ? {} : { text: removeControlText(event.text) }),
            });
            return;
          }
          if (event.type === "interrupted") {
            const turnId = activeLedger.noteInterrupted(event.turnId);
            send({ ...event, ...(turnId === undefined ? {} : { turnId }) });
            return;
          }
          if (event.type === "response_done") {
            const tail = captionFilter.end();
            captionFilter = createControlTextFilter();
            if (tail.length > 0) {
              activeLedger.noteReplyDelta(tail, event.turnId);
              send({
                type: "response_delta",
                text: tail,
                ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
              });
            }
            const text = stripControlText(event.text);
            void activeLedger
              .finalizeTurn({
                ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
                text,
                completed: event.completed,
              })
              .catch(() => undefined);
            send({ ...event, text });
            return;
          }
          send(event);
        };

        const negotiation = negotiateDuplexStream({
          providerCapabilities: opened.capabilities(),
          ...(start.sampleRateHz === undefined && start.frameMs === undefined
            ? {}
            : {
                requestedInputFormat: {
                  ...(start.sampleRateHz === undefined ? {} : { sampleRateHz: start.sampleRateHz }),
                  ...(start.frameMs === undefined ? {} : { frameMs: start.frameMs }),
                },
              }),
          ...(start.clientAec === undefined ? {} : { clientAec: start.clientAec }),
          ...(start.jitterBufferMs === undefined ? {} : { jitterBufferMs: start.jitterBufferMs }),
        });
        const duplexOptions: VoiceDuplexControllerOptions = {
          negotiation,
          bargeInSupported: opened.capabilities().bargeIn,
          sendUpstream: (pcm16) => {
            opened.sendAudio(pcm16);
          },
          interruptUpstream: (reason) => {
            void opened.interrupt(reason).catch((error: unknown) => {
              if (error instanceof UnsupportedCapabilityError) {
                send({
                  type: "error",
                  code: "unsupported_capability",
                  capability: error.capability,
                  message: error.explanation,
                  retryable: false,
                });
              }
            });
          },
          emitDownstream: (event) => {
            // A dropped engine ends the call with its own error, which says what the Profile can do.
            if (event.type === "error" && event.code === "session_closed") return;
            if (event.type === "transcript_partial") {
              if (!profileSpeaking) talkedOver = replyPlaying || daemonSpeaking > 0;
              profileSpeaking = true;
              gate.speechHeard();
              surfaces.speechStarted();
              send(event);
              return;
            }
            if (event.type === "transcript_final") {
              for (const replayed of routeTurn(event)) deliverReplyEvent(replayed);
              return;
            }
            // The daemon's own speech plays even while the voice model's reply is withheld.
            if (event.type === "audio_out" && event.verbatim === true) {
              deliverReplyEvent(event);
              return;
            }
            if (gate.admit(event) !== "pass") return;
            // Text of the daemon's own speech is already shown by its frames; it is not a reply.
            if (
              daemonSpeaking > 0 &&
              (event.type === "response_delta" || event.type === "response_done")
            ) {
              return;
            }
            deliverReplyEvent(event);
          },
        };
        const activeDuplex = createVoiceDuplexController(duplexOptions);
        duplex = activeDuplex;
        unsubscribeSession = opened.onEvent((event) => {
          activeDuplex.handleProviderEvent(event);
          if (event.type === "error" && event.code === "session_closed") {
            // The call ends here: capture, playback and any decision window stop with it, buffered
            // audio is dropped, and only the Profile starts a new call.
            fail(
              "session_closed",
              "The voice engine stopped. Start Voice mode again when you are ready.",
              true,
            );
          }
        });
        sessionMonitor = setInterval(() => {
          if (profiles.store.authenticate(accessToken) === undefined) {
            fail("unauthorized", "Session expired.", false);
          }
        }, 1000);
        sessionMonitor.unref();
        send({
          type: "ready",
          providerId: adapter.id,
          capabilities: opened.capabilities(),
          negotiation,
          playbackEpoch: 0,
        });
      } catch (error) {
        fail(
          "unavailable",
          error instanceof Error ? error.message : `${adapter.label} could not open a session.`,
          true,
        );
      }
    }

    client.on("message", (data, isBinary) => {
      if (phase === "closed") return;
      try {
        if (phase === "authenticate") {
          if (isBinary) {
            fail("protocol_error", "Expected JSON start frame before audio.", false);
            return;
          }
          const raw = parseRawObject(data);
          if (raw === undefined) {
            fail("protocol_error", "Invalid realtime start frame.", false);
            return;
          }
          void handleStart(raw);
          return;
        }

        const active = session;
        const activeDuplex = duplex;
        if (active === undefined || activeDuplex === undefined) return;
        if (isBinary) {
          const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          activeDuplex.pushInbound(bytes);
          return;
        }

        const msg = parseRawObject(data);
        if (msg === undefined || typeof msg.type !== "string") {
          fail("protocol_error", "Malformed voice control frame.", false);
          return;
        }
        switch (msg.type) {
          case "commit":
            active.commitInput();
            break;
          case "interrupt":
            activeDuplex.requestInterrupt(
              typeof msg.reason === "string" ? msg.reason : "user_interrupt",
            );
            break;
          case "mute":
            if (typeof msg.muted === "boolean") {
              activeDuplex.setMuted(msg.muted);
              spokenDecision?.setMuted(msg.muted);
            }
            if (msg.muted === true) {
              replyGate?.reset();
              captureStopped?.();
              surfaceSession?.speechEnded();
            }
            break;
          case "safety_stop": {
            replyGate?.reset();
            spokenDecision?.abandon("safety_stop");
            captureStopped?.();
            surfaceSession?.speechEnded();
            const parsedReason = VoiceSafetyStopReasonSchema.safeParse(msg.reason);
            activeDuplex.safetyStop(parsedReason.success ? parsedReason.data : "backgrounded");
            break;
          }
          case "resume":
            activeDuplex.resume();
            break;
          case "playback_done": {
            const epoch = typeof msg.playbackEpoch === "number" ? msg.playbackEpoch : undefined;
            activeDuplex.notifyPlaybackComplete(epoch);
            ledger?.handlePlaybackAck({
              ...(typeof msg.turnId === "string" ? { turnId: msg.turnId } : {}),
              ...(typeof msg.requestId === "string" ? { requestId: msg.requestId } : {}),
              completed: true,
            });
            break;
          }
          case "playback_ack": {
            const ack = VoicePlaybackAckSchema.safeParse(msg);
            if (ack.success) {
              ledger?.handlePlaybackAck({
                ...(ack.data.turnId === undefined ? {} : { turnId: ack.data.turnId }),
                ...(ack.data.requestId === undefined ? {} : { requestId: ack.data.requestId }),
                ...(ack.data.heardOffset === undefined
                  ? {}
                  : { heardOffset: ack.data.heardOffset }),
                ...(ack.data.afterSentence === undefined
                  ? {}
                  : { afterSentence: ack.data.afterSentence }),
                ...(ack.data.heardText === undefined ? {} : { heardText: ack.data.heardText }),
                ...(ack.data.completed === undefined ? {} : { completed: ack.data.completed }),
              });
              if (ack.data.completed === true) {
                activeDuplex.notifyPlaybackComplete(ack.data.playbackEpoch);
              }
            }
            break;
          }
          case "surface_view":
            surfaceSession?.report(msg);
            break;
          case "context": {
            const contextUpdate: VoiceContextUpdate = {
              agentId: typeof msg.agentId === "string" ? msg.agentId : "main",
              agentName: typeof msg.agentName === "string" ? msg.agentName : "Alfred",
              ...(typeof msg.instructions === "string" ? { instructions: msg.instructions } : {}),
              ...(typeof msg.threadSummary === "string"
                ? { threadSummary: msg.threadSummary }
                : {}),
              ...(typeof msg.surfaceSummary === "string"
                ? { surfaceSummary: msg.surfaceSummary }
                : {}),
            };
            void active.updateContext(contextUpdate).catch((error: unknown) => {
              if (error instanceof UnsupportedCapabilityError) {
                send({
                  type: "error",
                  code: "unsupported_capability",
                  capability: error.capability,
                  message: error.explanation,
                  retryable: false,
                });
              }
            });
            break;
          }
          case "speak_verbatim": {
            const text = typeof msg.text === "string" ? msg.text : "";
            const lang: VoiceSpokenLanguage | undefined =
              msg.language === "it" || msg.language === "en" ? msg.language : undefined;
            void active
              .speakVerbatim(text, lang)
              .then((res) => {
                send({ type: "verbatim_done", ...res });
              })
              .catch((error: unknown) => {
                if (error instanceof UnsupportedCapabilityError) {
                  send({
                    type: "error",
                    code: "unsupported_capability",
                    capability: error.capability,
                    message: error.explanation,
                    retryable: false,
                  });
                } else {
                  send({
                    type: "error",
                    code: "protocol_error",
                    message:
                      error instanceof Error ? error.message : "Could not deliver verbatim text.",
                    retryable: true,
                  });
                }
              });
            break;
          }
          case "stop":
            activeDuplex.safetyStop("ended");
            void cleanup(1000, "stopped");
            break;
        }
      } catch {
        fail("protocol_error", "Voice connection failed.", true);
      }
    });

    client.on("close", () => {
      void cleanup(1000, "disconnected");
    });
    client.on("error", () => {
      void cleanup(1011, "disconnected");
    });
  });

  return {
    upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
      server.handleUpgrade(request, socket, head, (client) => {
        server.emit("connection", client, request);
      });
    },
    close() {
      for (const client of server.clients) client.terminate();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      });
    },
  };
}
