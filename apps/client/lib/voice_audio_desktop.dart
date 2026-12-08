import 'dart:async';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter_soloud/flutter_soloud.dart';
import 'package:record/record.dart';

import 'voice_audio.dart';

VoiceAudio? createVoiceAudio() =>
    Platform.isWindows || Platform.isMacOS || Platform.isLinux
    ? _DesktopVoiceAudio()
    : null;

const int _speechRate = 16000;

class _DesktopVoiceAudio implements VoiceAudio {
  static int _sourceId = 0;
  static Future<void>? _engineInit;

  AudioRecorder? _recorder;
  StreamSubscription<Uint8List>? _capture;
  Future<void> _recordOperation = Future<void>.value();
  int _recordingId = 0;

  Future<void>? _playing;
  Completer<void>? _playbackEnd;

  Future<void> _queueRecording(Future<void> Function() operation) {
    final Future<void> next = _recordOperation.then((_) => operation());
    _recordOperation = next.catchError((Object _) {});
    return next;
  }

  @override
  Future<void> start(void Function(Uint8List) onChunk, void Function() onLost) {
    final int recordingId = ++_recordingId;
    return _queueRecording(() async {
      await _playing?.catchError((Object _) {});
      if (recordingId != _recordingId) return;

      final AudioRecorder recorder = _recorder ??= AudioRecorder();
      if (!await recorder.hasPermission()) {
        throw StateError('Microphone access was denied.');
      }
      if (recordingId != _recordingId) return;
      var pcm = _MonoPcm(_speechRate, 1);
      await recorder.setOnConfigChanged((RecordConfig format) {
        if (pcm.sampleRate != format.sampleRate ||
            pcm.channels != format.numChannels) {
          pcm = _MonoPcm(format.sampleRate, format.numChannels);
        }
      });
      if (recordingId != _recordingId) return;
      final Stream<Uint8List> stream = await recorder.startStream(
        const RecordConfig(
          encoder: AudioEncoder.pcm16bits,
          sampleRate: _speechRate,
          numChannels: 1,
          streamBufferSize: 640,
        ),
      );
      if (recordingId != _recordingId) {
        await recorder.stop();
        return;
      }

      void lost() {
        if (recordingId == _recordingId) onLost();
      }

      _capture = stream.listen(
        (Uint8List bytes) {
          if (recordingId != _recordingId) return;
          final Uint8List frames = pcm.convert(bytes);
          for (int offset = 0; offset < frames.length; offset += 8192) {
            onChunk(
              Uint8List.sublistView(
                frames,
                offset,
                math.min(offset + 8192, frames.length),
              ),
            );
          }
        },
        onError: (Object _) => lost(),
        onDone: lost,
      );
    });
  }

  @override
  void stop() {
    _recordingId++;
    _queueRecording(() async {
      final StreamSubscription<Uint8List>? capture = _capture;
      _capture = null;
      if (capture == null) return;
      await capture.cancel();
      await _recorder?.stop();
    }).ignore();
  }

  @override
  Future<void> play(Uint8List wav) {
    interrupt();
    final Future<void>? previous = _playing;
    final Completer<void> end = Completer<void>();
    _playbackEnd = end;
    final Future<void> playback = _play(wav, end, previous);
    _playing = playback;
    return playback.whenComplete(() {
      if (identical(_playing, playback)) {
        _playing = null;
        _playbackEnd = null;
      }
    });
  }

  Future<void> _play(
    Uint8List wav,
    Completer<void> end,
    Future<void>? previous,
  ) async {
    await previous?.catchError((Object _) {});
    if (end.isCompleted) return;
    final SoLoud engine = SoLoud.instance;
    if (!engine.isInitialized) {
      await (_engineInit ??= engine.init().whenComplete(
        () => _engineInit = null,
      ));
    }
    if (end.isCompleted) return;

    final AudioSource source = await engine.loadMem(
      'alfred-reply-${_sourceId++}.wav',
      wav,
    );
    StreamSubscription<void>? finished;
    SoundHandle? handle;
    try {
      if (end.isCompleted) return;
      finished = source.allInstancesFinished.listen((_) {
        if (!end.isCompleted) end.complete();
      });
      handle = engine.play(source);
      await end.future;
    } finally {
      await finished?.cancel();
      try {
        if (handle != null) await engine.stop(handle);
      } finally {
        await engine.disposeSource(source);
      }
    }
  }

  @override
  void interrupt() {
    final Completer<void>? end = _playbackEnd;
    if (end != null && !end.isCompleted) end.complete();
  }

  @override
  void dispose() {
    stop();
    interrupt();
    _queueRecording(() async => _recorder?.dispose()).ignore();
  }
}

/// Desktop drivers can adjust the requested input format. The daemon accepts
/// mono, little-endian PCM16 at 16 kHz.
class _MonoPcm {
  _MonoPcm(this.sampleRate, this.channels);

  final int sampleRate;
  final int channels;
  Uint8List _tail = Uint8List(0);
  int _phase = 0;
  int _sum = 0;
  int _frames = 0;

  Uint8List convert(Uint8List chunk) {
    final Uint8List bytes = _tail.isEmpty
        ? chunk
        : (BytesBuilder(copy: false)
                ..add(_tail)
                ..add(chunk))
              .takeBytes();
    final int frameSize = channels * 2;
    final int completeBytes = bytes.length - bytes.length % frameSize;
    _tail = Uint8List.sublistView(bytes, completeBytes);
    if (sampleRate == _speechRate && channels == 1) {
      return Uint8List.sublistView(bytes, 0, completeBytes);
    }

    final ByteData input = ByteData.sublistView(bytes);
    final ByteData output = ByteData(
      ((completeBytes ~/ frameSize * _speechRate + _phase) ~/ sampleRate) * 2,
    );
    int written = 0;
    for (int offset = 0; offset < completeBytes; offset += frameSize) {
      for (int channel = 0; channel < channels; channel++) {
        _sum += input.getInt16(offset + channel * 2, Endian.little);
      }
      _frames++;
      _phase += _speechRate;
      if (_phase < sampleRate) continue;
      final int mean = _sum ~/ (_frames * channels);
      while (_phase >= sampleRate) {
        output.setInt16(written, mean, Endian.little);
        written += 2;
        _phase -= sampleRate;
      }
      _sum = 0;
      _frames = 0;
    }
    return output.buffer.asUint8List(0, written);
  }
}
