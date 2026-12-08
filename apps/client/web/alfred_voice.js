(() => {
  const worklet = new URL("voice_capture_worklet.js", document.currentScript.src);
  const AudioContext = window.AudioContext || window.webkitAudioContext;

  function create() {
    let context;
    let input;
    let source;
    let processor;
    let interrupted;
    let workletReady;
    let playback;
    let playbackRun = 0;
    let run = 0;

    function stop() {
      run += 1;
      document.removeEventListener("visibilitychange", interrupted);
      processor?.disconnect();
      source?.disconnect();
      for (const track of input?.getTracks() ?? []) {
        track.onended = null;
        track.stop();
      }
      input = undefined;
      source = undefined;
      processor = undefined;
    }

    async function start(onChunk, onLost) {
      stop();
      const session = run;
      context ??= new AudioContext();
      await context.resume();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      if (run !== session) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      input = stream;
      interrupted = () => {
        if (document.hidden && run === session) onLost();
      };
      document.addEventListener("visibilitychange", interrupted);
      for (const track of stream.getTracks()) {
        track.onended = () => {
          if (run === session) onLost();
        };
      }
      if (document.hidden) {
        onLost();
        return;
      }
      workletReady ??= context.audioWorklet.addModule(worklet);
      await workletReady;
      if (run !== session) return;
      source = context.createMediaStreamSource(stream);
      processor = new AudioWorkletNode(context, "alfred-voice-capture");
      processor.port.onmessage = ({ data }) => {
        if (run === session) onChunk(new Uint8Array(data));
      };
      source.connect(processor);
      processor.connect(context.destination);
    }

    function interrupt() {
      playbackRun += 1;
      playback?.stop();
      playback = undefined;
    }

    async function play(wav) {
      interrupt();
      const session = playbackRun;
      const decoded = await context.decodeAudioData(wav.slice().buffer);
      if (session !== playbackRun) return;
      const node = context.createBufferSource();
      playback = node;
      node.buffer = decoded;
      node.connect(context.destination);
      await new Promise((resolve) => {
        node.onended = () => {
          node.disconnect();
          if (playback === node) playback = undefined;
          resolve();
        };
        node.start();
      });
    }

    return {
      start,
      stop,
      play,
      interrupt,
      dispose() {
        stop();
        interrupt();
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
