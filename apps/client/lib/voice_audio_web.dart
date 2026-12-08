import 'dart:js_interop';
import 'dart:typed_data';

import 'voice_audio.dart';

@JS('alfredVoice')
external _VoicePlatform? get _platform;

extension type _VoicePlatform(JSObject _) implements JSObject {
  external bool supported();
  external _VoiceAudio create();
}

extension type _VoiceAudio(JSObject _) implements JSObject {
  external JSPromise<JSAny?> start(JSFunction onChunk, JSFunction onLost);
  external void stop();
  external JSPromise<JSAny?> play(JSUint8Array wav);
  external void interrupt();
  external void dispose();
}

VoiceAudio? createVoiceAudio() {
  final _VoicePlatform? platform = _platform;
  if (platform == null || !platform.supported()) return null;
  return _WebVoiceAudio(platform.create());
}

final class _WebVoiceAudio implements VoiceAudio {
  _WebVoiceAudio(this._audio);

  final _VoiceAudio _audio;

  @override
  Future<void> start(
    void Function(Uint8List) onChunk,
    void Function() onLost,
  ) async {
    await _audio
        .start(
          ((JSUint8Array chunk) => onChunk(chunk.toDart)).toJS,
          onLost.toJS,
        )
        .toDart;
  }

  @override
  void stop() => _audio.stop();

  @override
  Future<void> play(Uint8List wav) async {
    await _audio.play(wav.toJS).toDart;
  }

  @override
  void interrupt() => _audio.interrupt();

  @override
  void dispose() => _audio.dispose();
}
