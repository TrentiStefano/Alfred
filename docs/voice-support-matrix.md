# Voice mode support matrix

Measured on 22 December 2026 for [#232](https://github.com/TrentiStefano/Alfred/issues/232), against the targets of the full-duplex Voice mode spec [#218](https://github.com/TrentiStefano/Alfred/issues/218).

**No configuration is marked supported yet.** Both engines below ran real calls through a real daemon, but with a simulated microphone on the host. A row becomes supported only when the [device checklist](voice-device-checklist.md) passes on that device and audio route.

## What Alfred needs from an engine

Check a new model against this list before testing anything else. Sophon was first evaluated without it, and its missing transcript was found late.

| Need                                            | Why                                                                      | Sophon alone                 | Sophon with NeMo | Classic (NeMo) |
| ----------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------- | ---------------- | -------------- |
| **The Profile's words as text, for every turn** | Routing to the **Agent**, spoken **Approvals**, captions, the **Thread** | **No**                       | Yes, from NeMo   | Yes            |
| **Exact speech of given text**                  | **Approval** read-backs, results                                         | Not after a cancelled reply  | Yes, from NeMo   | Yes            |
| A signal when the Profile starts to speak       | Interruption, holding a reply back                                       | Yes                          | Yes              | No             |
| Cancelling its own reply                        | Work goes to the **Agent**, not the voice model                          | Yes                          | Yes              | Has no replies |
| Italian and English                             | Both are spoken in one household                                         | Speech yes, turn-taking weak | See limits       | See limits     |
| Loopback endpoint, no cloud                     | Privacy                                                                  | Yes                          | Yes              | Yes            |
| Fits a 16 GB GPU                                | The reference host                                                       | Yes, alone                   | Yes, alone       | Uses no GPU    |

## Engines

| Engine                                                 | Status                                                                               | Interrupt by talking | GPU memory                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------ | -------------------- | ------------------------------- |
| Sophon-Realtime-4B-Flash with NeMo (`openai-realtime`) | Works on the host; devices not tested                                                | Yes                  | 14.7 GiB peak for the whole GPU |
| Classic ASR + TTS with NeMo (`classic-asr-tts`)        | Works on the host; devices not tested                                                | No, tap instead      | None                            |
| Sophon without a separate recognizer                   | **Not supported**: Alfred refuses it and says why                                    |                      |                                 |
| Sophon beside a local Agent model on one 16 GB GPU     | **Not supported**: reached 16,021 MiB in [#219](research/local-voice-stacks-16gb.md) |                      |                                 |
| `local-pcm`                                            | **Not verified**: automated tests against a fake endpoint only                       |                      |                                 |
| Any other OpenAI-Realtime engine                       | **Not verified**                                                                     |                      |                                 |

## Devices and audio routes

| Device                 | Speakers   | Headphones | Bluetooth, and losing it | Echo, noise, nearby voices | Lock, background, incoming call | Wi-Fi loss |
| ---------------------- | ---------- | ---------- | ------------------------ | -------------------------- | ------------------------------- | ---------- |
| Desktop app on Windows | Not tested | Not tested | Not tested               | Not tested                 | Not tested                      | Not tested |
| iPhone Home Screen app | Not tested | Not tested | Not tested               | Not tested                 | Not tested                      | Not tested |

## Measurements

Windows 11, RTX 4080 16 GB (driver 617.42), Ryzen 9 7950X3D, 32 GB RAM. Sophon 1.4.0 in WSL2, NeMo-Speech.cpp 0.3.1 on the CPU. Calls went through Alfred's `/voice/realtime`, with synthetic speech, warm engines and a test **Agent** that answers at once. First audio runs from the end of speech to the first audio Alfred sends, which is almost always the acknowledgment "I've asked Alfred". A real **Agent**'s result comes later.

| Measure                                                | #218 target | Owner target | Sophon with NeMo           | Classic                          |
| ------------------------------------------------------ | ----------- | ------------ | -------------------------- | -------------------------------- |
| First audio p50 / p95, 30-minute run                   | ≤ 700 ms    | ≤ 1,500 ms   | **758** / 994 ms (n = 144) | **903** / 3,555 ms (n = 151)     |
| English prompts in that run                            | ≤ 700 ms    | ≤ 1,500 ms   | 758 / 913 ms (n = 74)      | 905 / 3,705 ms (n = 80)          |
| Italian prompts in that run, mostly in an English call | ≤ 700 ms    | ≤ 1,500 ms   | 753 / 1,156 ms (n = 70)    | 846 / 3,392 ms (n = 71)          |
| Italian call, p50 / p95                                | ≤ 700 ms    | ≤ 1,500 ms   | 750 / 1,648 ms (n = 45)    | 842 / 5,306 ms (n = 48)          |
| Spoken acknowledgment p50 / p95                        | ≤ 800 ms    |              | 758 / 994 ms               | 903 / 3,555 ms                   |
| Interruption to stop signal p50 / p95                  | ≤ 150 ms    | ≤ 300 ms     | 146 / 160 ms (n = 6)       | Cannot be interrupted by talking |
| 30-minute call, first and last 5 minutes p50           | No slowdown | No slowdown  | 763, then 742 ms           | 904, then 912 ms                 |
| Turns without a reply in that call                     | 0           | 0            | 2 of 130                   | 4 of 139                         |
| Peak GPU memory, whole GPU, any run                    | ≤ 14 GB     | ≤ 15 GB      | 15,103 MiB                 | None: NeMo ran on the CPU        |
| First audio p50 / p95 under CPU load                   | ≤ 700 ms    | ≤ 1,500 ms   | 793 / 1,524 ms (n = 49)    | 906 / 3,788 ms (n = 51)          |

The 30-minute run holds one English call and switches between English and Italian prompts. Its Italian prompts got the test **Agent**'s English answer. The Italian call lasted 10 minutes after the same opening checks, and every reply in it was Italian. In that call Sophon lost 1 of 38 turns and classic none of 40.

Evidence: Italian calls with [Sophon](research/voice-stacks-16gb/alfred-sophon-nemo-italian-call.json) and [classic](research/voice-stacks-16gb/alfred-classic-nemo-italian-call.json); the 30-minute runs with [Sophon](research/voice-stacks-16gb/alfred-sophon-nemo.json), [classic](research/voice-stacks-16gb/alfred-classic-nemo.json), and under load [Sophon](research/voice-stacks-16gb/alfred-sophon-nemo-cpu-load.json) and [classic](research/voice-stacks-16gb/alfred-classic-nemo-cpu-load.json). The load was this repository's test suite in a loop on four workers, for an 8-minute call.

**Target misses**

- **Both** miss the 700 ms first-audio target, and both lost turns.
- **Sophon** misses the 14 GB memory target. Interruption meets 150 ms at the median, not at p95.
- **Classic** misses the acknowledgment and interruption targets. Its slow p95 comes from talking over a reply: it cannot stop, so the next answer waits.
- **Not measured:** the time until a device's speaker falls silent, a finished result to its spoken recap (≤ 1 s), Surface update to render (≤ 300 ms), a cold start, Sophon's own small-talk replies through Alfred, and GPU work beside Sophon through Alfred. [#219](research/local-voice-stacks-16gb.md#with-a-competing-local-agent) showed a local Agent model does not fit beside it.
- **Duplicate external effects** (zero): covered by automated tests only.

## Safety and failure checks

Real daemon and engines, simulated device: [29 of 29 passed](research/voice-stacks-16gb/alfred-failure-checks.json).

| Situation                       | Result                                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| Mute                            | Muted speech produced no transcript, work or audio. Speech worked again after unmuting         |
| Safety stop                     | No audio and no transcript until resumed, on both engines                                      |
| Talking over a reply            | Playback was told to stop, no old audio followed, and the new words were heard                 |
| NeMo or Sophon killed in a call | The call ended with a reason. New calls said why they could not start                          |
| Backup while Sophon is down     | The classic engine worked. It needs NeMo, so it is no backup when NeMo is down                 |
| NeMo or Sophon restarted        | New calls worked again. NeMo took about 3 s to start, Sophon 5 to 8 minutes                    |
| Device connection dropped       | Four drops in a row left no engine slot taken                                                  |
| Engine switched during a call   | That call went on; the next one used the new engine. Roll back returned to the previous engine |
| Daemon killed                   | The call ended. After a restart voice worked and the engine choice was kept                    |

These rest on **automated tests only**, with fake engines: spoken **Approvals** and refusing an unintended one, no duplicate requests or changes, **Surface** references, and holding results for a natural pause. The device checklist covers them with a real voice.

## Limits

- **Italian recognition is weaker.** On clean synthetic speech, NeMo got about 13% of Italian words wrong (20 of 152) and 2% of English ones (4 of 180), in one check of 9 sentences per language said twice. The call's language setting changed nothing. Read the caption before relying on a spoken request.
- **A turn can get no answer.** NeMo sometimes returns no words for something it was told. Alfred then stays silent, as it does for a cough. In the runs that recorded which turns were lost, all 4 were Italian. Say it again.
- **Two voices.** Sophon speaks its own small talk, and NeMo speaks everything else, which is most of a call.
- **Two calls at most** with Sophon, for the whole host. It is configured for two on 16 GB and refused a third.
- **The GPU is full.** With Sophon loaded, games and local models do not fit. Sophon takes 5 to 8 minutes to start.
- **A microphone does not prove who is speaking.** See [the shared-room limitation](voice-spoken-approvals.md#shared-room-exposure-limitation).

## Privacy

Engines accept loopback addresses only, so speech is recognized and spoken on the host. A device's audio reaches the daemon over the tailnet. The daemon does not store call audio; the latest 32 short sentences it said, which can include a short result or part of an **Approval** read-back, stay in its memory for reuse and are never written to disk. Transcripts of spoken turns are stored in the **Thread** like typed messages, and go to the **Agent**'s model, which may be a hosted one. [Self-host the Agent model](voice-setup.md#optionally-self-host-the-agent-model) to keep the words on the host too; that model does not fit beside Sophon on a 16 GB GPU.

## Set up, troubleshoot, roll back

See [Sophon with NeMo](voice-setup.md#sophon-with-nemo) for installation, first checks and rollback. To repeat the measurements:

```powershell
node tools/e2e/run-voice-bench.ts prepare --prompts <dir>
node tools/e2e/run-voice-bench.ts run --candidate alfred --provider openai-realtime --prompts <dir> --out sophon.json
node tools/e2e/run-voice-bench.ts run --candidate alfred --provider openai-realtime --soak-minutes 10 --soak-language it --prompts <dir> --out sophon-it.json
node tools/e2e/run-voice-bench.ts run --candidate alfred --provider classic-asr-tts --prompts <dir> --out classic.json
```

The failure checks came from a one-off script that killed the real processes. The device checklist repeats the important ones by hand.
