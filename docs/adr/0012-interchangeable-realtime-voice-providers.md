# Voice providers sit behind a daemon contract while Agents and Threads keep theirs

Amends the single turn-based speech-pipeline constraint in [ADR 0008](0008-voice-uses-the-thread-agent-model.md) without changing **Agent** model selection, **Thread** durability, **Approvals**, or **Surfaces**.

Alfred previously coupled host voice handling directly to one turn-based speech-to-text WebSocket and one WAV synthesizer URL. To let the **Owner** swap local realtime full-duplex voice models (such as `openai-realtime` and `local-pcm`) and roll back to classic ASR + TTS without rebuilding the Flutter client or modifying Agents, the daemon now hosts voice engines behind a normalized `VoiceProviderAdapter` contract.

## Decision

- **Daemon-owned contract**: All voice engine connections run inside the daemon over loopback-only endpoints validated by `localServiceUrl`. Clients authenticate only with Alfred (`GET /voice/providers`, `POST /voice/providers/select`, `POST /voice/providers/rollback`, `POST /voice/providers/test`, and `/voice/realtime`) and never see local engine URLs or credentials.
- **Normalized capabilities and errors**: Every adapter reports PCM16 frame geometry, capability flags (`fullDuplex`, `bargeIn`, `partialTranscripts`, `playbackAlignment`, `contextRefresh`, `verbatimDelivery`), explicit human-readable notes explaining unsupported features, and normalized session events/errors.
- **Per-call pinning & Owner switch/rollback**: An active voice call stays pinned to the engine it started with until it ends; selecting or rolling back an engine takes effect on the next call and persists across daemon restarts.
- **Explicit fallback & read-only/editable boundaries**: Unset, unavailable, or crashed providers report their state cleanly with explicit fallback choices (`classic-asr-tts` when configured) and never replay buffered speech or fall back silently to a cloud voice service. Editable **Dictation** remains independent, and read-only **Trigger** and **Delegated Threads** keep **Voice mode** disabled.
- **Delegated reasoning preserved**: Switching voice engines does not force any **Agent** onto a different reasoning model or alter **Threads**, **Approvals**, or **Surfaces**.

## Consequences

- Adding a new local voice engine requires implementing `VoiceProviderAdapter` and registering its factory on the host without client rebuilds.
- Compatibility with live GPU engines on the shared host remains gated on hardware validation in `#219`; automated contract tests verify parity across two distinct local adapter protocols (`openai-realtime` and `local-pcm`) plus classic turn-based fallback using local fake WebSocket and HTTP endpoints.
