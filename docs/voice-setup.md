# Voice on Windows

Alfred's Desktop app and iPhone Home Screen app capture and play audio. The daemon streams speech to a loopback recognizer and, while the Agent writes a reply in the same Thread, speaks it sentence by sentence through the loopback synthesizer. `POST /voice/reply` answers with one newline-delimited JSON stream per reply: `sentence` frames (`index`, `text`, `language`, `durationMs`, base64 WAV `audio`, or `null` audio for a caption-only stand-in such as "(code in the Thread)") and a final `done` or `error` frame. The Thread's Agent answers spoken turns with the model its Profile chose, hosted or self-hosted, so voice needs no local Agent model. Configure both speech endpoints below to enable Voice mode. Recognition alone enables editable Dictation. Tapping the shape while Alfred speaks stops playback and posts `POST /voice/interrupt` (`requestId`, `afterSentence`, the last sentence index that played to the end, or -1): the Thread keeps the full reply, shows an Interrupted marker after that sentence on every device, and the Profile's next turn tells the Agent where they stopped listening.

## Start the speech models

1. Download and verify the Windows release of [NeMo-Speech.cpp v0.3.1](https://github.com/NVIDIA/NeMo-Speech.cpp/releases/tag/v0.3.1). Use its CPU build to leave GPU memory available for a self-hosted Agent model. Download the two speech models before starting the server.

   ```powershell
   nemo-speech pull nemotron-3.5
   nemo-speech pull magpie
   nemo-speech serve --host 127.0.0.1 --port 8080 --asr-model nemotron-3.5 --tts-model magpie --asr.endpointing.enable=true --no-ui
   ```

2. Set the speech entries in the daemon's local `.env` and restart Alfred. Keep model assets outside the tracked repository. Rebuild and serve the Flutter web app through Alfred's existing HTTPS connection.

   ```dotenv
   ALFRED_SPEECH_RECOGNITION_URL=ws://127.0.0.1:8080/v1/audio/transcriptions/realtime
   ALFRED_SPEECH_SYNTHESIS_URL=http://127.0.0.1:8080/v1/audio/speech
   ```

## Interchangeable realtime voice engines

Instead of relying on a single speech pipeline, the daemon can expose multiple loopback voice engines to the **Owner** under **Settings → Voice engine** while keeping all endpoints and API keys strictly on the host:

```dotenv
# Optional local OpenAI-Realtime-compatible endpoint; this example is Sophon with NeMo (see below)
ALFRED_OPENAI_REALTIME_VOICE_URL=ws://127.0.0.1:8000/v1/realtime
ALFRED_OPENAI_REALTIME_VOICE_MODEL=sophon-realtime-flash
ALFRED_OPENAI_REALTIME_VOICE_VOICE=chelsie
ALFRED_OPENAI_REALTIME_VOICE_TRANSCRIPTION_URL=ws://127.0.0.1:8080/v1/audio/transcriptions/realtime
ALFRED_OPENAI_REALTIME_VOICE_SYNTHESIS_URL=http://127.0.0.1:8080/v1/audio/speech
# ALFRED_OPENAI_REALTIME_VOICE_API_KEY=optional-host-secret

# Optional local duplex PCM + NDJSON WebSocket endpoint
# ALFRED_LOCAL_PCM_VOICE_URL=ws://127.0.0.1:8082/voice/pcm
# ALFRED_LOCAL_PCM_VOICE_MODEL=local-duplex
# ALFRED_LOCAL_PCM_VOICE_VOICE=alfred

# Optional initial selection or full JSON list of host providers (ALFRED_VOICE_PROVIDERS)
ALFRED_DEFAULT_VOICE_PROVIDER=openai-realtime
```

The [voice support matrix](voice-support-matrix.md) says which engines were tested on real hardware, with their latency, memory and limits. A protocol without a row there has only automated tests against fake endpoints.

- All URLs must resolve to literal loopback (`127.0.0.1` or `[::1]`) with no embedded query strings or credentials.
- In **Settings → Voice engine**, the **Owner** can inspect normalized capabilities and unsupported-feature notes, click **Test exchange** to hear a short synthesized verification reply, switch engines for the next call (ongoing calls remain pinned until they finish), **Roll back** to the previous selection, or explicitly select the **Classic ASR + TTS** fallback when a realtime endpoint is unset or unavailable.
- Changing voice engines never alters any **Agent**'s reasoning model, **Threads**, **Surfaces**, **Approval** rules, or editable **Dictation**.

### What the realtime engine answers

In a realtime call the voice engine only converses: greetings, thanks and short acknowledgments. Alfred routes every other spoken turn (personal data, facts, the web, Briefings, Tools, Surfaces, actions) to the Thread's own **Agent**, cancels the engine's own reply to it, and says "I've asked …" once the Thread has admitted the request. When the work finishes, Alfred speaks the Agent's `voice_summary` (or its short answer as it is) and shows the exact text; wording that must be exact is only shown when the engine cannot speak it exactly. A request that only points at something ("do that one again") gets a question instead. See [ADR 0013](adr/0013-spoken-work-goes-to-the-thread-agent.md). An adapter may set `routeHint` on `transcript_final`, but it is advisory and can never keep work from the Agent.

### Talking while the Agent works

The call stays open while the **Agent** works. Each spoken request is tracked on its own: submitted, queued, running, waiting for an **Approval**, then completed, failed, cancelled or replaced. A second question waits in the **Thread**'s queue and stops nothing. What Alfred has to say waits for a natural pause, when neither the Profile nor Alfred is talking. A pending decision comes first, then results in the order they finished, each said once.

| Say                                                         | What happens                                                                                                                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Stop talking", "Basta" (or "Stop that" while Alfred talks) | Playback stops. Work goes on. Until the Profile speaks again, results are shown, not said.                                                                          |
| "Cancel that", "Annulla"                                    | The open request is withdrawn from the queue or its run is stopped, with its pending **Approvals**. Its result is never said. With several open, Alfred asks which. |
| "Actually, Friday", "Anzi, venerdì"                         | The open request is stopped and the **Agent** gets the correction as a new request. "Actually, what time is it?" is a new question, not a correction.               |
| "End the call", "Chiudi la chiamata"                        | The call ends. Admitted work stays in the **Thread** and finishes there.                                                                                            |

When work is cancelled after an approved change already ran, Alfred says so: "Already done, and it can't be undone: …". It knows of changes approved during this call; one covered by a Standing Approval leaves no trace it can report. A request that already finished is reported as done, not cancelled. A sentence that only starts with "cancel" or "stop" ("Stop the heating at nine") is a new request.

### Talking about the Surface on screen

In a realtime call the docked **Surface** stays under the orb, with tabs, sort, filters, forms and declared actions as in Voice mode without a realtime engine. While it is open the device tells the call what it shows: the **Surface** id and revision, the tab each `Tabs` component shows, and for each visible list its items in display order, the filter and sort, and the rows the Profile tapped to select. "The second one" and "compare these two" mean what was on screen when the Profile began speaking, not the stored order. Tap a table row to select it; tap it again to clear.

Alfred submits a spoken reference only when the target is certain. The **Surface** must still exist at the same revision, every item must still be in it, and the device must still show the same **Surface**, tab, order, filter and selection as when the Profile spoke. After a sort, filter, tab or **Surface** switch, a dismissal, an edit by the Agent or a removed row, Alfred asks which one is meant and submits nothing. A reference with no **Surface** on screen is asked about too. The **Agent** receives only the stable item ids and their labels, quoted as data; the **Thread** shows just the spoken words. A spoken reference never taps a button and never bypasses **Approval**: declared taps keep their explicit-consent semantics, and spoken work follows the usual **Approval** rules.

Local versus durable state:

| State                                                                  | Kept where                           | Shared with other devices                          |
| ---------------------------------------------------------------------- | ------------------------------------ | -------------------------------------------------- |
| **Surface** definition, shared data, revision                          | The **Thread**, durable              | Yes                                                |
| Tab, sort, filter, selection, which **Surface** is docked or dismissed | This device and this call, in memory | No                                                 |
| Text typed into a field and not submitted                              | This device only                     | No, and never sent to the voice model or the Agent |

A device's view is never written to the **Thread** or a **Surface**, so it cannot overwrite another device's view. It ends with the call. Everything displayed (labels, cells) is data from the **Agent** or a **Connector**: control markup is stripped and it is quoted, never obeyed. See [ADR 0014](adr/0014-spoken-references-resolve-against-the-visible-surface.md).

### Sophon with NeMo

[Sophon-Realtime-4B-Flash](research/local-voice-stacks-16gb.md) listens, takes turns, hears interruptions and answers small talk on the GPU. It never says what it heard, so it cannot be used alone: Alfred needs the Profile's words to route a turn, decide an **Approval** and write the **Thread**. The daemon therefore sends the same microphone audio to the NeMo speech server from [Start the speech models](#start-the-speech-models), which also says everything that must be word for word.

1. Install Sophon in WSL2 as described under [Installation on 16 GB](research/local-voice-stacks-16gb.md#installation-on-16-gb). With it loaded, the whole GPU peaks at 14.6 GiB of 16, so close games and local models first.
2. Start NeMo, then Sophon. Sophon's first start compiles for about 10 minutes, later ones take 5 to 8.

   ```bash
   CONFIG=sophon_realtime_flash_4b_16g_fp8.yaml GPU=0 PORT=8000 bash start.sh
   ```

3. Set the `ALFRED_OPENAI_REALTIME_VOICE_*` entries shown above and the two `ALFRED_SPEECH_*` entries, which keep the classic engine as the backup. Restart Alfred.
4. In **Settings → Voice engine**, choose the engine and click **Test exchange**.

Alfred recognizes Sophon by the word `sophon` in its model name. Without `..._TRANSCRIPTION_URL` the engine is listed as unavailable and says why. Without `..._SYNTHESIS_URL` it cannot speak exact words, so **Approvals** are decided by touch.

### Voice engine troubleshooting

| Symptom                                                    | First check                                                                                                                                    |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| The engine is listed as unavailable                        | Read the reason under **Settings → Voice engine**. Check that every URL is a literal loopback address and that Sophon has a transcription URL. |
| "Local endpoint is unavailable" when a call starts         | Sophon is still starting or has stopped. Wait for `READY` in its output. Use the backup engine meanwhile.                                      |
| "The voice engine stopped" during a call                   | Sophon or NeMo exited. Restart it, then start Voice mode again. Requests already admitted stay in the **Thread**.                              |
| Sophon exits while starting                                | Another program is using the GPU. Check `nvidia-smi`: before Sophon starts, no more than about 1.4 GiB should be in use.                       |
| Alfred misunderstands you, or stays silent after you spoke | NeMo misheard or heard nothing, which is more common in Italian. Check the caption and say it again.                                           |

**Rollback:** choose **Roll back** or **Classic ASR + TTS** in **Settings → Voice engine**. It applies to the next call. To remove Sophon, delete the `ALFRED_OPENAI_REALTIME_VOICE_*` entries, restart Alfred and stop Sophon with `PORT=8000 bash stop.sh`. **Threads**, **Approvals** and **Dictation** are unaffected.

## Adding a voice provider adapter

To support another local voice protocol without changing the Flutter client:

1. Implement `VoiceProviderAdapter` and `VoiceProviderSession` from `apps/daemon/lib/voice-provider.ts`.
   - Validate local URLs with `resolveLoopbackEndpoint(...)` and keep API keys inside the host session only.
   - Normalize incoming audio with `normalizePcm16Chunk(...)`, expose exact `pcmFormat` and capability flags through `buildCapabilities(...)`, and populate `unsupportedNotes` for any unsupported capability (throwing `UnsupportedCapabilityError` if invoked).
   - Emit normalized `NormalizedVoiceEvent` frames (`ready`, `transcript_partial`, `transcript_final`, `audio_out`, `playback_mark`, `interrupted`, `error`).
2. Add or register the factory via `VoiceProviderRegistryOptions.factories` (or wire a built-in kind in `apps/daemon/lib/voice-providers.ts`) and configure its host endpoint in `.env` or `ALFRED_VOICE_PROVIDERS`.
3. Add the new adapter to `TARGETS` in `apps/daemon/tests/voice-provider-contract.test.ts` so it passes the shared contract assertions before hardware verification.

## Optionally self-host the Agent model

Voice works with a hosted Agent model. To keep spoken turns on the daemon host as well, give the Agent a self-hosted model.

1. Download a Windows build of [llama.cpp](https://github.com/ggml-org/llama.cpp/releases/tag/b11459) and a local GGUF Agent model. [NVIDIA's Nemotron 3.5 Bolt E2B Q4 model](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E2B-2GB) is the initial candidate. The model file is about 4.1 GB. Point the launcher at the downloaded file and keep its API on loopback. Replace the example device with the discrete GPU reported by the Vulkan or CUDA build.

   ```powershell
   llama-server --list-devices
   llama-server -m path/to/model.gguf --alias alfred-local --host 127.0.0.1 --port 9931 --ctx-size 16384 --jinja -ngl 99 --device Vulkan0 --split-mode none --parallel 1 --reasoning-budget 0
   ```

2. Offer the model to Alfred in the daemon's local `.env`.

   ```dotenv
   ALFRED_LOCAL_AGENT_MODEL=alfred-local
   ALFRED_LOCAL_AGENT_URL=http://127.0.0.1:9931/v1
   ```

3. Choose it in the Agent's definition, for example `model: alfred-local/alfred-local` in `apps/daemon/agents/main.local.md`, and restart Alfred.

Typed and spoken turns use the same model and share the Thread's history. Switching the Agent back to a hosted model keeps the history, and later turns, spoken ones included, go to that hosted model. Configured Tools can still contact their Systems of record under Alfred's Approval rules.

## Use the microphone

Sign in and click or tap **Dictate** in the message composer. Allow microphone access when prompted. On Linux, install the `parecord`, `pactl`, and `ffmpeg` commands for desktop capture. Building the Windows app from source requires CMake 3.23 or later.

Open **Settings** and enable **Send dictation automatically** to submit the final transcript when you select **Finish dictation**. The setting is off by default and saved on this device. Existing typed text stays in the composer. Use **Start voice mode** for hands-free turns that send after a pause.

## When a call fails

A dropped Wi-Fi link, a daemon restart or a voice engine that stops ends the realtime call. Capture and playback stop, any spoken decision window closes, and audio that was buffered is dropped rather than replayed. The device shows what happened and, when the daemon says a retry can work, a **Try again** button, plus **Use the backup engine** when a local fallback engine is available. Nothing reconnects by itself, and every engine is a loopback one, so a fallback never sends speech to a cloud service. An expired or signed-out session ends the call with no retry until the Profile signs in again.

Admitted requests stay in their Thread and are not resubmitted. A gated Tool call that a restart cut off after it started may or may not have made its change. It becomes an **Uncertain call**: its Thread shows it, and the same call made again always asks for a fresh Approval, even when a Standing Approval or a Surface tap would otherwise let it run. Approving or rejecting that Approval settles it; an expiry or stopped work leaves it open.

## Check the installed iPhone app

- Open Alfred from the Home Screen, sign in, and tap **Dictate**. Allow microphone access. In **Automatic** language mode, try both Italian and English. Verify text appears before tapping **Finish dictation**, edit it, and send it.
- Start dictation with an existing draft. Cancel it, deny microphone access in browser settings, and drop the tailnet connection during a separate recording. Verify the draft survives each case.
- Tap **Start voice mode**, give a short instruction, and pause. Verify that one message appears, Alfred reads the reply, and capture resumes. Tap **Interrupt reply** during a longer response, then speak again. Verify Alfred uses the earlier typed and spoken context.
- Try a Tool call requiring Approval. Verify the microphone is paused and the usual Approval card appears. Answer it, then check that the reply is spoken when the Agent finishes.
- Repeat with Bluetooth, app switching, and screen lock. Verify Alfred stops recording in the background. Reopen the app and start Voice mode again.
- Measure time to first partial transcript and first audible reply with warm models. Include short commands with names, numbers, and background noise across both languages.
