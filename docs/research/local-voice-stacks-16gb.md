# Complete local voice stacks on a 16 GB GPU

Research snapshot as of 18 December 2026, measured for [#219](https://github.com/TrentiStefano/Alfred/issues/219), the feasibility gate of the full-duplex Voice mode spec [#218](https://github.com/TrentiStefano/Alfred/issues/218).

> **Update, 22 December 2026 ([#232](https://github.com/TrentiStefano/Alfred/issues/232)):** this evaluation missed that Sophon never transcribes what the caller says, which Alfred requires. Sophon works in Alfred only together with a separate recognizer. The [voice support matrix](../voice-support-matrix.md) has the requirements and the measurements through Alfred itself.

## Decision

**Sophon-Realtime-4B-Flash is a go for the Owner's hosted-Agent setup, in Italian and English.** It runs the whole speech stack (listening, turn-taking and speaking) on one 16 GB RTX 4080. Over 30 minutes of continuous conversation it had no failures and no degradation. Median first audio was 647 ms, median barge-in detection 143 ms and peak GPU memory 15,253 MiB.

**Against the #218 targets as written, no candidate qualifies.** Those targets include a competing local Agent model on the same GPU. Sophon alone uses about 14.8 GB, so even a small local Agent model cannot sit beside it. With a 9B Agent model mostly offloaded to the CPU, the GPU reached 16,021 MiB.

| Target profile                                                           | First audio p50 | Barge-in p50 | Peak GPU memory | Soak             | Sophon    |
| ------------------------------------------------------------------------ | --------------- | ------------ | --------------- | ---------------- | --------- |
| #218 proposed targets: competing local inference included                | ≤ 700 ms        | ≤ 150 ms     | ≤ 14,336 MiB    | 30 min, no drift | **no-go** |
| Owner targets, 18 December 2026: hosted Agent, no local Agent on the GPU | ≤ 1,500 ms      | ≤ 300 ms     | ≤ 15,360 MiB    | 30 min, no drift | **go**    |

The Owner set the second profile after seeing the first results. It matches [ADR 0008](../adr/0008-voice-uses-the-thread-agent-model.md): the Thread's Agent can use a hosted model. Sophon's own 4B thinker holds the spoken conversation, and Alfred's Agent does the work. Its first audio also meets the #218 700 ms target, and its barge-in signal (143 ms) arrives within #218's 150 ms budget for playback to stop. Playback stopping on a device was not measured. With a hosted Agent, the only #218 target it misses is memory with competing local inference.

The memory margin is small: 107 MiB under 15 GB, and the peak includes the Windows desktop (437 MiB with nothing else running). Run nothing else on the GPU during a call. A Profile that wants its Agent model on the same 16 GB GPU needs a different stack. See [Next experiments](#next-experiments).

The second candidate, a cascade of separate speech recognition, a local Agent model and speech synthesis, fits in memory (9.5 GB with its Agent model). It fails on latency (2.9 s median first audio), barge-in (729 ms) and stability (24 turns without a reply, and only 26 minutes of turns in its 30-minute soak). See [Cascade](#cascade).

## How to reproduce

The harness is `tools/e2e/run-voice-bench.ts`. It plays the same synthetic Italian and English dialogue to a candidate through a simulated microphone that streams 80 ms frames in real time. It measures from normalized provider events and writes sanitized evidence with a decision for each target profile. The dialogue is invented and contains no personal data.

```powershell
node tools/e2e/run-voice-bench.ts prepare --prompts <dir>
node tools/e2e/run-voice-bench.ts run --candidate sophon --turn-language en --prompts <dir> --out sophon.json
node tools/e2e/run-voice-bench.ts decide docs/research/voice-stacks-16gb/*.json
```

`prepare` synthesizes the prompts once through the NeMo speech server described under [Cascade](#cascade). Synthesis quiet is trimmed from both ends of every prompt. First-audio delays therefore run from the true end of speech, and barge-in delays from the true onset. `decide` re-scores stored evidence against the current target profiles without measuring again.

Each run is warm: the server has loaded its models and answered earlier calls. Cold start was not measured. Each run:

1. **Continuous conversation, per language:** six spoken turns in one call, including a question about an earlier turn. The language holds if every turn is answered and at least 80% of the replies whose language can be told are in the call's language.
2. **Context injection:** a mid-call update supplies a shopping list, then the caller asks about it. It passes if the reply names the items.
3. **Overlap:** the caller says a short backchannel during a long reply, then asks a normal question. It passes if the conversation continues.
4. **Interruption, three per language:** the caller asks for a long answer and talks over it 1.2 s into the reply. The delay runs from the onset of the interrupting speech to the provider's first signal that it heard it.
5. **Soak:** one call for the given number of minutes, alternating English and Italian turns, with an interruption every fifth turn. Drift compares the median first audio of the first and last five minutes. A slowdown above 25% fails.

GPU memory is sampled every 250 ms with `nvidia-smi` for the whole run, and the peak covers the whole GPU. With `--competing-url`, a loop of 512-token chat requests runs against a local model throughout, standing in for a local Agent at work.

## Sophon-Realtime-4B-Flash

### Versions and license

| Component         | Version                                                                                                                                                                                                       | License                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Weights           | [adventists-ai/Sophon-Realtime-4B-Flash](https://huggingface.co/adventists-ai/Sophon-Realtime-4B-Flash) 1.4.0, revision `052cb79374c1e91450a223f43f33da030a06f9e4`, 13 GB on disk                             | Apache-2.0. The thinker derives from Qwen3-4B, its audio encoder from Qwen3-ASR, and the talker from Qwen3-TTS-12Hz-1.7B-Base. All three are Apache-2.0. |
| Server and plugin | [adventists-ai/sophon-realtime](https://github.com/adventists-ai/sophon-realtime) commit `dbf782d3dab04bcc367059962b7df7038ed98d4a` (18 December 2026), `sophon-realtime-flash` 1.6.3, `duplexjev-vllm` 0.4.0 | Apache-2.0                                                                                                                                               |
| Runtime           | vLLM 0.30.0, vLLM-Omni 0.30.0, PyTorch 2.13.0+cu130, Triton 3.7.1, FlashInfer 0.6.18.post1, Transformers 5.14.1, Python 3.12 via uv 0.14.0                                                                    | Apache-2.0 / BSD-3-Clause / MIT                                                                                                                          |
| Host              | Windows 11 with WSL2 Ubuntu 26.04.1, RTX 4080 16 GB (driver 617.42), Ryzen 9 7950X3D, 32 GB RAM                                                                                                               |                                                                                                                                                          |

The model card lists about 21 GB on CUDA. The [Xylolabs GGUF](https://huggingface.co/Xylolabs/Sophon-Realtime-4B-Flash-GGUF) is a quantization of the text thinker only. It has no audio encoder, talker or voices, does not load in Sophon's vLLM-Omni pipeline and cannot qualify as a speech stack. It was not used.

### Components

Sophon runs three vLLM-Omni stages in one server process on one GPU:

- **Thinker, stage 0:** a Qwen3-4B model with a built-in audio encoder. It listens continuously and decides turn-taking.
- **Talker, stage 1:** the Qwen3-TTS 12 Hz talker, fine-tuned for sound tags. Its base model speaks Italian.
- **Code2wav, stage 2:** the speech tokenizer decoder.

Silero VAD detects speech onsets. The server speaks an OpenAI Realtime-compatible WebSocket at `/v1/realtime`, with input as `pcm_f32le` at 16 kHz in 80 ms frames and output as `pcm16` at 24 kHz. Context injection is a mid-call `session.update` with new `instructions`.

### Installation on 16 GB

1. In WSL2, clone the server at the commit above. In `flash/`, run `SIZE=4B bash install.sh`, which installs uv, Python 3.12, vLLM and vLLM-Omni into `.venv`. Download the weights at the pinned revision into `flash/model`. If the Hugging Face Xet transfer stalls, set `HF_HUB_DISABLE_XET=1`. On this host the CDN also stalled over IPv6, and forcing IPv4 fixed it.
2. **The shipped 4B config does not fit.** With the thinker in bf16 at 0.56 of the GPU, vLLM had 0.32 GiB for KV cache against the 1.12 GiB it needs. Use [`sophon_realtime_flash_4b_16g_fp8.yaml`](voice-stacks-16gb/sophon_realtime_flash_4b_16g_fp8.yaml). It is derived from `sophon_realtime_flash_4b.yaml` with these changes:
   - the thinker quantized to FP8 on load;
   - stage budgets of 0.42, 0.32 and 0.07;
   - at most 4, 2 and 2 sequences per stage;
   - two duplex sessions.

   This gave the thinker 1.16 GiB of KV cache (8,432 tokens) and the talker 1.11 GiB. Tighter thinker budgets (0.38) or a smaller talker budget (0.27) fail at start.

3. Triton needs a C compiler. Without root, a `cc` wrapper around `python -m ziglang cc -target x86_64-linux-gnu`, installed into the venv from PyPI, is enough. Set `CC` to it, and `CUDA_HOME` to the venv's `nvidia/cu13`.
4. FlashInfer's sampler is compiled just in time and needs a system C++ toolchain. Set `VLLM_USE_FLASHINFER_SAMPLER=0` to use vLLM's PyTorch sampler instead.
5. Start with `CONFIG=sophon_realtime_flash_4b_16g_fp8.yaml GPU=0 PORT=8000 bash start.sh` and stop with `PORT=8000 bash stop.sh`. Sophon's debug dumps of audio and context stay off unless `SOPHON_DEBUG_DIR` is set.

### Results with a hosted Agent

From [`sophon-hosted-agent.json`](voice-stacks-16gb/sophon-hosted-agent.json): Sophon alone on the GPU, voice `chelsie`, Italian calls with Italian instructions, and turn-taking language set to English (see below).

| Measure                                   | English          | Italian          | All                                                                                                               |
| ----------------------------------------- | ---------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| First audio p50, conversation checks      | 647 ms           | 577 ms           |                                                                                                                   |
| First audio p50 / p95, soak turns         | 583 / 936 ms     | 660 / 1,449 ms   | 647 / 1,091 ms over all turns                                                                                     |
| Barge-in detection, three interruptions   | 162, 143, 114 ms | 145, 130, 143 ms | p50 143 ms                                                                                                        |
| Continuous conversation, context, overlap | pass             | pass             |                                                                                                                   |
| Soak                                      |                  |                  | 30 min, 200 turns, 0 failures, 0 reconnects. Median first audio 621 ms in the first 5 minutes, 647 ms in the last |
| Peak GPU memory, whole GPU                |                  |                  | 15,253 MiB, flat after load                                                                                       |

All 216 turns were answered. 172 replies were in the language of the prompt and none read the harness's instructions aloud. Most mismatches came from the soak, which deliberately switches language inside one call: Sophon often keeps the call's previous language for one more reply.

Barge-in detection is the time until Sophon signals that it heard the caller (`input_audio_buffer.speech_started`). Sophon never sent `response.cancelled`. It stops its own stream when it yields the turn. #218 measures interruption as local playback stopping, which is the client's job. Alfred's client should stop playback on its own voice detection, or on this event, and drop late frames.

### Findings that change the setup

- **Italian turn-taking falls back to a fixed timer.** Sophon's turn check rarely judges an Italian utterance finished, so it releases the reply on its 2.0 s fallback (`SOPHON_TURN_FALLBACK`). With the turn language set to Italian, Italian first audio had a median of 2,055 to 2,080 ms in two runs ([`sophon-hosted-agent-italian-turn-check.json`](voice-stacks-16gb/sophon-hosted-agent-italian-turn-check.json)). Setting `extra_body.language` to `en` for every call, while Italian calls keep Italian `instructions`, brought it to 577 ms in conversation checks. Replies stayed Italian. Per-language verdicts use only each language's own call, because the soak is a single call with English turn-taking. Alfred's realtime adapter should send the turn language separately from the conversation language.
- **Sophon's built-in system prompts cover only Chinese and English.** Italian calls need Alfred to supply Italian instructions.
- **Replies sometimes contain HTML tags** such as `<strong>`. Captions should strip them.
- **The 4B thinker is a conversation model, not the Agent.** It answered simple questions well but sometimes confused who had asked what. Delegating real work to the Thread's Agent is the intended split, as in Sophon's own larger-model delegation design.

### With a competing local Agent

From [`sophon-competing-local-agent.json`](voice-stacks-16gb/sophon-competing-local-agent.json): Ornith-1.0-9B Q8_0 ran a continuous generation loop with only 2 layers on the GPU, because nothing more fit. It managed 5.2 tokens per second, too slow for an Agent. Peak GPU memory was 16,021 MiB, and the soak ran 30 minutes with no failures. That run predates two fixes: the English turn-language setting and the leading-quiet trim. Its latency figures (first audio p50 1,385 ms, barge-in 234 ms) are therefore superseded, but its memory result stands. The competing loop completed only 16 requests in 35 minutes, so the run tests memory, not latency under contention. Under the #218 targets this is a **no-go**.

## Cascade

A turn-by-turn stack the harness assembles into a full-duplex call. Speech recognition streams continuously. A finished transcript goes to a local Agent model, and its reply is synthesized sentence by sentence. The first recognized word during a reply cancels it. **No-go on both profiles.**

| Component          | Version                                                                                                                                                        | License                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Speech server      | [NeMo-Speech.cpp](https://github.com/NVIDIA/NeMo-Speech.cpp/releases) 0.3.1, Windows x86_64 CPU build, loopback only                                           | See the repository; the release archive carries no license file |
| Speech recognition | Nemotron 3.5 ASR Streaming 0.6B, Q8_0 GGUF (707 MiB), 160 ms encoder step, endpointing 500 ms, on CPU                                                          | OpenMDW 1.1                                                     |
| Speech synthesis   | MagpieTTS Multilingual 357M f16 (542 MB) with the NeMo nano codec 22 kHz (75 MB), on CPU                                                                       | NVIDIA Open Model License                                       |
| Agent model        | Ornith-1.0-9B-MTP Q8_0 (9.1 GiB) on llama.cpp `1b6935b` (the LM Studio CUDA 12 backend 2.68.0), all layers on GPU, 16,384-token context, 2 slots, thinking off | Not verified (see [Gaps](#gaps))                                |

Start the speech server with `nemo-speech serve --host 127.0.0.1 --port 8080 --asr-model nemotron-3.5 --tts-model magpie --asr.endpointing.enable=true`, then run the harness with `--candidate cascade --endpointing-ms 500`. With `--competing-url`, the competing loop uses the same llama.cpp server, in its second slot. That is the local-Agent case: the Agent keeps working while the caller talks.

From [`cascade-competing-local-agent.json`](voice-stacks-16gb/cascade-competing-local-agent.json):

| Measure                                   | English            | Italian          | All                                                                                                                                                                                                                  |
| ----------------------------------------- | ------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First audio p50, conversation checks      | 1,941 ms           | 1,830 ms         | 2,929 / 6,139 ms p50 / p95 over all turns                                                                                                                                                                            |
| Barge-in detection                        | 696, 601, 1,177 ms | 790, 758, 729 ms | p50 729 ms                                                                                                                                                                                                           |
| Continuous conversation, context, overlap | pass               | pass             |                                                                                                                                                                                                                      |
| Soak                                      |                    |                  | 30 minutes, but its 82 turns spanned only 26, so it misses the 30-minute target. 24 turns had no reply and the recognizer reconnected once. Median first audio 2,706 ms in the first 5 minutes, 3,033 ms in the last |
| Peak GPU memory, whole GPU                |                    |                  | 9,465 MiB, with the competing loop at 63 tokens per second                                                                                                                                                           |

The stack fits comfortably in memory. It fails on latency, barge-in and stability:

- Synthesis on CPU waits for a whole sentence before speaking.
- Barge-in waits for the recognizer's first word, which takes 600–800 ms.
- The Agent model's replies run several sentences.

Moving synthesis to the GPU and detecting speech onsets with a VAD would shorten both delays. A smaller Agent model would shorten the replies. Even so, the cascade would still need a turn-taking model to match Sophon's overlap handling.

The soak opens one call in English, so Italian soak turns were recognized and spoken as English. The language checks, which use a call in each language, passed. Earlier cascade runs looked faster, and their figures are not used. The adapter treated NeMo's empty per-chunk deltas as barge-ins, so replies were cut off after a few words, and the empty turns it then stored taught the model to answer with "…". The adapter now waits for a recognized word and stores only what was heard.

## Gaps

- **Real voices and rooms.** All prompts are synthetic speech played digitally, with no echo, noise, accents or real speakers. #218's echo-cancellation and route requirements remain untested.
- **Playback stop.** The harness measures when the provider hears a barge-in, not when audio stops on a device.
- **Spoken acknowledgment.** #218's 800 ms target for a simple acknowledgment was not measured separately from first audio.
- **CPU and RAM use** were not sampled. Only GPU memory was, together with the host specification.
- **Audio route and cold start.** Audio went straight from the harness to the server over loopback, with no device route, Bluetooth or encoding. Every run was warm.
- **Overlap** is one backchannel per language, and the check only requires the conversation to continue.
- **The cascade with a hosted Agent** was not measured. It would remove the local Agent's delay, but barge-in through the recognizer (600–800 ms) would still miss the 300 ms target.
- **One host, one session.** Sophon was configured for two sessions, but only one was exercised.
- **The Agent model in the competing run.** Ornith-1.0-9B was the only local model on the host. It is heavier than the Nemotron 3.5 Bolt E2B Alfred recommends. Its GGUF carries no license metadata, and its license was not verified. It only served as load and as the cascade's Agent, and is not proposed for Alfred.

## Next experiments

- **A local Agent beside Sophon:** quantize the thinker and talker to 4 bits, or cap the talker's budget, then measure whether Nemotron 3.5 Bolt E2B Q4 (about 4.1 GB) fits within 16 GB alongside them.
- **Italian turn-taking:** compare the English turn-language setting with a shorter `SOPHON_TURN_FALLBACK` on recorded Italian speech, checking for early cut-offs.
- **Real devices:** run the same dialogue through the Desktop app and the iPhone Home Screen app with speakers, for echo and local playback stop.
