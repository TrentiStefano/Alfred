(() => {
  const worklet = new URL("voice_capture_worklet.js", document.currentScript.src);
  const AudioContext = window.AudioContext || window.webkitAudioContext;

  function create() {
    let context;
    let input;
    let source;
    let processor;
    let silentSink;
    let interrupted;
    let pageHidden;
    let deviceChanged;
    let workletReady;
    const activeSources = new Set();
    let playbackRun = 0;
    let nextPlayTime = 0;
    let run = 0;
    let routeLostHandler = null;

    function flushPlayback() {
      playbackRun += 1;
      nextPlayTime = 0;
      for (const node of activeSources) {
        try {
          node.onended = null;
          node.stop(0);
          node.disconnect();
        } catch {
          // Node may already have stopped.
        }
      }
      activeSources.clear();
    }

    function stop() {
      run += 1;
      if (interrupted) document.removeEventListener("visibilitychange", interrupted);
      if (pageHidden) window.removeEventListener("pagehide", pageHidden);
      if (deviceChanged && navigator.mediaDevices?.removeEventListener) {
        navigator.mediaDevices.removeEventListener("devicechange", deviceChanged);
      }
      if (context) context.onstatechange = null;
      interrupted = undefined;
      pageHidden = undefined;
      deviceChanged = undefined;
      processor?.disconnect();
      silentSink?.disconnect();
      source?.disconnect();
      for (const track of input?.getTracks() ?? []) {
        track.onended = null;
        track.onmute = null;
        track.stop();
      }
      input = undefined;
      source = undefined;
      processor = undefined;
      silentSink = undefined;
    }

    async function start(onChunk, onLost) {
      stop();
      const session = run;
      context ??= new AudioContext();
      await context.resume();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (run !== session) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      input = stream;

      const handleSafetyStop = (isRoute) => {
        if (run !== session) return;
        flushPlayback();
        stop();
        if (isRoute && routeLostHandler) routeLostHandler();
        onLost();
      };

      interrupted = () => {
        if (document.hidden && run === session) handleSafetyStop(false);
      };
      pageHidden = () => {
        if (run === session) handleSafetyStop(false);
      };
      deviceChanged = () => {
        if (run === session) handleSafetyStop(true);
      };

      document.addEventListener("visibilitychange", interrupted);
      window.addEventListener("pagehide", pageHidden);
      navigator.mediaDevices?.addEventListener?.("devicechange", deviceChanged);
      context.onstatechange = () => {
        if (run === session && (context.state === "suspended" || context.state === "interrupted")) {
          handleSafetyStop(true);
        }
      };

      for (const track of stream.getTracks()) {
        track.onended = () => handleSafetyStop(true);
        track.onmute = () => handleSafetyStop(true);
      }
      if (document.hidden) {
        handleSafetyStop(false);
        return;
      }
      workletReady ??= context.audioWorklet.addModule(worklet);
      await workletReady;
      if (run !== session) return;
      source = context.createMediaStreamSource(stream);
      processor = new AudioWorkletNode(context, "alfred-voice-capture");
      // Keep the capture graph clocked without playing microphone input through speakers.
      silentSink = context.createGain();
      silentSink.gain.value = 0;
      processor.port.onmessage = ({ data }) => {
        if (run === session) onChunk(new Uint8Array(data));
      };
      source.connect(processor);
      processor.connect(silentSink);
      silentSink.connect(context.destination);
    }

    function interrupt() {
      flushPlayback();
    }

    async function play(wav) {
      flushPlayback();
      const session = playbackRun;
      context ??= new AudioContext();
      if (context.state === "suspended") await context.resume();
      const decoded = await context.decodeAudioData(wav.slice().buffer);
      if (session !== playbackRun) return;
      const node = context.createBufferSource();
      node.buffer = decoded;
      node.connect(context.destination);
      activeSources.add(node);
      await new Promise((resolve) => {
        node.onended = () => {
          node.disconnect();
          activeSources.delete(node);
          resolve();
        };
        node.start();
      });
    }

    async function playPcmChunk(pcm16Bytes, sampleRateHz) {
      const session = playbackRun;
      context ??= new AudioContext();
      if (context.state === "suspended") await context.resume();
      if (session !== playbackRun) return;
      const usable = pcm16Bytes.byteLength - (pcm16Bytes.byteLength % 2);
      if (usable <= 0) return;
      const sampleCount = usable / 2;
      const audioBuffer = context.createBuffer(1, sampleCount, sampleRateHz);
      const channel = audioBuffer.getChannelData(0);
      const view = new DataView(pcm16Bytes.buffer, pcm16Bytes.byteOffset, usable);
      for (let i = 0; i < sampleCount; i++) {
        channel[i] = view.getInt16(i * 2, true) / 32768;
      }
      if (session !== playbackRun) return;
      const startAt = Math.max(context.currentTime + 0.02, nextPlayTime);
      nextPlayTime = startAt + audioBuffer.duration;
      const node = context.createBufferSource();
      node.buffer = audioBuffer;
      node.connect(context.destination);
      activeSources.add(node);
      await new Promise((resolve) => {
        node.onended = () => {
          node.disconnect();
          activeSources.delete(node);
          resolve();
        };
        node.start(startAt);
      });
    }

    return {
      start,
      stop,
      play,
      playPcmChunk,
      flushPlayback,
      setRouteLostHandler(handler) {
        routeLostHandler = typeof handler === "function" ? handler : null;
      },
      interrupt,
      dispose() {
        routeLostHandler = null;
        stop();
        flushPlayback();
        void context?.close();
      },
    };
  }

  window.alfredVoice = {
    supported: () =>
      !!(window.isSecureContext && navigator.mediaDevices?.getUserMedia && AudioContext && window.AudioWorkletNode),
    create,
  };
})();
