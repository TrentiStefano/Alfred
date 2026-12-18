import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionTokenSchema,
  VoiceLanguageSchema,
  VoiceProviderIdSchema,
  VoiceSafetyStopReasonSchema,
  type VoiceLanguage,
  type VoiceSpokenLanguage,
} from "@alfred/protocol";
import type { ProfileAccess } from "./profiles.ts";
import {
  createVoiceDuplexController,
  negotiateDuplexStream,
  type VoiceDuplexControllerOptions,
} from "./voice-duplex-stream.ts";
import {
  UnsupportedCapabilityError,
  type VoiceContextUpdate,
  type VoiceProviderSession,
} from "./voice-provider.ts";
import { VoiceProviderStateError, type VoiceProviderRegistry } from "./voice-providers.ts";

const START_TIMEOUT_MS = 5000;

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
    let unsubscribeSession: (() => void) | undefined;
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
        const opened = await adapter.openSession({
          sessionId: callId,
          language: start.language,
          agentId,
          agentName,
          ...(start.instructions === undefined ? {} : { instructions: start.instructions }),
        });
        if (phase === "closed") {
          await opened.close("client_disconnected");
          return;
        }
        clearTimeout(timer);
        session = opened;
        phase = "active";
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
            send(event);
          },
        };
        const activeDuplex = createVoiceDuplexController(duplexOptions);
        duplex = activeDuplex;
        unsubscribeSession = opened.onEvent((event) => {
          activeDuplex.handleProviderEvent(event);
          if (event.type === "error" && event.code === "session_closed") {
            void cleanup(1011, "provider_closed");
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
            if (typeof msg.muted === "boolean") activeDuplex.setMuted(msg.muted);
            break;
          case "safety_stop": {
            const parsedReason = VoiceSafetyStopReasonSchema.safeParse(msg.reason);
            activeDuplex.safetyStop(parsedReason.success ? parsedReason.data : "backgrounded");
            break;
          }
          case "resume":
            activeDuplex.resume();
            break;
          case "playback_done":
            activeDuplex.notifyPlaybackComplete(
              typeof msg.playbackEpoch === "number" ? msg.playbackEpoch : undefined,
            );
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
