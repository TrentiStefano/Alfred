// Public entry point of the Alfred daemon.
export {
  AgentRuntimeError,
  createStubAgentRuntime,
  type AgentRuntime,
  type DelegatedQuestion,
  type RequestCancellation,
  type StubAgentRuntimeOptions,
  type SubmitInput,
  type SubmitResult,
  type ThreadDeltaEvent,
  type ThreadSubscription,
} from "./lib/agent-runtime.ts";
export {
  createPiDurableAgentRuntime,
  type AgentModelRef,
  type AgentProgressOptions,
  type AgentRetryOptions,
  type PiDurableAgentRuntimeOptions,
} from "./lib/pi-durable-runtime.ts";
export { describeDaemon } from "./lib/describe.ts";
export { latestDue, nextDue } from "./lib/trigger-schedule.ts";
export {
  openProfiles,
  type AgentListing,
  type AgentOrigin,
  type ProfileAccess,
  type ProfileStore,
  type ThreadAgent,
} from "./lib/profiles.ts";
export {
  openProfileRuntimes,
  type ProfileRuntimesOptions,
  type RuntimeAgent,
} from "./lib/profile-runtimes.ts";
export {
  DelegationSettled,
  delegatedThreadId,
  type DelegateRequest,
  type DelegatedAnswer,
  type Delegation,
  type DelegationOutcome,
} from "./lib/delegation.ts";
export {
  MAIN_AGENT_ID,
  OWNER_ID,
  agentSqlitePath,
  directThreadId,
  type AgentDefinition,
  type ProfileAgent,
  type ShareWithMainAgent,
} from "./lib/agent-config.ts";
export { createSearxngConnector, type SearxngConnector } from "./lib/searxng.ts";
export {
  createPodmanEnvironmentHost,
  type AgentEnvironment,
  type ConnectorCall,
  type ConnectorResult,
  type EnvironmentHost,
  type EnvironmentSpec,
  type PodmanEnvironmentConfig,
} from "./lib/environment.ts";
export {
  installSignalShutdown,
  type ShutdownHost,
  type SignalShutdownOptions,
} from "./lib/shutdown.ts";
export {
  startDaemonServer,
  type DaemonServer,
  type DaemonServerOptions,
} from "./lib/http-server.ts";
export {
  loadVapidKeys,
  rotateVapidKeys,
  vapidKeySource,
  type PushTarget,
  type VapidKeys,
} from "./lib/web-push.ts";
export { applePushEndpoints, type PushEndpointPolicy } from "./lib/push-http.ts";
export { startApprovalNotifications } from "./lib/push-notifications.ts";
export { startTriggerNotifications } from "./lib/trigger-notifications.ts";
export { startConnectorOutageNotifications } from "./lib/connector-outage-notifications.ts";
export { createHostReleaseChecker } from "./lib/host-release-checker.ts";
export { createWorkAdmission, type WorkAdmission } from "./lib/work-admission.ts";
export { watchHostDrainControl } from "./lib/host-drain-control.ts";
export { toolActivityLabel } from "./lib/activity.ts";
export { NAMED_EVENTS, type NamedEvent, type NamedEvents } from "./lib/named-events.ts";
export type { EventSink, EventSource, TriggerEventBatch } from "./lib/trigger-events.ts";
export { createWebhookSource, eventOfPayload } from "./lib/trigger-webhooks.ts";
export type { TriggerWebhooks } from "./lib/trigger-webhooks.ts";
export { isHostOrTailnetAddress } from "./lib/peer-address.ts";
export { createToolCatalog, type CatalogTool, type ToolCatalog } from "./lib/tool-catalog.ts";
export {
  UNTRUSTED_DATA_INSTRUCTIONS,
  connectorToolName,
  createRemoteConnectors,
  type ConnectorAccess,
  type ConnectorClock,
  type ConnectorExtension,
  type ConnectorStatusChange,
  type RemoteConnectors,
} from "./lib/remote-connectors.ts";
export { createConnectorAdmin, type ConnectorAdmin } from "./lib/connectors-config.ts";
export { openFileSecretStore } from "./lib/secret-store.ts";
export { KNOWN_SERVERS, suggestRisk, type KnownServers } from "./lib/suggested-risk.ts";
export { sentenceEnds, speakableSentences, type Speakable } from "./lib/speakable-text.ts";
export { wavDurationMs } from "./lib/voice-reply.ts";
export {
  UnsupportedCapabilityError,
  buildCapabilities,
  normalizePcm16Chunk,
  pcm16DurationMs,
  pcm16ToWav,
  type VoiceContextUpdate,
  type VoiceProviderAdapter,
  type VoiceProviderAdapterFactory,
  type VoiceProviderConfig,
  type VoiceProviderSession,
  type VoiceSessionStartOptions,
  type VoiceVerbatimResult,
} from "./lib/voice-provider.ts";
export { createOpenAiRealtimeVoiceAdapter } from "./lib/voice-provider-openai.ts";
export { createLocalPcmVoiceAdapter } from "./lib/voice-provider-local-pcm.ts";
export { createClassicAsrTtsVoiceAdapter } from "./lib/voice-provider-classic.ts";
export { createTurnTranscript } from "./lib/voice-turn-transcript.ts";
export {
  VoiceProviderStateError,
  createVoiceProviderRegistry,
  voiceProvidersFromEnv,
  type VoiceProviderRegistry,
  type VoiceProviderRegistryOptions,
} from "./lib/voice-providers.ts";
export {
  createVoiceDuplexController,
  negotiateDuplexStream,
  pcm16Rms,
  resamplePcm16Mono,
  type DuplexTelemetry,
  type NegotiateDuplexOptions,
  type VoiceDuplexControllerOptions,
} from "./lib/voice-duplex-stream.ts";
export {
  buildVoiceThreadContext,
  type BuildVoiceThreadContextOptions,
  type BuiltVoiceThreadContext,
} from "./lib/voice-thread-context.ts";
export { createVoiceTurnLedger, type VoiceTurnLedgerOptions } from "./lib/voice-turn-ledger.ts";
export {
  createControlTextFilter,
  routeSpokenTurn,
  stripControlText,
  type SpokenRoute,
  type SpokenRouteContext,
  type SpokenRouteInput,
} from "./lib/voice-work-router.ts";
export {
  planGroundedDelivery,
  spokenRenditionOf,
  type GroundedDelivery,
  type PlanGroundedDeliveryInput,
  type SpokenRendition,
  type SpokenWorkOutcome,
} from "./lib/voice-grounded-delivery.ts";
export {
  canonicalJson,
  durableItems,
  parseSpokenReference,
  projectVisibleSurface,
  referenceNote,
  resolveSpokenReference,
  surfaceRevision,
  validateReferenceTarget,
  type ReferenceResolution,
  type ReferenceTarget,
  type ReportedView,
  type SpokenReference,
  type SurfaceItem,
  type TargetCheck,
} from "./lib/voice-surface-references.ts";
export {
  createVoiceSurfaceSession,
  rememberRequestNote,
  withRequestNotes,
  type SpokenReferenceOutcome,
  type VoiceSurfaceSession,
} from "./lib/voice-surface-session.ts";
export { createReplyGate, type ReplyGateOptions } from "./lib/voice-reply-gate.ts";
export {
  classifySpokenControl,
  type OpenSpokenRequest,
  type SpokenControl,
  type SpokenControlInput,
} from "./lib/voice-spoken-control.ts";
export { spokenRequestStatus, type SpokenRequestStatus } from "./lib/voice-request-status.ts";
export {
  createVoiceAgentWork,
  type VoiceAgentWork,
  type VoiceAgentWorkOptions,
} from "./lib/voice-agent-work.ts";
export {
  createVoiceDeliveryQueue,
  type VoiceDelivery,
  type VoiceDeliveryQueue,
} from "./lib/voice-delivery-queue.ts";
