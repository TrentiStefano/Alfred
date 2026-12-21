import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';

import 'profile_client.dart';
import 'voice_audio.dart';
import 'ws_client.dart' show WebSocketChannelFactory, deriveWebSocketUri;
import 'ws_protocol.dart';

enum VoiceLanguage {
  automatic('auto', 'Automatic'),
  italian('it', 'Italiano'),
  english('en', 'English');

  const VoiceLanguage(this.code, this.label);
  final String code;
  final String label;

  static VoiceLanguage fromCode(String? code) =>
      VoiceLanguage.values.firstWhere(
        (VoiceLanguage value) => value.code == code,
        orElse: () => VoiceLanguage.automatic,
      );
}

/// One streamed sentence: its caption text and how long its audio plays.
/// A stand-in such as "(code in the Thread)" has a zero duration and no audio.
class VoiceSentence {
  const VoiceSentence({
    required this.index,
    required this.text,
    required this.duration,
  });
  final int index;
  final String text;
  final Duration duration;
}

class _Clip {
  _Clip(this.sentence, this.audio);
  final VoiceSentence sentence;
  final Uint8List? audio;
}

enum SpokenApprovalPhase {
  checking,
  readingPrompt,
  listeningForDecision,
  submittingDecision,
  accepted,
  clarify,
  passwordRequired,
  ownerOnly,
  voiceDisabled,
  multiplePending,
  muted,
  unavailable,
}

class SpokenApprovalState {
  const SpokenApprovalState({
    required this.approvalId,
    required this.digest,
    required this.threadId,
    required this.toolLabel,
    required this.phase,
    this.windowId,
    this.promptText,
    this.language,
    this.expiresAt,
    this.message,
    this.pendingCount = 1,
    this.captureStopped = false,
  });

  final String approvalId;
  final String digest;
  final String threadId;
  final String toolLabel;
  final SpokenApprovalPhase phase;
  final String? windowId;
  final String? promptText;
  final String? language;
  final DateTime? expiresAt;
  final String? message;
  final int pendingCount;
  final bool captureStopped;

  SpokenApprovalState copyWith({
    SpokenApprovalPhase? phase,
    String? windowId,
    String? promptText,
    String? language,
    DateTime? expiresAt,
    String? message,
    int? pendingCount,
    bool? captureStopped,
  }) => SpokenApprovalState(
    approvalId: approvalId,
    digest: digest,
    threadId: threadId,
    toolLabel: toolLabel,
    phase: phase ?? this.phase,
    windowId: windowId ?? this.windowId,
    promptText: promptText ?? this.promptText,
    language: language ?? this.language,
    expiresAt: expiresAt ?? this.expiresAt,
    message: message ?? this.message,
    pendingCount: pendingCount ?? this.pendingCount,
    captureStopped: captureStopped ?? this.captureStopped,
  );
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
    required this._pause,
  }) {
    if (_audio case final DuplexVoiceAudio duplex) {
      duplex.setRouteLostHandler(_handleRouteLost);
    }
  }

  static VoiceInput? available({
    required Uri daemon,
    required String token,
    required http.Client httpClient,
    required void Function(String) onFinal,
    required String? Function(String) onVoiceTurn,
    required void Function(String) onDraft,
    VoiceAudio? audio,
    WebSocketChannelFactory? channelFactory,
    Future<void> Function(Duration)? pause,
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
            pause: pause ?? Future<void>.delayed,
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

  /// Waits for a duration: how long a stand-in caption, which has no audio,
  /// stays current. Replaceable so tests need no real time.
  final Future<void> Function(Duration) _pause;

  bool enabled = false;
  bool conversationEnabled = false;
  bool realtimeEnabled = false;
  bool spokenApprovalEnabled = false;
  bool handsFree = false;
  bool realtimeCall = false;
  String? threadId;
  VoiceLanguage language = VoiceLanguage.automatic;
  String preview = '';
  String? error;

  /// A realtime call that failed may be started again, but only by the Profile:
  /// nothing reconnects by itself.
  bool retryAvailable = false;

  /// The local engine the daemon offers instead, after a failed realtime call.
  String? fallbackProviderId;
  String? _providerOverride;
  String? _retryProvider;
  String? safetyStopReason;
  int playbackEpoch = 0;
  int ignoredLateAudioFrames = 0;

  bool get safetyPaused => safetyStopReason != null;

  String get microphoneStateLabel {
    if (safetyPaused) return 'Safety paused';
    if (muted || _approvalHeld) return 'Mic muted';
    if (_stage == _Stage.opening) return 'Connecting mic';
    if (listening || (realtimeCall && active && !muted)) return 'Mic live';
    return 'Mic off';
  }

  late final ProfileClient _profileClient = ProfileClient(daemon, httpClient);
  String? _voiceSessionId;
  String? get voiceSessionId => _voiceSessionId;
  SpokenApprovalState? _spokenApproval;
  SpokenApprovalState? get spokenApproval => _spokenApproval;

  /// Whether the Profile muted Voice mode: listening stays paused, and the
  /// screen stays open, until [unmute].
  bool muted = false;

  /// Whether an Approval waits in the Thread during Voice mode: listening
  /// stays paused, as for [mute], until [releaseApproval].
  bool get approvalHeld => _approvalHeld;
  bool _approvalHeld = false;

  /// The microphone input level from 0 to 1 while listening, else 0.
  final ValueNotifier<double> level = ValueNotifier<double>(0);

  /// The sentence being spoken, or null. Its caption should appear when it
  /// starts playing; `duration` paces the reveal.
  VoiceSentence? currentSentence;

  /// Index of the last sentence whose clip played to the end in this reply, or
  /// -1. After an interrupt this marks where the Profile stopped listening.
  int lastFinishedIndex = -1;

  /// The request id of the turn whose reply is being fetched or played.
  String? _replyRequestId;

  _Stage _stage = _Stage.idle;
  String? _activeRealtimeTurnId;
  int _realtimeHeardOffset = 0;
  final ListQueue<_Clip> _clips = ListQueue<_Clip>();
  final ListQueue<
    ({int epoch, Uint8List pcm, int sampleRateHz, String? turnId, String? text})
  >
  _realtimeOutQueue =
      ListQueue<
        ({
          int epoch,
          Uint8List pcm,
          int sampleRateHz,
          String? turnId,
          String? text,
        })
      >();
  bool _streamDone = false;
  bool _draining = false;
  bool _drainingRealtime = false;
  bool _realtimeReady = false;
  int _surfaceViewSeq = 0;
  bool _hasSurfaceView = false;
  Map<String, Object?>? _surfaceShown;
  Completer<void>? _drainWaiter;
  WebSocketChannel? _socket;
  StreamSubscription<Object?>? _subscription;
  Completer<void>? _replyAbort;
  Timer? _decisionWindowTimer;
  int _captureRun = 0;
  int _replyRun = 0;
  int _approvalRun = 0;
  int _ruleRun = 0;
  int _sessionCounter = 0;
  bool _promptInterrupted = false;
  bool _ruleInterrupted = false;
  bool _disposed = false;

  bool get active => _stage != _Stage.idle;
  bool get listening => _stage == _Stage.listening;
  bool get microphoneOpen => _stage == _Stage.opening || listening;
  bool get speaking => _stage == _Stage.speaking;

  /// Whether Voice mode is paused by [mute], with the microphone closed.
  bool get paused => _stage == _Stage.paused;

  /// How long a stand-in caption stays current: long enough to read.
  static Duration standInHold(String text) =>
      Duration(milliseconds: math.min(4000, 900 + 40 * text.length));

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
      if (body is Map<String, Object?>) {
        final bool hasRealtime = body['realtime'] == true;
        final bool hasDictation = body['dictation'] == true;
        final bool hasConversation =
            body['conversation'] == true || hasRealtime;
        if (hasDictation || hasRealtime) {
          enabled = true;
          realtimeEnabled = hasRealtime;
          conversationEnabled = hasConversation;
          spokenApprovalEnabled = body['spokenApproval'] == true;
          notifyListeners();
        }
      }
    } on Exception {
      // The Thread reports its own connection state.
    }
  }

  Future<void> start({bool handsFree = false}) async {
    // Only the retry that asked for the backup engine uses it, even when this
    // start goes no further.
    _providerOverride = _retryProvider;
    _retryProvider = null;
    if (!enabled ||
        _disposed ||
        active ||
        (handsFree && !conversationEnabled)) {
      return;
    }
    this.handsFree = handsFree;
    _voiceSessionId = handsFree
        ? 'vs-${DateTime.now().microsecondsSinceEpoch}-${++_sessionCounter}'
        : null;
    muted = false;
    safetyStopReason = null;
    retryAvailable = false;
    fallbackProviderId = null;
    if (handsFree && realtimeEnabled) {
      await _openRealtimeCall();
    } else {
      realtimeCall = false;
      await _openRecording();
    }
  }

  /// Starts a new realtime call after one failed, on the same engine or, with
  /// [useFallback], on the local engine the daemon offered.
  Future<void> retryCall({bool useFallback = false}) async {
    if (!retryAvailable || active) return;
    _retryProvider = useFallback ? fallbackProviderId : null;
    await start(handsFree: true);
  }

  void _realtimeFailed(
    String message, {
    required bool retryable,
    String? fallback,
  }) {
    _fail(message);
    retryAvailable = retryable;
    fallbackProviderId = fallback;
    notifyListeners();
  }

  void _handleRouteLost() {
    if (_disposed || !active || !handsFree || safetyPaused) return;
    safetyStop(
      'route_lost',
      message: 'Audio route disconnected. Tap Resume voice when ready.',
    );
  }

  /// Tells a realtime call what this device shows of the Thread's Surfaces
  /// (`null` when none is visible) so spoken references such as "the second
  /// one" mean what is on this screen. The view is local to this call: it holds
  /// ids, order, filters and selection, never typed field values.
  void reportSurfaceView(Map<String, Object?>? shown) {
    if (_hasSurfaceView && jsonEncode(shown) == jsonEncode(_surfaceShown)) {
      return;
    }
    _hasSurfaceView = true;
    _surfaceShown = shown;
    _sendSurfaceView();
  }

  void _sendSurfaceView() {
    if (!realtimeCall || !_realtimeReady || !_hasSurfaceView) return;
    _socket?.sink.add(
      jsonEncode(<String, Object?>{
        'type': 'surface_view',
        'seq': ++_surfaceViewSeq,
        'shown': _surfaceShown,
      }),
    );
  }

  void _flushAudioPlayback() {
    if (_audio case final DuplexVoiceAudio duplex) {
      duplex.flushPlayback();
    } else {
      _audio.interrupt();
    }
  }

  Future<void> _openRealtimeCall() async {
    final int captureRun = ++_captureRun;
    realtimeCall = true;
    _realtimeReady = false;
    _surfaceViewSeq = 0;
    _stage = _Stage.opening;
    error = null;
    preview = '';
    playbackEpoch = 0;
    ignoredLateAudioFrames = 0;
    _realtimeOutQueue.clear();
    notifyListeners();
    try {
      await _audio.start(
        (Uint8List chunk) {
          if (_captureRun != captureRun ||
              muted ||
              safetyPaused ||
              _approvalHeld) {
            return;
          }
          level.value = _pcmLevel(chunk);
          _socket?.sink.add(chunk);
        },
        () {
          if (_captureRun == captureRun && handsFree && active) {
            safetyStop(
              'route_lost',
              message: 'Microphone interrupted safely. Tap Resume voice to continue.',
            );
          }
        },
      );
      if (_captureRun != captureRun) return;
      final WebSocketChannel socket = _channelFactory(
        deriveWebSocketUri(daemon).replace(path: '/voice/realtime'),
      );
      _socket = socket;
      _subscription = socket.stream.listen(
        (Object? event) {
          if (_captureRun == captureRun) _readRealtime(event, captureRun);
        },
        onError: (Object _) {
          if (_captureRun == captureRun) {
            _fail('Could not connect to realtime voice engine.');
          }
        },
        onDone: () {
          if (_captureRun == captureRun && !safetyPaused) {
            _realtimeFailed(
              'Realtime voice connection closed.',
              retryable: true,
            );
          }
        },
      );
      await socket.ready;
      if (_captureRun != captureRun) return;
      socket.sink.add(
        jsonEncode(<String, Object>{
          'type': 'start',
          'token': token,
          'language': language.code,
          'threadId': ?threadId,
          'providerId': ?_providerOverride,
          'sampleRateHz': 16000,
          'frameMs': 20,
          'clientAec': true,
          'jitterBufferMs': 40,
        }),
      );
    } on Object {
      if (_captureRun == captureRun) {
        _fail(
          'Could not open realtime voice. Check microphone permissions and connectivity.',
        );
      }
    }
  }

  void _readRealtime(Object? raw, int captureRun) {
    try {
      if (raw is! String) throw const FormatException('Expected voice event');
      final Object? event = jsonDecode(raw);
      if (event is! Map<String, Object?>) {
        throw const FormatException('Invalid voice event');
      }
      switch (event['type']) {
        case 'ready':
          playbackEpoch = (event['playbackEpoch'] as num?)?.toInt() ?? 0;
          _stage = muted || safetyPaused ? _Stage.paused : _Stage.listening;
          _realtimeReady = true;
          _sendSurfaceView();
          notifyListeners();
        case 'transcript_partial':
          if (event['text'] case final String text) {
            preview = text;
            notifyListeners();
          }
        case 'transcript_final':
          if (event['turnId'] case final String turnId) {
            _activeRealtimeTurnId = turnId;
            _realtimeHeardOffset = 0;
          }
          if (event['text'] case final String text) {
            preview = text;
            notifyListeners();
          }
        // Spoken work the daemon routed to the Thread's Agent: the
        // acknowledgment after admission, a clarifying question, and the
        // grounded result shown exactly, also when it cannot be spoken.
        case 'work_status':
          if (event['caption'] case final String caption) {
            preview = caption;
            notifyListeners();
          }
        case 'clarify':
          if (event['question'] case final String question) {
            preview = question;
            notifyListeners();
          }
        // What a spoken cancellation did: cancelled, already done, or an
        // effect that cannot be undone.
        case 'work_cancelled':
          if (event['caption'] case final String caption) {
            preview = caption;
            notifyListeners();
          }
        // The Profile ended the call by voice: end it here too. Admitted
        // work stays in the Thread.
        case 'call_ended':
          _end();
          notifyListeners();
        // A hands-free decision on a pending Approval, read back and listened
        // for by the daemon. Touch controls stay available throughout.
        case 'approval_window':
          _realtimeApprovalWindow(event);
        case 'approval_decision':
          _realtimeApprovalDecision(event);
        case 'work_result':
          if (event['display'] case final String display
              when display.isNotEmpty) {
            preview = display;
            notifyListeners();
          } else if (event['speech'] case {'text': final String text}) {
            preview = text;
            notifyListeners();
          }
        case 'flush':
        case 'interrupted':
          final int nextEpoch =
              (event['playbackEpoch'] as num?)?.toInt() ?? (playbackEpoch + 1);
          if (nextEpoch >= playbackEpoch) {
            playbackEpoch = nextEpoch;
            _realtimeOutQueue.clear();
            _flushAudioPlayback();
            currentSentence = null;
            _stage = muted || safetyPaused ? _Stage.paused : _Stage.listening;
            notifyListeners();
          }
        case 'safety_stop':
          final String reason = event['reason'] as String? ?? 'provider_failed';
          if (!safetyPaused) {
            safetyStop(
              reason,
              message:
                  'Voice paused safely ($reason). Tap Resume voice when ready.',
            );
          }
        case 'audio_out':
          final int epoch =
              (event['playbackEpoch'] as num?)?.toInt() ?? playbackEpoch;
          if (safetyPaused || epoch < playbackEpoch) {
            ignoredLateAudioFrames++;
            return;
          }
          final String? pcmBase64 = event['pcm16Base64'] as String?;
          if (pcmBase64 == null || pcmBase64.isEmpty) return;
          final int rate = (event['sampleRateHz'] as num?)?.toInt() ?? 16000;
          final String? frameTurnId = event['turnId'] as String?;
          if (frameTurnId != null && frameTurnId != _activeRealtimeTurnId) {
            _activeRealtimeTurnId = frameTurnId;
            _realtimeHeardOffset = 0;
          }
          _realtimeOutQueue.add((
            epoch: epoch,
            pcm: base64Decode(pcmBase64),
            sampleRateHz: rate,
            turnId: frameTurnId ?? _activeRealtimeTurnId,
            text: event['text'] as String?,
          ));
          unawaited(_drainRealtimeAudio(captureRun));
        case 'error':
          final String message =
              event['message'] as String? ?? 'Realtime voice failed.';
          _realtimeFailed(
            message,
            retryable: event['retryable'] == true,
            fallback: event['fallbackProviderId'] as String?,
          );
      }
    } on FormatException {
      _fail('Could not read the realtime voice response.');
    }
  }

  Future<void> _drainRealtimeAudio(int captureRun) async {
    if (_drainingRealtime) return;
    _drainingRealtime = true;
    try {
      while (_captureRun == captureRun &&
          !safetyPaused &&
          _realtimeOutQueue.isNotEmpty) {
        final ({
          int epoch,
          Uint8List pcm,
          int sampleRateHz,
          String? turnId,
          String? text,
        })
        frame = _realtimeOutQueue.removeFirst();
        if (frame.epoch < playbackEpoch) {
          ignoredLateAudioFrames++;
          continue;
        }
        if (_stage != _Stage.speaking) {
          _stage = _Stage.speaking;
          notifyListeners();
        }
        if (_audio case final DuplexVoiceAudio duplex) {
          await duplex.playPcmChunk(frame.pcm, frame.sampleRateHz);
        } else {
          await _audio.play(wrapPcm16AsWav(frame.pcm, frame.sampleRateHz));
        }
        if (_captureRun == captureRun &&
            !safetyPaused &&
            frame.epoch == playbackEpoch &&
            frame.text != null) {
          _realtimeHeardOffset += frame.text!.length;
          _socket?.sink.add(
            jsonEncode(<String, Object?>{
              'type': 'playback_ack',
              'turnId': ?frame.turnId,
              'playbackEpoch': frame.epoch,
              'heardOffset': _realtimeHeardOffset,
              'heardText': frame.text,
            }),
          );
        }
      }
      if (_captureRun == captureRun &&
          !safetyPaused &&
          _realtimeOutQueue.isEmpty &&
          _stage == _Stage.speaking) {
        _socket?.sink.add(
          jsonEncode(<String, Object?>{
            'type': 'playback_done',
            'turnId': ?_activeRealtimeTurnId,
            'playbackEpoch': playbackEpoch,
          }),
        );
        _stage = muted || _approvalHeld ? _Stage.paused : _Stage.listening;
        notifyListeners();
      }
    } on Object {
      if (_captureRun == captureRun && !safetyPaused) {
        _replyFailed('Alfred could not play the realtime audio reply.');
      }
    } finally {
      _drainingRealtime = false;
    }
  }

  Future<void> _openRecording({String? approvalWindowId}) async {
    final int captureRun = ++_captureRun;
    _stage = _Stage.opening;
    error = null;
    preview = '';
    notifyListeners();
    try {
      await _audio.start(
        (Uint8List chunk) {
          if (_captureRun == captureRun && listening) {
            _socket?.sink.add(chunk);
            level.value = _pcmLevel(chunk);
          }
        },
        () {
          if (_captureRun == captureRun) _fail('Microphone capture stopped.');
        },
      );
      if (_captureRun != captureRun) return;
      final WebSocketChannel socket = _channelFactory(
        deriveWebSocketUri(daemon).replace(path: '/voice'),
      );
      _socket = socket;
      _subscription = socket.stream.listen(
        (Object? event) {
          if (_captureRun == captureRun) _read(event);
        },
        onError: (Object _) {
          if (_captureRun == captureRun) {
            _fail('Could not connect to local speech recognition.');
          }
        },
        onDone: () {
          if (_captureRun == captureRun) {
            _fail('The recording connection closed.');
          }
        },
      );
      await socket.ready;
      if (_captureRun != captureRun) return;
      socket.sink.add(
        jsonEncode(<String, Object>{
          'type': 'start',
          'token': token,
          'language': language.code,
          'mode': handsFree ? 'voice' : 'dictation',
          if (approvalWindowId != null && _voiceSessionId != null)
            'voiceSessionId': _voiceSessionId!,
          'approvalWindowId': ?approvalWindowId,
        }),
      );
    } on Object {
      if (_captureRun == captureRun) {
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
          final String? windowId = switch (event) {
            {'approvalWindowId': final String id} => id,
            _ => null,
          };
          final SpokenApprovalState? approvalState = _spokenApproval;
          if (approvalState != null &&
              approvalState.phase == SpokenApprovalPhase.listeningForDecision &&
              approvalState.windowId != null) {
            if (windowId != null && windowId != approvalState.windowId) {
              return;
            }
            unawaited(_submitSpokenApprovalDecision(text.trim(), detected));
            return;
          }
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

  static final RegExp _ruleCommandHintPattern = RegExp(
    r'\b(?:what is allowed|what\x27s allowed|what (?:action )?rules|what (?:actions? )?have i remembered|which (?:actions?|rules)|list (?:my )?(?:standing |action |approval )?rules|show (?:my )?(?:standing |action |approval )?rules|cosa e permesso|cos\x27e permesso|quali regole|cosa ho ricordato|quali azioni|elenca (?:le |le mie )?regole|mostra (?:le |le mie )?regole|revoke|stop remembering|restore (?:the )?default|use (?:the )?default|reset (?:the )?(?:rule|preference)|always ask|require a fresh decision|ask (?:me )?every time|never skip asking|standing approval|revoca|smetti di ricordare|ripristina|usa predefinit|chiedi sempre|richiedi .*conferma|approvazione permanente|(?:delete|remove|forget|cancella|rimuovi|dimentica).*\b(?:rule|rules|preference|preferences|regola|regole|preferenza|preferenze))\b',
  );

  static bool _looksLikeVoiceRuleCommand(String text) {
    final String normalized = text
        .toLowerCase()
        .replaceAll('è', 'e')
        .replaceAll('é', 'e')
        .replaceAll('ù', 'u')
        .replaceAll('’', "'")
        .trim();
    return _ruleCommandHintPattern.hasMatch(normalized);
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
    _captureRun++;
    _closeRecording();
    if (spokenApprovalEnabled && _looksLikeVoiceRuleCommand(text)) {
      _stage = _Stage.waiting;
      notifyListeners();
      unawaited(_handleSpokenRuleCommand(text, detectedLanguage));
      return;
    }
    _dispatchVoiceTurn(text, detectedLanguage);
  }

  void _dispatchVoiceTurn(String text, String? detectedLanguage) {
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

  Future<void> _handleSpokenRuleCommand(
    String text,
    String? detectedLanguage,
  ) async {
    final int ruleRun = ++_ruleRun;
    _ruleInterrupted = false;
    final String sessionId = _voiceSessionId ?? 'rule-${++_sessionCounter}';
    final String fallbackLanguage =
        detectedLanguage ??
        (PlatformDispatcher.instance.locale.languageCode == 'it' ? 'it' : 'en');
    VoiceRuleCommandResponse? result;
    try {
      result = await _profileClient.submitVoiceRuleCommand(
        token,
        voiceSessionId: sessionId,
        transcript: text,
        isFinal: true,
        source: 'asr_final',
        language: language.code,
        fallbackLanguage: fallbackLanguage,
        muted: muted,
        speak: conversationEnabled,
      );
    } on Object {
      result = null;
    }

    if (_disposed || !active || !handsFree || ruleRun != _ruleRun) return;
    if (result == null) {
      _dispatchVoiceTurn(text, detectedLanguage);
      return;
    }
    if (!result.handled) {
      _dispatchVoiceTurn(text, detectedLanguage);
      return;
    }

    preview = result.message;
    notifyListeners();
    await _playVoiceApprovalSentences(
      result.sentences,
      cancelled: () =>
          _disposed ||
          !active ||
          !handsFree ||
          muted ||
          _ruleInterrupted ||
          ruleRun != _ruleRun,
    );
    if (_disposed || !active || !handsFree || ruleRun != _ruleRun) return;
    await _afterReply();
  }

  /// One request per reply: the daemon streams newline-delimited JSON frames,
  /// each a sentence with its caption text, WAV audio and duration, and the
  /// client plays the clips back to back while later ones are still arriving.
  Future<void> _playReply(
    String requestId,
    String language,
    String fallbackLanguage,
  ) async {
    final int replyRun = ++_replyRun;
    final Completer<void> abort = Completer<void>();
    _replyAbort = abort;
    _clips.clear();
    _streamDone = false;
    currentSentence = null;
    lastFinishedIndex = -1;
    _replyRequestId = requestId;
    try {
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
      final http.StreamedResponse response = await httpClient.send(request);
      if (_replyRun != replyRun) return;
      if (response.statusCode == 204) {
        await _afterReply();
        return;
      }
      if (response.statusCode != 200) {
        _replyFailed(
          'Alfred could not play the reply. Check the Thread for details.',
        );
        return;
      }
      await for (final String line
          in response.stream
              .transform(utf8.decoder)
              .transform(const LineSplitter())) {
        if (_replyRun != replyRun) return;
        if (line.isEmpty) continue;
        switch (jsonDecode(line)) {
          case {
            'type': 'sentence',
            'index': final int index,
            'text': final String text,
            'durationMs': final int durationMs,
            'audio': final String? audio,
          }:
            _clips.add(
              _Clip(
                VoiceSentence(
                  index: index,
                  text: text,
                  duration: Duration(milliseconds: durationMs),
                ),
                audio == null ? null : base64Decode(audio),
              ),
            );
            unawaited(_drainClips(replyRun));
          case {'type': 'done'}:
            _streamDone = true;
          case {'type': 'error'}:
            if (_replyRun == replyRun) {
              _replyFailed(
                'Alfred could not play the whole reply. '
                'Check the Thread for the text.',
              );
            }
            return;
          default:
            throw const FormatException('Unknown reply frame');
        }
      }
      if (_replyRun != replyRun) return;
      _streamDone = true;
      await _drainClips(replyRun);
    } on Object {
      if (_replyRun == replyRun) {
        _replyFailed('Alfred could not play the reply.');
      }
    } finally {
      if (identical(_replyAbort, abort)) _replyAbort = null;
    }
  }

  /// After a reply, listens again unless the Profile muted Voice mode.
  Future<void> _afterReply() async {
    if (muted || _approvalHeld) {
      _stage = _Stage.paused;
      notifyListeners();
      return;
    }
    final SpokenApprovalState? approval = _spokenApproval;
    if (approval != null && approval.phase != SpokenApprovalPhase.accepted) {
      _stage = _Stage.waiting;
      notifyListeners();
      return;
    }
    await _openRecording();
  }

  /// Plays queued clips in order. Safe to call whenever a clip arrives.
  Future<void> _drainClips(int replyRun) async {
    if (_draining) return;
    _draining = true;
    try {
      while (_replyRun == replyRun && _clips.isNotEmpty) {
        final _Clip clip = _clips.removeFirst();
        currentSentence = clip.sentence;
        _stage = _Stage.speaking;
        notifyListeners();
        final Uint8List? audio = clip.audio;
        if (audio != null) {
          await _audio.play(audio);
        } else {
          await _pause(standInHold(clip.sentence.text));
        }
        if (_replyRun != replyRun) return;
        lastFinishedIndex = clip.sentence.index;
      }
      if (_replyRun != replyRun) return;
      if (_streamDone) {
        currentSentence = null;
        await _afterReply();
      } else {
        _stage = _Stage.waiting;
        notifyListeners();
      }
    } on Object {
      if (_replyRun == replyRun) {
        _replyFailed('Alfred could not play the reply.');
      }
    } finally {
      _draining = false;
      final Completer<void>? waiter = _drainWaiter;
      if (waiter != null && !waiter.isCompleted) waiter.complete();
      _drainWaiter = null;
    }
    // A clip may have arrived while the last one finished.
    if (_replyRun == replyRun && _clips.isNotEmpty) await _drainClips(replyRun);
  }

  void stop() {
    if (!listening) return;
    _stage = _Stage.finalizing;
    _audio.stop();
    _socket?.sink.add('{"type":"stop"}');
    notifyListeners();
  }

  /// Stops Alfred speaking and, unless Muted, opens the microphone again. The
  /// Thread keeps the whole reply and shows an Interrupted marker after the
  /// last sentence that played to the end. Does nothing unless a reply is
  /// being spoken, including the gap while its next sentence is synthesized.
  void interrupt() {
    if (realtimeCall) {
      if (!active || safetyPaused) return;
      final int interruptedEpoch = playbackEpoch;
      playbackEpoch++;
      _realtimeOutQueue.clear();
      _flushAudioPlayback();
      currentSentence = null;
      _socket?.sink.add(
        jsonEncode(<String, Object?>{
          'type': 'playback_ack',
          'turnId': ?_activeRealtimeTurnId,
          'playbackEpoch': interruptedEpoch,
          'heardOffset': _realtimeHeardOffset,
          'completed': false,
        }),
      );
      _socket?.sink.add(
        jsonEncode(<String, String>{'type': 'interrupt', 'reason': 'user_tap'}),
      );
      _stage = (muted || _approvalHeld) ? _Stage.paused : _Stage.listening;
      notifyListeners();
      return;
    }
    if (_spokenApproval?.phase == SpokenApprovalPhase.readingPrompt) {
      _promptInterrupted = true;
      currentSentence = null;
      _audio.interrupt();
      return;
    }
    if (speaking && _replyRequestId == null) {
      _ruleInterrupted = true;
      currentSentence = null;
      _audio.interrupt();
      return;
    }
    final bool betweenSentences =
        _stage == _Stage.waiting &&
        _replyAbort != null &&
        lastFinishedIndex >= 0;
    if (!speaking && !betweenSentences) return;
    final String? requestId = _replyRequestId;
    if (requestId != null) {
      unawaited(_reportInterruption(requestId, lastFinishedIndex));
    }
    _replyAbort?.complete();
    _replyAbort = null;
    _clips.clear();
    currentSentence = null;
    _audio.interrupt();
    if (muted || _approvalHeld) {
      _replyRun++;
      _captureRun++;
      _replyAbort?.complete();
      _replyAbort = null;
      _stage = _Stage.paused;
      notifyListeners();
    } else {
      _replyRun++;
      unawaited(_openRecording());
    }
  }

  /// Tells the daemon where the Profile stopped listening, so the Thread
  /// keeps the marker on every device and the Agent hears of it with the next
  /// turn. A failure only loses the marker: the Profile has moved on.
  Future<void> _reportInterruption(String requestId, int afterSentence) async {
    try {
      await httpClient.post(
        daemon.resolve('/voice/interrupt'),
        headers: <String, String>{
          'authorization': 'Bearer $token',
          'content-type': 'application/json',
        },
        body: jsonEncode(<String, Object>{
          'requestId': requestId,
          'afterSentence': afterSentence,
        }),
      );
    } on Object {
      // The Thread reports its own connection state.
    }
  }

  /// Pauses listening in Voice mode without leaving it. A reply being
  /// fetched or played carries on, and listening stays paused after it.
  void mute() {
    if (!handsFree || !active || muted) return;
    muted = true;
    if (realtimeCall) {
      _socket?.sink.add(
        jsonEncode(<String, Object>{'type': 'mute', 'muted': true}),
      );
      _closeMicOnly();
      _stage = _Stage.paused;
      notifyListeners();
      return;
    }
    if (microphoneOpen) {
      _captureRun++;
      _closeRecording();
      _stage = _Stage.paused;
    }
    final SpokenApprovalState? approval = _spokenApproval;
    if (approval != null &&
        (approval.phase == SpokenApprovalPhase.checking ||
            approval.phase == SpokenApprovalPhase.readingPrompt ||
            approval.phase == SpokenApprovalPhase.listeningForDecision ||
            approval.phase == SpokenApprovalPhase.clarify)) {
      _approvalRun++;
      _cancelDecisionWindowTimer();
      _audio.interrupt();
      currentSentence = null;
      _spokenApproval = approval.copyWith(
        phase: SpokenApprovalPhase.muted,
        message: 'Voice mode is muted. Unmute or tap below to answer.',
        captureStopped: true,
      );
      _approvalHeld = true;
      _stage = _Stage.paused;
      if (_voiceSessionId != null) {
        unawaited(
          _profileClient
              .updateVoiceApprovalState(
                token,
                voiceSessionId: _voiceSessionId!,
                windowId: approval.windowId,
                muted: true,
                playbackActive: false,
              )
              .catchError((Object _) {}),
        );
      }
    }
    notifyListeners();
  }

  /// Synchronizes Voice mode with the Thread's pending Approvals.
  void syncApprovals({
    required String threadId,
    required List<Approval> approvals,
  }) {
    if (!handsFree || !active) return;
    // In a realtime call the daemon reads back and listens for decisions
    // itself; the cards keep their touch controls.
    if (realtimeCall) {
      if (approvals.isEmpty && _spokenApproval != null) {
        _spokenApproval = null;
        notifyListeners();
      }
      return;
    }
    if (approvals.isEmpty) {
      final bool wasSpoken = _spokenApproval != null;
      if (wasSpoken) {
        _clearSpokenApproval(notifyDaemon: true);
      }
      if (_approvalHeld) {
        releaseApproval();
      } else if (wasSpoken) {
        if (_replyAbort != null && !_draining) {
          _stage = _Stage.waiting;
          notifyListeners();
        } else if (!muted && _replyAbort == null && !_draining) {
          unawaited(_openRecording());
        } else {
          notifyListeners();
        }
      }
      return;
    }

    if (approvals.length > 1) {
      final SpokenApprovalState? current = _spokenApproval;
      if (current != null &&
          current.phase == SpokenApprovalPhase.multiplePending &&
          current.pendingCount == approvals.length &&
          current.approvalId == approvals.first.id) {
        holdForApproval();
        return;
      }
      _clearSpokenApproval(notifyDaemon: true);
      _spokenApproval = SpokenApprovalState(
        approvalId: approvals.first.id,
        digest: approvals.first.digest,
        threadId: threadId,
        toolLabel: approvals.first.toolLabel,
        phase: SpokenApprovalPhase.multiplePending,
        pendingCount: approvals.length,
        message:
            'Multiple approvals are waiting (${approvals.length}). Tap one below to answer.',
        captureStopped: true,
      );
      holdForApproval();
      return;
    }

    final Approval target = approvals.single;
    if (target.risk == ApprovalRisk.destructive) {
      final SpokenApprovalState? current = _spokenApproval;
      if (current != null &&
          current.phase == SpokenApprovalPhase.passwordRequired &&
          current.approvalId == target.id &&
          current.digest == target.digest) {
        holdForApproval();
        return;
      }
      _clearSpokenApproval(notifyDaemon: true);
      _cancelOrdinaryDialogueForPassword();
      _spokenApproval = SpokenApprovalState(
        approvalId: target.id,
        digest: target.digest,
        threadId: threadId,
        toolLabel: target.toolLabel,
        phase: SpokenApprovalPhase.passwordRequired,
        message:
            'Password required for "${target.toolLabel}". Voice capture stopped; enter your password below.',
        captureStopped: true,
      );
      holdForApproval();
      return;
    }

    if (muted) {
      final SpokenApprovalState? current = _spokenApproval;
      if (current != null &&
          current.phase == SpokenApprovalPhase.muted &&
          current.approvalId == target.id &&
          current.digest == target.digest) {
        holdForApproval();
        return;
      }
      _clearSpokenApproval(notifyDaemon: true);
      _spokenApproval = SpokenApprovalState(
        approvalId: target.id,
        digest: target.digest,
        threadId: threadId,
        toolLabel: target.toolLabel,
        phase: SpokenApprovalPhase.muted,
        message: 'Voice mode is muted. Unmute or tap below to answer.',
        captureStopped: true,
      );
      holdForApproval();
      return;
    }

    if (!spokenApprovalEnabled) {
      holdForApproval();
      return;
    }

    final SpokenApprovalState? existing = _spokenApproval;
    if (existing != null &&
        existing.approvalId == target.id &&
        existing.digest == target.digest &&
        existing.threadId == threadId &&
        existing.phase != SpokenApprovalPhase.muted) {
      return;
    }

    unawaited(_beginSpokenApproval(threadId: threadId, approval: target));
  }

  Future<void> _playVoiceApprovalSentences(
    List<VoiceApprovalSentence> sentences, {
    String? windowId,
    required bool Function() cancelled,
  }) async {
    final bool hasAudio = sentences.any((s) => s.audio != null);
    final String? sessionId = _voiceSessionId;
    if (hasAudio && windowId != null && sessionId != null) {
      unawaited(
        _profileClient
            .updateVoiceApprovalState(
              token,
              voiceSessionId: sessionId,
              windowId: windowId,
              playbackActive: true,
            )
            .catchError((Object _) {}),
      );
    }

    for (final VoiceApprovalSentence sentence in sentences) {
      if (cancelled()) break;
      if (sentence.audio != null) {
        currentSentence = VoiceSentence(
          index: sentence.index,
          text: sentence.text,
          duration: Duration(milliseconds: sentence.durationMs),
        );
        _stage = _Stage.speaking;
        notifyListeners();
        try {
          await _audio.play(base64Decode(sentence.audio!));
        } on Object {
          break;
        }
      }
    }
    currentSentence = null;

    if (hasAudio && windowId != null && sessionId != null) {
      try {
        await _profileClient.updateVoiceApprovalState(
          token,
          voiceSessionId: sessionId,
          windowId: windowId,
          playbackActive: false,
        );
      } on Object {
        // Decision endpoint revalidates playback state too.
      }
    }
  }

  Future<void> _beginSpokenApproval({
    required String threadId,
    required Approval approval,
  }) async {
    final int approvalRun = ++_approvalRun;
    final String sessionId =
        _voiceSessionId ??
        (_voiceSessionId =
            'vs-${DateTime.now().microsecondsSinceEpoch}-${++_sessionCounter}');
    if (microphoneOpen) {
      _captureRun++;
      _closeRecording();
      _stage = _Stage.waiting;
    }
    _approvalHeld = false;
    _spokenApproval = SpokenApprovalState(
      approvalId: approval.id,
      digest: approval.digest,
      threadId: threadId,
      toolLabel: approval.toolLabel,
      phase: SpokenApprovalPhase.checking,
    );
    notifyListeners();

    final String fallbackLanguage =
        PlatformDispatcher.instance.locale.languageCode == 'it' ? 'it' : 'en';
    VoiceApprovalPromptResponse? prompt;
    try {
      prompt = await _profileClient.requestVoiceApprovalPrompt(
        token,
        voiceSessionId: sessionId,
        threadId: threadId,
        approvalId: approval.id,
        digest: approval.digest,
        language: language.code,
        fallbackLanguage: fallbackLanguage,
        muted: muted,
      );
    } on Object {
      prompt = null;
    }

    if (_disposed || !active || !handsFree || approvalRun != _approvalRun) {
      return;
    }
    if (prompt == null) {
      _spokenApproval = null;
      holdForApproval();
      return;
    }

    if (!prompt.eligible) {
      final SpokenApprovalPhase mapped = switch (prompt.status) {
        VoiceApprovalWindowStatus.passwordRequired =>
          SpokenApprovalPhase.passwordRequired,
        VoiceApprovalWindowStatus.ownerOnly => SpokenApprovalPhase.ownerOnly,
        VoiceApprovalWindowStatus.voiceDisabled =>
          SpokenApprovalPhase.voiceDisabled,
        VoiceApprovalWindowStatus.multiplePending =>
          SpokenApprovalPhase.multiplePending,
        VoiceApprovalWindowStatus.muted => SpokenApprovalPhase.muted,
        VoiceApprovalWindowStatus.unavailable ||
        VoiceApprovalWindowStatus.eligible => SpokenApprovalPhase.unavailable,
      };
      if (mapped == SpokenApprovalPhase.passwordRequired) {
        _cancelOrdinaryDialogueForPassword();
      }
      _spokenApproval = SpokenApprovalState(
        approvalId: approval.id,
        digest: approval.digest,
        threadId: threadId,
        toolLabel: approval.toolLabel,
        phase: mapped,
        promptText: prompt.promptText,
        language: prompt.language,
        message: prompt.message,
        captureStopped: !prompt.captureAllowed,
      );
      holdForApproval();
      return;
    }

    if (muted) {
      _spokenApproval = SpokenApprovalState(
        approvalId: approval.id,
        digest: approval.digest,
        threadId: threadId,
        toolLabel: approval.toolLabel,
        phase: SpokenApprovalPhase.muted,
        message: 'Voice mode is muted. Unmute or tap below to answer.',
        captureStopped: true,
      );
      holdForApproval();
      return;
    }

    if (_draining) {
      final Completer<void> drain = Completer<void>();
      _drainWaiter = drain;
      await drain.future;
      if (_disposed || !active || !handsFree || approvalRun != _approvalRun) {
        return;
      }
    }

    _promptInterrupted = false;
    _spokenApproval = SpokenApprovalState(
      approvalId: approval.id,
      digest: approval.digest,
      threadId: threadId,
      toolLabel: approval.toolLabel,
      phase: SpokenApprovalPhase.readingPrompt,
      windowId: prompt.windowId,
      promptText: prompt.promptText,
      language: prompt.language,
      expiresAt: prompt.expiresAt,
      captureStopped: false,
    );
    notifyListeners();

    await _playVoiceApprovalSentences(
      prompt.sentences,
      windowId: prompt.windowId,
      cancelled: () =>
          _disposed ||
          !active ||
          !handsFree ||
          muted ||
          _promptInterrupted ||
          approvalRun != _approvalRun,
    );

    if (_disposed || !active || !handsFree || approvalRun != _approvalRun) {
      return;
    }

    if (muted) {
      _spokenApproval = _spokenApproval?.copyWith(
        phase: SpokenApprovalPhase.muted,
        message: 'Voice mode is muted. Unmute or tap below to answer.',
        captureStopped: true,
      );
      holdForApproval();
      return;
    }

    _spokenApproval = _spokenApproval?.copyWith(
      phase: SpokenApprovalPhase.listeningForDecision,
      captureStopped: false,
    );
    _armDecisionWindowTimer(approvalRun, prompt.expiresAt);
    await _openRecording(approvalWindowId: prompt.windowId);
  }

  Future<void> _submitSpokenApprovalDecision(
    String transcript,
    String? detectedLanguage,
  ) async {
    final SpokenApprovalState? state = _spokenApproval;
    final String? sessionId = _voiceSessionId;
    if (state == null || state.windowId == null || sessionId == null) return;
    final int approvalRun = _approvalRun;

    _captureRun++;
    _closeRecording();
    _spokenApproval = state.copyWith(
      phase: SpokenApprovalPhase.submittingDecision,
    );
    _stage = _Stage.waiting;
    notifyListeners();

    VoiceApprovalDecisionResponse? result;
    try {
      result = await _profileClient.submitVoiceApprovalDecision(
        token,
        voiceSessionId: sessionId,
        windowId: state.windowId!,
        threadId: state.threadId,
        approvalId: state.approvalId,
        digest: state.digest,
        transcript: transcript,
        isFinal: true,
        source: 'asr_final',
        language: detectedLanguage ?? language.code,
        speak: conversationEnabled,
      );
    } on Object {
      result = null;
    }

    if (_disposed || !active || !handsFree || approvalRun != _approvalRun) {
      return;
    }

    if (result != null && result.accepted) {
      _cancelDecisionWindowTimer();
      _spokenApproval = state.copyWith(
        phase: SpokenApprovalPhase.accepted,
        message: result.message,
      );
      notifyListeners();
      if (result.sentences.isNotEmpty) {
        await _playVoiceApprovalSentences(
          result.sentences,
          cancelled: () => _disposed || !active || !handsFree || muted,
        );
      }
      return;
    }

    final bool retryable =
        result != null &&
        result.clarify &&
        !muted &&
        (state.expiresAt == null ||
            DateTime.now().toUtc().isBefore(state.expiresAt!)) &&
        const <String>{
          'ambiguous_utterance',
          'unrelated_affirmation',
          'remember_forbidden',
          'remember_scope_unclear',
          'partial_transcript',
          'playback_active',
        }.contains(result.reason);

    if (retryable) {
      _spokenApproval = state.copyWith(
        phase: SpokenApprovalPhase.listeningForDecision,
        message: result.message,
        captureStopped: false,
      );
      notifyListeners();
      if (result.sentences.isNotEmpty) {
        await _playVoiceApprovalSentences(
          result.sentences,
          windowId: state.windowId,
          cancelled: () =>
              _disposed ||
              !active ||
              !handsFree ||
              muted ||
              approvalRun != _approvalRun,
        );
      }
      if (_disposed ||
          !active ||
          !handsFree ||
          muted ||
          approvalRun != _approvalRun) {
        return;
      }
      await _openRecording(approvalWindowId: state.windowId);
      return;
    }

    _cancelDecisionWindowTimer();
    final SpokenApprovalPhase terminalPhase = switch (result?.reason) {
      'password_required' => SpokenApprovalPhase.passwordRequired,
      'owner_only' => SpokenApprovalPhase.ownerOnly,
      'voice_disabled' => SpokenApprovalPhase.voiceDisabled,
      'multiple_pending' => SpokenApprovalPhase.multiplePending,
      'muted' => SpokenApprovalPhase.muted,
      _ => SpokenApprovalPhase.unavailable,
    };
    if (terminalPhase == SpokenApprovalPhase.passwordRequired) {
      _cancelOrdinaryDialogueForPassword();
    }
    _spokenApproval = state.copyWith(
      phase: terminalPhase,
      message:
          result?.message ??
          'Spoken approval could not be completed. Tap a button below.',
      captureStopped: true,
    );
    holdForApproval();
  }

  void _armDecisionWindowTimer(int approvalRun, DateTime? expiresAt) {
    _cancelDecisionWindowTimer();
    if (expiresAt == null) return;
    final Duration remaining = expiresAt.difference(DateTime.now().toUtc());
    void expire() {
      if (_disposed || !active || approvalRun != _approvalRun) return;
      final SpokenApprovalState? state = _spokenApproval;
      if (state == null ||
          state.phase != SpokenApprovalPhase.listeningForDecision) {
        return;
      }
      _captureRun++;
      _closeRecording();
      _spokenApproval = state.copyWith(
        phase: SpokenApprovalPhase.unavailable,
        message: 'The spoken decision window expired. Tap a button below.',
        captureStopped: true,
      );
      holdForApproval();
    }

    if (remaining <= Duration.zero) {
      expire();
      return;
    }
    _decisionWindowTimer = Timer(remaining, expire);
  }

  void _cancelDecisionWindowTimer() {
    _decisionWindowTimer?.cancel();
    _decisionWindowTimer = null;
  }

  void _cancelOrdinaryDialogueForPassword() {
    _replyRun++;
    _captureRun++;
    _replyAbort?.complete();
    _replyAbort = null;
    _clips.clear();
    currentSentence = null;
    _audio.interrupt();
    _closeRecording();
  }

  void _clearSpokenApproval({bool notifyDaemon = false}) {
    _cancelDecisionWindowTimer();
    final SpokenApprovalState? prev = _spokenApproval;
    _spokenApproval = null;
    _approvalRun++;
    if (prev?.phase == SpokenApprovalPhase.readingPrompt) {
      _audio.interrupt();
      currentSentence = null;
    }
    if (prev?.phase == SpokenApprovalPhase.listeningForDecision) {
      _captureRun++;
      _closeRecording();
    }
    if (notifyDaemon && prev?.windowId != null && _voiceSessionId != null) {
      unawaited(
        _profileClient
            .updateVoiceApprovalState(
              token,
              voiceSessionId: _voiceSessionId!,
              windowId: prev!.windowId,
              cancelled: true,
            )
            .catchError((Object _) {}),
      );
    }
  }

  /// Pauses listening while an Approval waits in the Thread, so nothing is
  /// answered by speech. A reply being fetched or played carries on.
  void holdForApproval() {
    if (!handsFree || !active) return;
    final bool changed = !_approvalHeld;
    _approvalHeld = true;
    if (microphoneOpen) {
      _captureRun++;
      _closeRecording();
      _stage = _Stage.paused;
      notifyListeners();
      return;
    }
    if (changed) notifyListeners();
  }

  /// Ends [holdForApproval]: listening resumes now, or when the reply that is
  /// still playing finishes, unless the Profile muted Voice mode.
  void releaseApproval() {
    if (!_approvalHeld) return;
    _approvalHeld = false;
    if (paused && !muted && _replyAbort == null && !_draining) {
      unawaited(_openRecording());
    } else {
      notifyListeners();
    }
  }

  /// Shows a realtime call's spoken decision window as the daemon reports it:
  /// read back, open for a decision, unavailable by voice, or closed.
  void _realtimeApprovalWindow(Map<String, Object?> event) {
    final String? approvalId = event['approvalId'] as String?;
    if (approvalId == null) return;
    final SpokenApprovalState? current =
        _spokenApproval?.approvalId == approvalId ? _spokenApproval : null;
    final String state = event['state'] as String? ?? '';
    if (state == 'closed') {
      final String reason = event['reason'] as String? ?? '';
      if (current != null) {
        _spokenApproval = switch (reason) {
          'muted' => current.copyWith(phase: SpokenApprovalPhase.muted),
          // The accepted decision stays shown until the Approval resolves.
          'decided' => current,
          _ => null,
        };
        notifyListeners();
      }
      return;
    }
    final SpokenApprovalPhase phase = switch (state) {
      'reading' => SpokenApprovalPhase.readingPrompt,
      'open' => SpokenApprovalPhase.listeningForDecision,
      _ => switch (event['status'] as String?) {
        'password_required' => SpokenApprovalPhase.passwordRequired,
        'owner_only' => SpokenApprovalPhase.ownerOnly,
        'voice_disabled' => SpokenApprovalPhase.voiceDisabled,
        'multiple_pending' => SpokenApprovalPhase.multiplePending,
        'muted' => SpokenApprovalPhase.muted,
        _ => SpokenApprovalPhase.unavailable,
      },
    };
    final int? expiresInMs = (event['expiresInMs'] as num?)?.toInt();
    _spokenApproval = SpokenApprovalState(
      approvalId: approvalId,
      digest: event['digest'] as String? ?? current?.digest ?? '',
      threadId: event['threadId'] as String? ?? current?.threadId ?? '',
      toolLabel: event['toolLabel'] as String? ?? current?.toolLabel ?? '',
      phase: phase,
      windowId: event['windowId'] as String? ?? current?.windowId,
      promptText: event['promptText'] as String? ?? current?.promptText,
      language: event['language'] as String? ?? current?.language,
      expiresAt: expiresInMs == null
          ? current?.expiresAt
          : DateTime.now().add(Duration(milliseconds: expiresInMs)),
      message: event['message'] as String?,
      captureStopped: phase == SpokenApprovalPhase.passwordRequired,
    );
    notifyListeners();
  }

  /// What the daemon made of the Profile's spoken decision: accepted, or
  /// a request to say it clearly while the window stays open.
  void _realtimeApprovalDecision(Map<String, Object?> event) {
    final SpokenApprovalState? current = _spokenApproval;
    if (current == null || current.approvalId != event['approvalId']) return;
    _spokenApproval = current.copyWith(
      phase: event['accepted'] == true
          ? SpokenApprovalPhase.accepted
          : SpokenApprovalPhase.clarify,
      message: event['message'] as String? ?? '',
    );
    notifyListeners();
  }

  /// Safety stop triggered by lock, backgrounding, or audio-route loss:
  /// stops capture & playback, discards buffered audio, preserves Thread,
  /// respects mute, and requires a deliberate [resumeFromSafety] tap.
  void safetyStop(String reason, {String? message}) {
    if (!handsFree || !active || safetyPaused) return;
    safetyStopReason = reason;
    error =
        message ??
        'Voice paused safely ($reason). Tap Resume voice when ready.';
    playbackEpoch++;
    _realtimeOutQueue.clear();
    _flushAudioPlayback();
    currentSentence = null;
    level.value = 0;
    preview = '';
    if (realtimeCall) {
      _socket?.sink.add(
        jsonEncode(<String, String>{'type': 'safety_stop', 'reason': reason}),
      );
      _closeMicOnly();
    } else {
      _captureRun++;
      _closeRecording();
    }
    _stage = _Stage.paused;
    notifyListeners();
  }

  /// Deliberate user resume after [safetyStop]. Never runs automatically.
  Future<void> resumeFromSafety() async {
    if (!handsFree || !active || !safetyPaused) return;
    safetyStopReason = null;
    error = null;
    muted = false;
    if (realtimeCall) {
      final int run = _captureRun;
      _socket?.sink.add(jsonEncode(<String, String>{'type': 'resume'}));
      try {
        await _audio.start(
          (Uint8List chunk) {
            if (_captureRun != run || muted || safetyPaused || _approvalHeld) {
              return;
            }
            level.value = _pcmLevel(chunk);
            _socket?.sink.add(chunk);
          },
          () {
            if (_captureRun == run && handsFree && active) {
              safetyStop(
                'route_lost',
                message:
                    'Audio route disconnected. Tap Resume voice when ready.',
              );
            }
          },
        );
        if (_captureRun == run && !safetyPaused && !muted) {
          _stage = _Stage.listening;
          notifyListeners();
        }
      } on Object {
        await _openRealtimeCall();
      }
      return;
    }
    await _openRecording();
  }

  /// Resumes listening after [mute].
  void unmute() {
    if (!muted) return;
    if (safetyPaused) {
      notifyListeners();
      return;
    }
    muted = false;
    if (realtimeCall) {
      _socket?.sink.add(
        jsonEncode(<String, Object>{'type': 'mute', 'muted': false}),
      );
      unawaited(_reopenRealtimeMic());
      return;
    }
    if (spokenApprovalEnabled &&
        _voiceSessionId != null &&
        _spokenApproval != null) {
      unawaited(
        _profileClient
            .updateVoiceApprovalState(
              token,
              voiceSessionId: _voiceSessionId!,
              muted: false,
            )
            .catchError((Object _) {}),
      );
    }
    if (_spokenApproval?.phase == SpokenApprovalPhase.muted) {
      _approvalHeld = false;
      notifyListeners();
      return;
    }
    if (paused && !_approvalHeld) {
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

  void _closeMicOnly() {
    preview = '';
    level.value = 0;
    _audio.stop();
  }

  Future<void> _reopenRealtimeMic() async {
    final int run = _captureRun;
    try {
      await _audio.start(
        (Uint8List chunk) {
          if (_captureRun != run || muted || safetyPaused || _approvalHeld) {
            return;
          }
          level.value = _pcmLevel(chunk);
          _socket?.sink.add(chunk);
        },
        () {
          if (_captureRun == run && handsFree && active) {
            safetyStop(
              'route_lost',
              message: 'Audio route disconnected. Tap Resume voice when ready.',
            );
          }
        },
      );
      if (_captureRun == run && !muted && !safetyPaused) {
        _stage = _Stage.listening;
        notifyListeners();
      }
    } on Object {
      if (_captureRun == run) _fail('Could not reopen microphone.');
    }
  }

  void _closeRecording() {
    _closeMicOnly();
    unawaited(_subscription?.cancel());
    unawaited(_socket?.sink.close());
    _subscription = null;
    _socket = null;
  }

  void _end() {
    if (realtimeCall) {
      _socket?.sink.add(jsonEncode(<String, String>{'type': 'stop'}));
    }
    _captureRun++;
    _replyRun++;
    _approvalRun++;
    _cancelDecisionWindowTimer();
    _spokenApproval = null;
    _voiceSessionId = null;
    _stage = _Stage.idle;
    handsFree = false;
    realtimeCall = false;
    _realtimeReady = false;
    _hasSurfaceView = false;
    _surfaceShown = null;
    muted = false;
    safetyStopReason = null;
    _approvalHeld = false;
    _realtimeOutQueue.clear();
    _closeRecording();
    _flushAudioPlayback();
    _replyAbort?.complete();
    _replyAbort = null;
    _clips.clear();
    currentSentence = null;
  }

  @override
  void dispose() {
    if (_audio case final DuplexVoiceAudio duplex) {
      duplex.setRouteLostHandler(null);
    }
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
