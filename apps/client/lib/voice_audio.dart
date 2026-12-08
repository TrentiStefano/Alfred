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

VoiceAudio? createVoiceAudio() => platform.createVoiceAudio();
