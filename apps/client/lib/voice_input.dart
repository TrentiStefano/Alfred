import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';

import 'voice_audio.dart';
import 'ws_client.dart' show WebSocketChannelFactory, deriveWebSocketUri;

enum VoiceLanguage {
  automatic('auto', 'Automatic'),
  italian('it', 'Italiano'),
  english('en', 'English');

  const VoiceLanguage(this.code, this.label);
  final String code;
  final String label;
}

enum _Stage { idle, opening, listening, finalizing, waiting, speaking, paused }

class VoiceInput extends ChangeNotifier {
  VoiceInput._({
    required this.daemon,
    required this.token,
    required this.httpClient,
    required this.onFinal,
    required this.onVoiceTurn,
    required this._audio,
    required this._channelFactory,
    required this.onDraft,
  });

  static VoiceInput? available({
    required Uri daemon,
    required String token,
    required http.Client httpClient,
    required void Function(String) onFinal,
    required String? Function(String) onVoiceTurn,
    required void Function(String) onDraft,
    VoiceAudio? audio,
    WebSocketChannelFactory? channelFactory,
  }) {
    final VoiceAudio? device = audio ?? createVoiceAudio();
    return device == null
        ? null
        : VoiceInput._(
            daemon: daemon,
            token: token,
            httpClient: httpClient,
            onFinal: onFinal,
            onVoiceTurn: onVoiceTurn,
            audio: device,
            onDraft: onDraft,
            channelFactory: channelFactory ?? WebSocketChannel.connect,
          );
  }

  final Uri daemon;
  final String token;
  final http.Client httpClient;
  final void Function(String) onFinal;
  final void Function(String) onDraft;
  final String? Function(String) onVoiceTurn;
  final VoiceAudio _audio;
  final WebSocketChannelFactory _channelFactory;

  bool enabled = false;
  bool conversationEnabled = false;
  bool handsFree = false;
  VoiceLanguage language = VoiceLanguage.automatic;
  String preview = '';
  String? error;

  /// Whether the Profile muted Voice mode: listening stays paused, and the
  /// screen stays open, until [unmute].
  bool muted = false;

  /// The microphone input level from 0 to 1 while listening, else 0.
  final ValueNotifier<double> level = ValueNotifier<double>(0);

  _Stage _stage = _Stage.idle;
  WebSocketChannel? _socket;
  StreamSubscription<Object?>? _subscription;
  Completer<void>? _replyAbort;
  int _run = 0;
  bool _disposed = false;

  bool get active => _stage != _Stage.idle;
  bool get listening => _stage == _Stage.listening;
  bool get microphoneOpen => _stage == _Stage.opening || listening;
  bool get speaking => _stage == _Stage.speaking;

  /// Whether Voice mode is paused by [mute], with the microphone closed.
  bool get paused => _stage == _Stage.paused;

  /// Whether a turn was sent and the reply is not yet heard.
  bool get thinking => _stage == _Stage.finalizing || _stage == _Stage.waiting;
  String? get statusText => switch (_stage) {
    _Stage.idle => null,
    _Stage.opening => 'Opening microphone…',
    _Stage.listening => 'Listening…',
    _Stage.finalizing => 'Finishing transcription…',
    _Stage.waiting => 'Waiting for Alfred…',
    _Stage.speaking => 'Alfred is speaking',
    _Stage.paused => 'Muted',
  };

  Future<void> checkAvailability() async {
    try {
      final http.Response response = await httpClient.get(
        daemon.resolve('/voice/status'),
      );
      if (_disposed || response.statusCode != 200) return;
      final Object? body = jsonDecode(response.body);
      if (body case {'dictation': true}) {
        enabled = true;
        conversationEnabled = switch (body) {
          {'conversation': true} => true,
          _ => false,
        };
        notifyListeners();
      }
    } on Exception {
      // The Thread reports its own connection state.
    }
  }

  Future<void> start({bool handsFree = false}) async {
    if (!enabled ||
        _disposed ||
        active ||
        (handsFree && !conversationEnabled)) {
      return;
    }
    this.handsFree = handsFree;
    muted = false;
    await _openRecording();
  }

  Future<void> _openRecording() async {
    final int run = ++_run;
    _stage = _Stage.opening;
    error = null;
    preview = '';
    notifyListeners();
    try {
      await _audio.start(
        (Uint8List chunk) {
          if (_run == run && listening) {
            _socket?.sink.add(chunk);
            level.value = _pcmLevel(chunk);
          }
        },
        () {
          if (_run == run) _fail('Microphone capture stopped.');
        },
      );
      if (_run != run) return;
      final WebSocketChannel socket = _channelFactory(
        deriveWebSocketUri(daemon).replace(path: '/voice'),
      );
      _socket = socket;
      _subscription = socket.stream.listen(
        (Object? event) {
          if (_run == run) _read(event);
        },
        onError: (Object _) {
          if (_run == run) {
            _fail('Could not connect to local speech recognition.');
          }
        },
        onDone: () {
          if (_run == run) _fail('The recording connection closed.');
        },
      );
      await socket.ready;
      if (_run != run) return;
      socket.sink.add(
        jsonEncode(<String, Object>{
          'type': 'start',
          'token': token,
          'language': language.code,
          'mode': handsFree ? 'voice' : 'dictation',
        }),
      );
    } on Object {
      if (_run == run) {
        _fail(
          'Could not open voice. Check microphone permissions and connectivity.',
        );
      }
    }
  }

  void _read(Object? raw) {
    try {
      if (raw is! String) throw const FormatException('Expected a voice event');
      final Object? event = jsonDecode(raw);
      switch (event) {
        case {'type': 'ready'}:
          _stage = _Stage.listening;
          notifyListeners();
        case {'type': 'partial', 'text': final String text}:
          preview = text;
          notifyListeners();
        case {'type': 'final', 'text': final String text}:
          final String? detected = switch (event) {
            {'language': final String code} => code,
            _ => null,
          };
          _acceptTranscript(text.trim(), detected);
        case {'type': 'error', 'message': final String message}:
          _fail(message);
        default:
          throw const FormatException('Unknown voice event');
      }
    } on FormatException {
      _fail('Could not read the voice response.');
    }
  }

  void _acceptTranscript(String text, String? detectedLanguage) {
    if (!handsFree || text.isEmpty) {
      _end();
      if (text.isNotEmpty) onFinal(text);
      notifyListeners();
      return;
    }
    // The recognizer ends its socket after sending the final transcript.
    // The reply wait has a different lifetime from that recording.
    _run++;
    _closeRecording();
    _stage = _Stage.waiting;
    final String? requestId = onVoiceTurn(text);
    if (requestId == null) {
      _fail('The Thread cannot receive this turn yet.');
      onDraft(text);
      return;
    }
    final String fallbackLanguage =
        detectedLanguage ??
        (PlatformDispatcher.instance.locale.languageCode == 'it' ? 'it' : 'en');
    notifyListeners();
    unawaited(_playReply(requestId, language.code, fallbackLanguage));
  }

  Future<void> _playReply(
    String requestId,
    String language,
    String fallbackLanguage,
  ) async {
    final int run = _run;
    final Completer<void> abort = Completer<void>();
    _replyAbort = abort;
    try {
      while (_run == run) {
        final http.AbortableRequest request =
            http.AbortableRequest(
                'POST',
                daemon.resolve('/voice/reply'),
                abortTrigger: abort.future,
              )
              ..headers['authorization'] = 'Bearer $token'
              ..headers['content-type'] = 'application/json'
              ..body = jsonEncode(<String, String>{
                'requestId': requestId,
                'language': language,
                'fallbackLanguage': fallbackLanguage,
              });
        final http.Response response = await http.Response.fromStream(
          await httpClient.send(request),
        );
        if (_run != run) return;
        if (response.statusCode == 202) {
          await Future<void>.delayed(const Duration(milliseconds: 700));
          continue;
        }
        if (response.statusCode == 200) {
          _stage = _Stage.speaking;
          notifyListeners();
          await _audio.play(response.bodyBytes);
        } else if (response.statusCode != 204) {
          _replyFailed(
            'Alfred could not play the reply. Check the Thread for details.',
          );
          return;
        }
        if (_run != run) return;
        if (muted) {
          _stage = _Stage.paused;
          notifyListeners();
        } else {
          await _openRecording();
        }
        return;
      }
    } on Object {
      if (_run == run) _replyFailed('Alfred could not play the reply.');
    } finally {
      if (identical(_replyAbort, abort)) _replyAbort = null;
    }
  }

  void stop() {
    if (!listening) return;
    _stage = _Stage.finalizing;
    _audio.stop();
    _socket?.sink.add('{"type":"stop"}');
    notifyListeners();
  }

  void interrupt() {
    if (!speaking) return;
    _audio.interrupt();
    if (muted) {
      _run++;
      _replyAbort?.complete();
      _replyAbort = null;
      _stage = _Stage.paused;
      notifyListeners();
    } else {
      unawaited(_openRecording());
    }
  }

  /// Pauses listening in Voice mode without leaving it. A reply being
  /// fetched or played carries on, and listening stays paused after it.
  void mute() {
    if (!handsFree || !active || muted) return;
    muted = true;
    if (microphoneOpen) {
      _run++;
      _closeRecording();
      _stage = _Stage.paused;
    }
    notifyListeners();
  }

  /// Resumes listening after [mute].
  void unmute() {
    if (!muted) return;
    muted = false;
    if (paused) {
      unawaited(_openRecording());
    } else {
      notifyListeners();
    }
  }

  void cancel() {
    if (!active) return;
    _end();
    notifyListeners();
  }

  void _fail(String message) {
    _end();
    error = message;
    notifyListeners();
  }

  /// A reply that could not be played: Voice mode stays open, paused, so the
  /// screen can say so while the reply's text remains in the Thread.
  void _replyFailed(String message) {
    _audio.interrupt();
    muted = true;
    _stage = _Stage.paused;
    error = message;
    notifyListeners();
  }

  void _closeRecording() {
    preview = '';
    level.value = 0;
    _audio.stop();
    unawaited(_subscription?.cancel());
    unawaited(_socket?.sink.close());
    _subscription = null;
    _socket = null;
  }

  void _end() {
    _run++;
    _stage = _Stage.idle;
    handsFree = false;
    muted = false;
    _closeRecording();
    _audio.interrupt();
    _replyAbort?.complete();
    _replyAbort = null;
  }

  @override
  void dispose() {
    _disposed = true;
    _end();
    _audio.dispose();
    level.dispose();
    super.dispose();
  }
}

/// The level from 0 to 1 of a chunk of little-endian PCM16 audio.
double _pcmLevel(Uint8List chunk) {
  final int samples = chunk.lengthInBytes ~/ 2;
  if (samples == 0) return 0;
  final ByteData data = ByteData.sublistView(chunk);
  double sum = 0;
  for (int i = 0; i < samples; i++) {
    final int value = data.getInt16(i * 2, Endian.little);
    sum += value * value;
  }
  // Speech rarely nears full scale, so scale it up to fill the range.
  return (math.sqrt(sum / samples) / 8000).clamp(0.0, 1.0);
}
