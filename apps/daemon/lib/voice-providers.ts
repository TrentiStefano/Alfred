import {
  VoiceProviderCapabilitiesSchema,
  VoiceProviderKindSchema,
  VoiceProvidersStateSchema,
  type VoiceProviderKind,
  type VoiceProviderPublic,
  type VoiceProviderTestResult,
  type VoiceProvidersState,
  type VoiceSpokenLanguage,
} from "@alfred/protocol";
import type { ProfileStore } from "./profiles.ts";
import {
  buildCapabilities,
  resolveSpokenLanguage,
  type VoiceProviderAdapter,
  type VoiceProviderAdapterFactory,
  type VoiceProviderConfig,
} from "./voice-provider.ts";
import { createClassicAsrTtsVoiceAdapter } from "./voice-provider-classic.ts";
import { createLocalPcmVoiceAdapter } from "./voice-provider-local-pcm.ts";
import { createOpenAiRealtimeVoiceAdapter } from "./voice-provider-openai.ts";
import type { VoiceOptions } from "./voice.ts";

export interface VoiceProviderRegistryOptions {
  configs?: readonly VoiceProviderConfig[];
  defaultProviderId?: string;
  store?: Pick<ProfileStore, "voiceProviderSelection" | "saveVoiceProviderSelection">;
  /** Extra adapter factories for host-configured custom voice engines. */
  factories?: Record<string, VoiceProviderAdapterFactory>;
}

export interface VoiceProviderRegistry {
  list(canManage: boolean): VoiceProvidersState;
  get(providerId: string): VoiceProviderAdapter | undefined;
  selected(): VoiceProviderAdapter | undefined;
  fallback(): VoiceProviderAdapter | undefined;
  select(providerId: string): VoiceProvidersState;
  rollback(): VoiceProvidersState;
  pinCall(callId: string, requestedProviderId?: string): VoiceProviderAdapter;
  releaseCall(callId: string): void;
  testExchange(options?: {
    providerId?: string;
    language?: "auto" | "en" | "it";
    prompt?: string;
  }): Promise<VoiceProviderTestResult>;
}

const BUILT_IN_FACTORIES: Record<VoiceProviderKind, VoiceProviderAdapterFactory> = {
  "openai-realtime": createOpenAiRealtimeVoiceAdapter,
  "local-pcm": createLocalPcmVoiceAdapter,
  "classic-asr-tts": createClassicAsrTtsVoiceAdapter,
  custom: createLocalPcmVoiceAdapter,
};

function defaultTestPrompt(language: VoiceSpokenLanguage): string {
  return language === "it" ? "Ciao Alfred, prova voce." : "Hello Alfred, voice check.";
}

function buildAdapter(
  config: VoiceProviderConfig,
  customFactories: Record<string, VoiceProviderAdapterFactory>,
): VoiceProviderAdapter {
  const byId = customFactories[config.id];
  if (byId !== undefined) return byId(config);
  const byKind = customFactories[config.kind] ?? BUILT_IN_FACTORIES[config.kind];
  return byKind(config);
}

/**
 * Parses host-only voice provider definitions from environment variables.
 * Endpoints and credentials live exclusively on the daemon host.
 */
export function voiceProvidersFromEnv(
  env: Record<string, string | undefined>,
  legacyVoice?: VoiceOptions,
): { configs: VoiceProviderConfig[]; defaultProviderId?: string } {
  const configs: VoiceProviderConfig[] = [];
  const seen = new Set<string>();
  const add = (config: VoiceProviderConfig) => {
    if (seen.has(config.id)) return;
    seen.add(config.id);
    configs.push(config);
  };

  const openaiUrl =
    env.ALFRED_OPENAI_REALTIME_VOICE_URL?.trim() ??
    (env.ALFRED_REALTIME_VOICE_PROVIDER === "openai-realtime"
      ? env.ALFRED_REALTIME_VOICE_URL?.trim()
      : undefined);
  if (openaiUrl !== undefined) {
    const apiKey = env.ALFRED_OPENAI_REALTIME_VOICE_API_KEY ?? env.ALFRED_REALTIME_VOICE_API_KEY;
    add({
      id: "openai-realtime",
      label: env.ALFRED_OPENAI_REALTIME_VOICE_LABEL?.trim() || "OpenAI Realtime (Local)",
      kind: "openai-realtime",
      endpointUrl: openaiUrl,
      ...(env.ALFRED_OPENAI_REALTIME_VOICE_TRANSCRIPTION_URL?.trim()
        ? { transcriptionUrl: env.ALFRED_OPENAI_REALTIME_VOICE_TRANSCRIPTION_URL.trim() }
        : {}),
      ...(env.ALFRED_OPENAI_REALTIME_VOICE_SYNTHESIS_URL?.trim()
        ? { synthesisUrl: env.ALFRED_OPENAI_REALTIME_VOICE_SYNTHESIS_URL.trim() }
        : {}),
      model:
        env.ALFRED_OPENAI_REALTIME_VOICE_MODEL?.trim() ||
        env.ALFRED_REALTIME_VOICE_MODEL?.trim() ||
        "local-realtime",
      voice:
        env.ALFRED_OPENAI_REALTIME_VOICE_VOICE?.trim() ||
        env.ALFRED_REALTIME_VOICE_VOICE?.trim() ||
        "alloy",
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
  }

  const localPcmUrl =
    env.ALFRED_LOCAL_PCM_VOICE_URL?.trim() ??
    (env.ALFRED_REALTIME_VOICE_PROVIDER === "local-pcm"
      ? env.ALFRED_REALTIME_VOICE_URL?.trim()
      : undefined);
  if (localPcmUrl !== undefined) {
    const apiKey = env.ALFRED_LOCAL_PCM_VOICE_API_KEY ?? env.ALFRED_REALTIME_VOICE_API_KEY;
    add({
      id: "local-pcm",
      label: env.ALFRED_LOCAL_PCM_VOICE_LABEL?.trim() || "Local PCM Realtime",
      kind: "local-pcm",
      endpointUrl: localPcmUrl,
      model:
        env.ALFRED_LOCAL_PCM_VOICE_MODEL?.trim() ||
        env.ALFRED_REALTIME_VOICE_MODEL?.trim() ||
        "local-duplex-pcm",
      voice:
        env.ALFRED_LOCAL_PCM_VOICE_VOICE?.trim() ||
        env.ALFRED_REALTIME_VOICE_VOICE?.trim() ||
        "alfred",
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
  }

  const jsonSpec = env.ALFRED_VOICE_PROVIDERS?.trim();
  if (jsonSpec) {
    let entries: unknown;
    try {
      entries = JSON.parse(jsonSpec) as unknown;
    } catch (error) {
      throw new Error(
        `ALFRED_VOICE_PROVIDERS must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!Array.isArray(entries)) {
      throw new Error("ALFRED_VOICE_PROVIDERS must be a JSON array.");
    }
    for (const raw of entries) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      const parsedKind = VoiceProviderKindSchema.safeParse(entry.kind ?? "custom");
      if (!id || !label || !parsedKind.success) continue;
      const apiKeyEnv = typeof entry.apiKeyEnv === "string" ? entry.apiKeyEnv.trim() : "";
      const resolvedKey =
        typeof entry.apiKey === "string" ? entry.apiKey : apiKeyEnv ? env[apiKeyEnv] : undefined;
      const rawCaps =
        typeof entry.capabilities === "object" && entry.capabilities !== null
          ? VoiceProviderCapabilitiesSchema.safeParse(buildCapabilities(entry.capabilities))
          : undefined;
      add({
        id,
        label,
        kind: parsedKind.data,
        ...(typeof entry.endpointUrl === "string" ? { endpointUrl: entry.endpointUrl } : {}),
        ...(typeof entry.synthesisUrl === "string" ? { synthesisUrl: entry.synthesisUrl } : {}),
        ...(typeof entry.transcriptionUrl === "string"
          ? { transcriptionUrl: entry.transcriptionUrl }
          : {}),
        ...(typeof entry.model === "string" ? { model: entry.model } : {}),
        ...(typeof entry.voice === "string" ? { voice: entry.voice } : {}),
        ...(resolvedKey !== undefined ? { apiKey: resolvedKey } : {}),
        ...(typeof entry.isFallback === "boolean" ? { isFallback: entry.isFallback } : {}),
        ...(rawCaps?.success ? { capabilities: rawCaps.data } : {}),
      });
    }
  }

  const recognitionUrl = env.ALFRED_SPEECH_RECOGNITION_URL?.trim() ?? legacyVoice?.recognitionUrl;
  const synthesisUrl = env.ALFRED_SPEECH_SYNTHESIS_URL?.trim() ?? legacyVoice?.synthesisUrl;
  if (recognitionUrl || synthesisUrl) {
    add({
      id: "classic-asr-tts",
      label: "Classic ASR + TTS (Turn-based)",
      kind: "classic-asr-tts",
      ...(recognitionUrl ? { endpointUrl: recognitionUrl } : {}),
      ...(synthesisUrl ? { synthesisUrl } : {}),
      isFallback: true,
    });
  }

  const defaultProviderId = env.ALFRED_DEFAULT_VOICE_PROVIDER?.trim() || undefined;
  return {
    configs,
    ...(defaultProviderId === undefined ? {} : { defaultProviderId }),
  };
}

/** Error raised by `pinCall` / `select` / `rollback` with normalized status metadata. */
export class VoiceProviderStateError extends Error {
  readonly status: number;
  readonly code: "unset" | "unavailable" | "not_found" | "conflict";
  readonly fallbackProviderId: string | null;

  constructor(
    status: number,
    code: "unset" | "unavailable" | "not_found" | "conflict",
    message: string,
    fallbackProviderId: string | null = null,
  ) {
    super(message);
    this.name = "VoiceProviderStateError";
    this.status = status;
    this.code = code;
    this.fallbackProviderId = fallbackProviderId;
  }
}

export function createVoiceProviderRegistry(
  options: VoiceProviderRegistryOptions = {},
): VoiceProviderRegistry {
  const customFactories = options.factories ?? {};
  const adapters = new Map<string, VoiceProviderAdapter>();
  for (const config of options.configs ?? []) {
    adapters.set(config.id, buildAdapter(config, customFactories));
  }

  const persisted = options.store?.voiceProviderSelection();
  let selectedProviderId: string | null =
    persisted?.selectedProviderId && adapters.has(persisted.selectedProviderId)
      ? persisted.selectedProviderId
      : options.defaultProviderId && adapters.has(options.defaultProviderId)
        ? options.defaultProviderId
        : (adapters.keys().next().value ?? null);

  let previousProviderId: string | null =
    persisted?.previousProviderId &&
    adapters.has(persisted.previousProviderId) &&
    persisted.previousProviderId !== selectedProviderId
      ? persisted.previousProviderId
      : null;

  let lastError: string | null = null;
  const activeCalls = new Map<string, string>();

  const persistSelection = () => {
    options.store?.saveVoiceProviderSelection({ selectedProviderId, previousProviderId });
  };

  const fallbackAdapter = (): VoiceProviderAdapter | undefined => {
    for (const adapter of adapters.values()) {
      if (adapter.isFallback && adapter.availability().available) return adapter;
    }
    return undefined;
  };

  const activeSessionProviderId = (): string | null => {
    for (const providerId of activeCalls.values()) return providerId;
    return null;
  };

  const toPublic = (adapter: VoiceProviderAdapter): VoiceProviderPublic => {
    const { available, reason } = adapter.availability();
    const pinnedId = activeSessionProviderId();
    return {
      id: adapter.id,
      label: adapter.label,
      kind: adapter.kind,
      model: adapter.model,
      voice: adapter.voice,
      configured: adapter.configured,
      available,
      availabilityReason: reason,
      capabilities: adapter.capabilities(),
      active: pinnedId !== null ? pinnedId === adapter.id : selectedProviderId === adapter.id,
      selectedForNextCall: selectedProviderId === adapter.id,
      isFallback: adapter.isFallback,
    };
  };

  const snapshot = (canManage: boolean): VoiceProvidersState => {
    const fb = fallbackAdapter();
    return VoiceProvidersStateSchema.parse({
      canManage,
      selectedProviderId,
      activeSessionProviderId: activeSessionProviderId(),
      activeSessionCount: activeCalls.size,
      selectionAppliesImmediately: activeCalls.size === 0,
      previousProviderId,
      fallbackProviderId: fb?.id ?? null,
      lastError,
      providers: [...adapters.values()].map(toPublic),
    });
  };

  return {
    list(canManage: boolean): VoiceProvidersState {
      return snapshot(canManage);
    },
    get(providerId: string): VoiceProviderAdapter | undefined {
      return adapters.get(providerId);
    },
    selected(): VoiceProviderAdapter | undefined {
      return selectedProviderId === null ? undefined : adapters.get(selectedProviderId);
    },
    fallback(): VoiceProviderAdapter | undefined {
      return fallbackAdapter();
    },
    select(providerId: string): VoiceProvidersState {
      if (!adapters.has(providerId)) {
        throw new VoiceProviderStateError(404, "not_found", `Unknown voice engine: ${providerId}.`);
      }
      if (selectedProviderId !== providerId) {
        previousProviderId = selectedProviderId;
        selectedProviderId = providerId;
        lastError = null;
        persistSelection();
      }
      return snapshot(true);
    },
    rollback(): VoiceProvidersState {
      if (previousProviderId === null || !adapters.has(previousProviderId)) {
        throw new VoiceProviderStateError(
          409,
          "conflict",
          "No previous voice engine is saved for rollback.",
        );
      }
      const next = previousProviderId;
      previousProviderId = selectedProviderId;
      selectedProviderId = next;
      lastError = null;
      persistSelection();
      return snapshot(true);
    },
    pinCall(callId: string, requestedProviderId?: string): VoiceProviderAdapter {
      const fb = fallbackAdapter();
      const targetId = requestedProviderId ?? selectedProviderId;
      if (targetId === null) {
        throw new VoiceProviderStateError(
          503,
          "unset",
          "No local voice engine is configured on this host.",
          fb?.id ?? null,
        );
      }
      const adapter = adapters.get(targetId);
      if (adapter === undefined) {
        throw new VoiceProviderStateError(
          404,
          "not_found",
          `Voice engine '${targetId}' is not registered on this host.`,
          fb?.id ?? null,
        );
      }
      const { available, reason } = adapter.availability();
      if (!adapter.configured) {
        throw new VoiceProviderStateError(
          503,
          "unset",
          reason ?? `${adapter.label} endpoint is unset on the host.`,
          fb?.id ?? null,
        );
      }
      if (!available) {
        throw new VoiceProviderStateError(
          503,
          "unavailable",
          reason ?? `${adapter.label} is unavailable.`,
          fb?.id ?? null,
        );
      }
      activeCalls.set(callId, adapter.id);
      return adapter;
    },
    releaseCall(callId: string): void {
      activeCalls.delete(callId);
    },
    async testExchange(input = {}): Promise<VoiceProviderTestResult> {
      const targetId = input.providerId ?? selectedProviderId;
      const fb = fallbackAdapter();
      if (targetId === null) {
        const error = "No local voice engine is selected on this host.";
        lastError = error;
        throw new VoiceProviderStateError(503, "unset", error, fb?.id ?? null);
      }
      const adapter = adapters.get(targetId);
      if (adapter === undefined) {
        throw new VoiceProviderStateError(
          404,
          "not_found",
          `Unknown voice engine: ${targetId}.`,
          fb?.id ?? null,
        );
      }
      const language = resolveSpokenLanguage(input.language ?? "en");
      const prompt = input.prompt?.trim() || defaultTestPrompt(language);
      const result = await adapter.testExchange({
        prompt,
        language,
        fallbackAvailable: fb !== undefined && fb.id !== adapter.id,
        fallbackProviderId: fb !== undefined && fb.id !== adapter.id ? fb.id : null,
      });
      lastError = result.ok ? null : (result.error ?? `${adapter.label} test failed.`);
      return result;
    },
  };
}
