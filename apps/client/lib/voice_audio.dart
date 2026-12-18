import 'dart:typed_data';

import 'voice_audio_stub.dart'
    if (dart.library.io) 'voice_audio_desktop.dart'
    if (dart.library.js_interop) 'voice_audio_web.dart'
    as platform;

abstract interface class VoiceAudio {
  Future<void> start(void Function(Uint8List) onChunk, void Function() onLost);
  void stop();
  Future<void> play(Uint8List wav);
  void interrupt();
  void dispose();
}

/// Optional full-duplex audio capability supported on Desktop and Web/iPhone PWA:
/// allows simultaneous capture + low-latency streaming PCM16 playback, instant
/// flush on barge-in, and OS/browser route-loss notifications.
abstract interface class DuplexVoiceAudio implements VoiceAudio {
  Future<void> playPcmChunk(Uint8List pcm16, int sampleRateHz);
  void flushPlayback();
  void setRouteLostHandler(void Function()? onRouteLost);
}

/// Wraps mono little-endian PCM16 samples in a RIFF WAVE container.
Uint8List wrapPcm16AsWav(Uint8List pcm16, int sampleRateHz) {
  final int alignedBytes = pcm16.length - (pcm16.length % 2);
  final int byteRate = sampleRateHz * 2;
  final Uint8List out = Uint8List(44 + alignedBytes);
  final ByteData header = ByteData.sublistView(out, 0, 44);
  out.setRange(0, 4, 'RIFF'.codeUnits);
  header.setUint32(4, 36 + alignedBytes, Endian.little);
  out.setRange(8, 12, 'WAVE'.codeUnits);
  out.setRange(12, 16, 'fmt '.codeUnits);
  header.setUint32(16, 16, Endian.little);
  header.setUint16(20, 1, Endian.little);
  header.setUint16(22, 1, Endian.little);
  header.setUint32(24, sampleRateHz, Endian.little);
  header.setUint32(28, byteRate, Endian.little);
  header.setUint16(32, 2, Endian.little);
  header.setUint16(34, 16, Endian.little);
  out.setRange(36, 40, 'data'.codeUnits);
  header.setUint32(40, alignedBytes, Endian.little);
  out.setRange(44, 44 + alignedBytes, pcm16, 0);
  return out;
}

VoiceAudio? createVoiceAudio() => platform.createVoiceAudio();
