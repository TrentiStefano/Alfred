# Local voice on Windows

Alfred's Desktop app and iPhone Home Screen app capture and play audio. The daemon streams speech to a loopback recognizer and reads completed replies from the same Main Agent Thread. Configure both endpoints below to enable Voice mode. Recognition alone enables editable Dictation.

## Start the local models

1. Download and verify the Windows release of [NeMo-Speech.cpp v0.3.1](https://github.com/NVIDIA/NeMo-Speech.cpp/releases/tag/v0.3.1). Use its CPU build to leave GPU memory available for the Agent. Download the two speech models before starting the server.

   ```powershell
   nemo-speech pull nemotron-3.5
   nemo-speech pull magpie
   nemo-speech serve --host 127.0.0.1 --port 8080 --asr-model nemotron-3.5 --tts-model magpie --asr.endpointing.enable=true --no-ui
   ```

2. Download a Windows build of [llama.cpp](https://github.com/ggml-org/llama.cpp/releases/tag/b11459) and a local GGUF Agent model. [NVIDIA's Nemotron 3.5 Bolt E2B Q4 model](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E2B-2GB) is the initial candidate. The model file is about 4.1 GB. Point the launcher at the downloaded file and keep its API on loopback. Replace the example device with the discrete GPU reported by the Vulkan or CUDA build.

   ```powershell
   llama-server --list-devices
   llama-server -m path/to/model.gguf --alias alfred-local --host 127.0.0.1 --port 9931 --ctx-size 16384 --jinja -ngl 99 --device Vulkan0 --split-mode none --parallel 1 --reasoning-budget 0
   ```

3. Set these entries in the daemon's local `.env` and restart Alfred. Keep model assets outside the tracked repository. Rebuild and serve the Flutter web app through Alfred's existing HTTPS connection.

   ```dotenv
   ALFRED_LOCAL_AGENT_MODEL=alfred-local
   ALFRED_LOCAL_AGENT_URL=http://127.0.0.1:9931/v1
   ALFRED_SPEECH_RECOGNITION_URL=ws://127.0.0.1:8080/v1/audio/transcriptions/realtime
   ALFRED_SPEECH_SYNTHESIS_URL=http://127.0.0.1:8080/v1/audio/speech
   ```

Enabling the local Agent pins its existing Thread to local inference. Both typed and spoken turns use that model and retain their history. Removing the model setting leaves the Thread unavailable for inference until a local model is configured again. Configured Tools can still contact their Systems of record under Alfred's Approval rules.

## Use the microphone

Sign in and click or tap **Dictate** in the message composer. Allow microphone access when prompted. On Linux, install the `parecord`, `pactl`, and `ffmpeg` commands for desktop capture. Building the Windows app from source requires CMake 3.23 or later.

Open **Settings** and enable **Send dictation automatically** to submit the final transcript when you select **Finish dictation**. The setting is off by default and saved on this device. Existing typed text stays in the composer. Use **Start voice mode** for hands-free turns that send after a pause.

## Check the installed iPhone app

- Open Alfred from the Home Screen, sign in, and tap **Dictate**. Allow microphone access. In **Automatic** language mode, try both Italian and English. Verify text appears before tapping **Finish dictation**, edit it, and send it.
- Start dictation with an existing draft. Cancel it, deny microphone access in browser settings, and drop the tailnet connection during a separate recording. Verify the draft survives each case.
- Tap **Start voice mode**, give a short instruction, and pause. Verify that one message appears, Alfred reads the reply, and capture resumes. Tap **Interrupt reply** during a longer response, then speak again. Verify Alfred uses the earlier typed and spoken context.
- Try a Tool call requiring Approval. Verify the microphone is paused and the usual Approval card appears. Answer it, then check that the reply is spoken when the Agent finishes.
- Repeat with Bluetooth, app switching, and screen lock. Verify Alfred stops recording in the background. Reopen the app and start Voice mode again.
- Measure time to first partial transcript and first audible reply with warm models. Include short commands with names, numbers, and background noise across both languages.
