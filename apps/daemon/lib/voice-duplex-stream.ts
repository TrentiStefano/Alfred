import type {
  NormalizedVoiceEvent,
  VoiceDuplexNegotiation,
  VoicePcmFormat,
  VoiceProviderCapabilities,
  VoiceSafetyStopReason,
} from "@alfred/protocol";
import { normalizePcm16Chunk } from "./voice-provider.ts";

export interface NegotiateDuplexOptions {
  requestedInputFormat?: Partial<VoicePcmFormat>;
  providerCapabilities: VoiceProviderCapabilities;
  clientAec?: boolean;
  jitterBufferMs?: number;
  maxInboundQueueFrames?: number;
  maxOutboundQueueFrames?: number;
  bargeInRmsThreshold?: number;
}

export interface DuplexTelemetry {
  playbackEpoch: number;
  droppedInboundFrames: number;
  droppedOutboundFrames: number;
  ignoredLateOutboundFrames: number;
  suppressedEchoFrames: number;
  bargeInCount: number;
  muted: boolean;
  pausedBySafety: boolean;
}

export interface VoiceDuplexControllerOptions {
  negotiation: VoiceDuplexNegotiation;
  bargeInSupported: boolean;
  /** Sends validated, resampled PCM16 to the active voice provider adapter. */
  sendUpstream: (pcm16: Buffer) => void;
  /** Returns false when upstream socket/pipe is currently congested (simulates backpressure). */
  canSendUpstream?: () => boolean;
  /** Cancels in-flight provider speech on barge-in or safety stop. */
  interruptUpstream: (reason: string) => void;
  /** Emits normalized downstream events (audio_out, flush, interrupted, safety_stop, etc.). */
  emitDownstream: (event: NormalizedVoiceEvent) => void;
  /** Optional clock override for deterministic jitter tests without real sleeps. */
  now?: () => number;
}

interface OutboundFrame {
  epoch: number;
  event: Extract<NormalizedVoiceEvent, { type: "audio_out" }>;
}

/** Computes RMS amplitude (`0..32768`) of a little-endian mono PCM16 chunk. */
export function pcm16Rms(pcm16: Buffer): number {
  const sampleCount = Math.floor(pcm16.length / 2);
  if (sampleCount === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcm16.readInt16LE(i * 2);
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / sampleCount);
}

/** Resamples mono little-endian PCM16 linearly between two sample rates. */
export function resamplePcm16Mono(pcm16: Buffer, fromRateHz: number, toRateHz: number): Buffer {
  const normalized = normalizePcm16Chunk(pcm16);
  if (fromRateHz === toRateHz) return normalized;
  const inSamples = Math.floor(normalized.length / 2);
  if (inSamples === 0) return Buffer.alloc(0);
  const outSamples = Math.max(1, Math.round((inSamples * toRateHz) / fromRateHz));
  const out = Buffer.alloc(outSamples * 2);
  for (let i = 0; i < outSamples; i++) {
    const pos = (i * (inSamples - 1)) / Math.max(1, outSamples - 1);
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = normalized.readInt16LE(idx * 2);
    const s1 = normalized.readInt16LE(Math.min(idx + 1, inSamples - 1) * 2);
    const interp = Math.round(s0 + (s1 - s0) * frac);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, interp)), i * 2);
  }
  return out;
}

/** Negotiates audio format, bounded queue limits, jitter buffering, and echo suppression. */
export function negotiateDuplexStream(options: NegotiateDuplexOptions): VoiceDuplexNegotiation {
  const providerPcm = options.providerCapabilities.pcmFormat;
  const reqRate = options.requestedInputFormat?.sampleRateHz;
  const inputRate =
    typeof reqRate === "number" && reqRate >= 8000 && reqRate <= 48000
      ? Math.round(reqRate)
      : 16_000;
  const reqFrame = options.requestedInputFormat?.frameMs;
  const inputFrameMs =
    typeof reqFrame === "number" && reqFrame >= 5 && reqFrame <= 100
      ? Math.round(reqFrame)
      : providerPcm.frameMs;
  const clientAec = options.clientAec ?? true;
  const defaultThreshold = clientAec ? 900 : 1800;
  const bargeInRmsThreshold = Math.max(
    100,
    Math.min(20_000, Math.round(options.bargeInRmsThreshold ?? defaultThreshold)),
  );
  const jitterBufferMs = Math.max(0, Math.min(400, Math.round(options.jitterBufferMs ?? 40)));

  return {
    inputFormat: {
      encoding: "pcm16",
      sampleRateHz: inputRate,
      channels: 1,
      frameMs: inputFrameMs,
    },
    outputFormat: providerPcm,
    jitterBufferMs,
    maxInboundQueueFrames: Math.max(1, Math.min(256, options.maxInboundQueueFrames ?? 32)),
    maxOutboundQueueFrames: Math.max(1, Math.min(256, options.maxOutboundQueueFrames ?? 48)),
    echoControl: {
      clientAec,
      suppressionEnabled: true,
      duckingWhileSpeaking: !clientAec,
      bargeInRmsThreshold,
    },
  };
}

/**
 * Coordinates full-duplex audio framing between device and daemon host:
 * - Format normalization & resampling
 * - Bounded inbound & outbound queues (drops oldest stale audio under backpressure)
 * - Outbound jitter smoothing
 * - Echo bleed suppression & speech barge-in interruption without feedback loops
 * - Epoch-fenced playback flushing & late-frame filtering
 * - Safety stops on lock/background/route loss/disconnect without replaying discarded buffers
 */
export function createVoiceDuplexController(options: VoiceDuplexControllerOptions) {
  const { negotiation, bargeInSupported, sendUpstream, interruptUpstream, emitDownstream } =
    options;
  const canSendUpstream = options.canSendUpstream ?? (() => true);
  const now = options.now ?? (() => Date.now());

  let playbackEpoch = 0;
  let outboundSequence = 0;
  let speaking = false;
  let muted = false;
  let pausedBySafety = false;
  let closed = false;

  let suppressedLateUntilMs = 0;
  let lastOutboundRms = 0;
  let lastOutboundAtMs = 0;

  const inboundQueue: Buffer[] = [];
  const outboundQueue: OutboundFrame[] = [];
  let jitterTimer: NodeJS.Timeout | undefined;
  let jitterFlushedForEpoch = -1;

  let droppedInboundFrames = 0;
  let droppedOutboundFrames = 0;
  let ignoredLateOutboundFrames = 0;
  let suppressedEchoFrames = 0;
  let bargeInCount = 0;

  const clearJitterTimer = () => {
    if (jitterTimer !== undefined) {
      clearTimeout(jitterTimer);
      jitterTimer = undefined;
    }
  };

  const flushOutboundQueueNow = () => {
    clearJitterTimer();
    while (outboundQueue.length > 0) {
      const next = outboundQueue.shift();
      if (next === undefined) break;
      if (next.epoch !== playbackEpoch) continue;
      emitDownstream({
        ...next.event,
        playbackEpoch: next.epoch,
        sequence: outboundSequence++,
      });
    }
  };

  const drainInbound = () => {
    while (inboundQueue.length > 0 && canSendUpstream()) {
      const frame = inboundQueue.shift();
      if (frame !== undefined) sendUpstream(frame);
    }
  };

  const enqueueInbound = (pcm16: Buffer) => {
    const resampled = resamplePcm16Mono(
      pcm16,
      negotiation.inputFormat.sampleRateHz,
      negotiation.outputFormat.sampleRateHz,
    );
    if (inboundQueue.length === 0 && canSendUpstream()) {
      sendUpstream(resampled);
      return;
    }
    if (inboundQueue.length >= negotiation.maxInboundQueueFrames) {
      inboundQueue.shift();
      droppedInboundFrames++;
    }
    inboundQueue.push(resampled);
    drainInbound();
  };

  const cancelPlayback = (reason: string, suppressLateMs = 400) => {
    playbackEpoch++;
    speaking = false;
    jitterFlushedForEpoch = -1;
    suppressedLateUntilMs = now() + suppressLateMs;
    clearJitterTimer();
    while (outboundQueue.length > 0) {
      outboundQueue.shift();
      droppedOutboundFrames++;
    }
    emitDownstream({ type: "flush", playbackEpoch, reason });
    interruptUpstream(reason);
  };

  return {
    pushInbound(rawPcm16: Buffer) {
      if (closed || muted || pausedBySafety) {
        // Never retain audio recorded while muted or safety-stopped.
        if (rawPcm16.length > 0) droppedInboundFrames++;
        return;
      }
      const chunk = normalizePcm16Chunk(rawPcm16);
      const rms = pcm16Rms(chunk);
      const echoWindowActive = speaking || now() - lastOutboundAtMs < 180;
      const suppressionActive = echoWindowActive && negotiation.echoControl.suppressionEnabled;

      if (suppressionActive) {
        const echoFloor = Math.max(
          negotiation.echoControl.bargeInRmsThreshold,
          lastOutboundRms * (negotiation.echoControl.clientAec ? 0.55 : 0.9),
        );
        if (rms < echoFloor) {
          // Suppress residual speaker bleed so playback never triggers an echo feedback loop.
          suppressedEchoFrames++;
          return;
        }
        if (bargeInSupported && speaking) {
          bargeInCount++;
          cancelPlayback("barge_in");
          emitDownstream({
            type: "interrupted",
            reason: "barge_in",
            playbackEpoch,
            preservedSpeech: true,
          });
        }
      }

      enqueueInbound(chunk);
    },

    drainUpstream() {
      if (!closed && !muted && !pausedBySafety) drainInbound();
    },

    handleProviderEvent(event: NormalizedVoiceEvent) {
      if (closed) return;
      if (event.type === "audio_out") {
        // If barge-in or safety stop just occurred within late-frame suppression window,
        // wait for a fresh turn signal (e.g. transcript_final / turn_started) or window expiry.
        if (pausedBySafety || now() < suppressedLateUntilMs) {
          ignoredLateOutboundFrames++;
          return;
        }
        speaking = true;
        const pcm = Buffer.from(event.pcm16Base64, "base64");
        lastOutboundRms = pcm16Rms(pcm);
        lastOutboundAtMs = now();

        if (outboundQueue.length >= negotiation.maxOutboundQueueFrames) {
          outboundQueue.shift();
          droppedOutboundFrames++;
        }
        outboundQueue.push({ epoch: playbackEpoch, event });

        const targetFrames =
          negotiation.jitterBufferMs <= 0
            ? 1
            : Math.max(1, Math.ceil(negotiation.jitterBufferMs / negotiation.outputFormat.frameMs));

        if (jitterFlushedForEpoch === playbackEpoch || outboundQueue.length >= targetFrames) {
          jitterFlushedForEpoch = playbackEpoch;
          flushOutboundQueueNow();
        } else if (jitterTimer === undefined) {
          jitterTimer = setTimeout(() => {
            jitterTimer = undefined;
            if (!closed && !pausedBySafety) {
              jitterFlushedForEpoch = playbackEpoch;
              flushOutboundQueueNow();
            }
          }, negotiation.jitterBufferMs);
          jitterTimer.unref();
        }
        return;
      }

      if (event.type === "transcript_final" || event.type === "ready") {
        // New speech turn cancels lingering post-barge-in late suppression cleanly.
        suppressedLateUntilMs = 0;
      }
      if (event.type === "interrupted") {
        speaking = false;
        emitDownstream({ ...event, playbackEpoch });
        return;
      }
      emitDownstream(event);
    },

    requestInterrupt(reason = "user_interrupt") {
      if (closed) return;
      cancelPlayback(reason);
      emitDownstream({
        type: "interrupted",
        reason,
        playbackEpoch,
        preservedSpeech: true,
      });
    },

    setMuted(nextMuted: boolean) {
      if (closed || muted === nextMuted) return;
      muted = nextMuted;
      if (nextMuted) {
        while (inboundQueue.length > 0) {
          inboundQueue.shift();
          droppedInboundFrames++;
        }
      }
    },

    safetyStop(reason: VoiceSafetyStopReason) {
      if (closed) return;
      pausedBySafety = true;
      const discardedInbound = inboundQueue.length;
      inboundQueue.length = 0;
      droppedInboundFrames += discardedInbound;

      const discardedOutbound = outboundQueue.length;
      cancelPlayback(reason);
      emitDownstream({
        type: "safety_stop",
        reason,
        discardedInboundFrames: discardedInbound,
        discardedOutboundFrames: discardedOutbound,
      });
    },

    resume() {
      if (closed) return;
      pausedBySafety = false;
      muted = false;
      suppressedLateUntilMs = 0;
    },

    notifyPlaybackComplete(epoch?: number) {
      if (epoch === undefined || epoch === playbackEpoch) {
        speaking = false;
      }
    },

    telemetry(): DuplexTelemetry {
      return {
        playbackEpoch,
        droppedInboundFrames,
        droppedOutboundFrames,
        ignoredLateOutboundFrames,
        suppressedEchoFrames,
        bargeInCount,
        muted,
        pausedBySafety,
      };
    },

    close() {
      if (closed) return;
      closed = true;
      clearJitterTimer();
      inboundQueue.length = 0;
      outboundQueue.length = 0;
    },
  };
}
