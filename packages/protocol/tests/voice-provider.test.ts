import { describe, expect, it } from "vitest";
import {
  NormalizedVoiceEventSchema,
  VoicePlaybackAckSchema,
  VoiceProviderPublicSchema,
  VoiceProviderSelectRequestSchema,
  VoiceProviderTestRequestSchema,
  VoiceProviderTestResultSchema,
  VoiceProvidersStateSchema,
} from "../index.ts";

describe("voice provider schemas", () => {
  const capabilities = {
    pcmFormat: {
      encoding: "pcm16" as const,
      sampleRateHz: 16_000,
      channels: 1 as const,
      frameMs: 20,
    },
    fullDuplex: true,
    bargeIn: true,
    partialTranscripts: true,
    playbackAlignment: false,
    contextRefresh: true,
    verbatimDelivery: true,
    languages: ["auto" as const, "en" as const, "it" as const],
    unsupportedNotes: [
      {
        capability: "playbackAlignment" as const,
        supported: false,
        explanation: "Turn-level playback marks only; fine audio offset alignment is unsupported.",
      },
    ],
  };

  it("validates sanitized provider state without exposing host endpoints or secrets", () => {
    const provider = VoiceProviderPublicSchema.parse({
      id: "local-pcm",
      label: "Local PCM Realtime",
      kind: "local-pcm",
      model: "sophon-realtime-flash-4b",
      voice: "alfred-warm",
      configured: true,
      available: true,
      availabilityReason: null,
      capabilities,
      active: true,
      selectedForNextCall: true,
      isFallback: false,
    });

    const state = VoiceProvidersStateSchema.parse({
      canManage: true,
      selectedProviderId: "local-pcm",
      activeSessionProviderId: null,
      activeSessionCount: 0,
      selectionAppliesImmediately: true,
      previousProviderId: "openai-realtime",
      fallbackProviderId: "classic-asr-tts",
      lastError: null,
      providers: [provider],
    });
    expect(state.providers[0]?.id).toBe("local-pcm");

    expect(
      VoiceProviderPublicSchema.safeParse({
        ...provider,
        endpointUrl: "ws://127.0.0.1:9001/ws",
      }).success,
    ).toBe(false);
    expect(
      VoiceProviderPublicSchema.safeParse({
        ...provider,
        apiKey: "secret",
      }).success,
    ).toBe(false);
  });

  it("validates switch, test exchange, and normalized event contracts", () => {
    expect(VoiceProviderSelectRequestSchema.parse({ providerId: "openai-realtime" })).toEqual({
      providerId: "openai-realtime",
    });
    expect(VoiceProviderSelectRequestSchema.safeParse({ providerId: "../bad" }).success).toBe(
      false,
    );

    expect(
      VoiceProviderTestRequestSchema.parse({
        providerId: "local-pcm",
        language: "it",
        prompt: "Ciao Alfred",
      }),
    ).toMatchObject({ providerId: "local-pcm", language: "it" });

    expect(
      VoiceProviderTestResultSchema.parse({
        providerId: "local-pcm",
        label: "Local PCM Realtime",
        ok: true,
        language: "it",
        prompt: "Ciao Alfred",
        replyText: "Pronto per la chiamata.",
        transcript: "Ciao Alfred",
        latencyMs: 42,
        audioBase64: "UklGRg==",
        durationMs: 320,
        fallbackAvailable: true,
        fallbackProviderId: "classic-asr-tts",
        error: null,
        unsupportedCapabilities: capabilities.unsupportedNotes,
      }).ok,
    ).toBe(true);

    expect(
      NormalizedVoiceEventSchema.parse({
        type: "error",
        code: "unsupported_capability",
        message: "Playback alignment is unavailable for this engine.",
        retryable: false,
        capability: "playbackAlignment",
      }),
    ).toMatchObject({
      type: "error",
      code: "unsupported_capability",
      capability: "playbackAlignment",
    });

    expect(
      NormalizedVoiceEventSchema.parse({
        type: "flush",
        playbackEpoch: 2,
        reason: "barge_in",
      }),
    ).toEqual({
      type: "flush",
      playbackEpoch: 2,
      reason: "barge_in",
    });

    expect(
      NormalizedVoiceEventSchema.parse({
        type: "safety_stop",
        reason: "route_lost",
        discardedInboundFrames: 3,
        discardedOutboundFrames: 5,
      }),
    ).toEqual({
      type: "safety_stop",
      reason: "route_lost",
      discardedInboundFrames: 3,
      discardedOutboundFrames: 5,
    });

    expect(
      VoicePlaybackAckSchema.parse({
        type: "playback_ack",
        turnId: "turn-1",
        requestId: "voice-turn:turn-1",
        playbackEpoch: 2,
        heardOffset: 42,
        afterSentence: 0,
        completed: false,
      }),
    ).toMatchObject({
      type: "playback_ack",
      turnId: "turn-1",
      heardOffset: 42,
    });
  });
});
