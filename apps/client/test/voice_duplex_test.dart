import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/a2ui/a2ui_surface_view.dart';
import 'package:alfred_client/agent_appearance.dart';
import 'package:alfred_client/voice_audio.dart';
import 'package:alfred_client/voice_input.dart';
import 'package:alfred_client/voice_mode_screen.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

class _Sink implements WebSocketSink {
  _Sink(this._inner);
  final StreamSink<Object?> _inner;
  @override
  void add(Object? data) => _inner.add(data);
  @override
  void addError(Object error, [StackTrace? stackTrace]) {}
  @override
  Future<void> addStream(Stream<Object?> stream) => _inner.addStream(stream);
  @override
  Future<void> close([int? closeCode, String? closeReason]) => _inner.close();
  @override
  Future<void> get done => _inner.done;
}

class _DuplexSocket extends StreamChannelMixin<Object?>
    implements WebSocketChannel {
  final StreamChannelController<Object?> _controller =
      StreamChannelController<Object?>(sync: true);
  final List<Object?> clientSent = <Object?>[];
  StreamSubscription<Object?>? _tap;

  void attachTap() {
    _tap ??= _controller.local.stream.listen(clientSent.add);
  }

  void sendFromServer(Map<String, Object?> event) =>
      _controller.local.sink.add(jsonEncode(event));

  @override
  Stream<Object?> get stream => _controller.foreign.stream;
  @override
  WebSocketSink get sink => _Sink(_controller.foreign.sink);
  @override
  Future<void> get ready => Future<void>.value();
  @override
  String? get protocol => null;
  @override
  int? get closeCode => null;
  @override
  String? get closeReason => null;

  void dispose() {
    unawaited(_tap?.cancel());
  }
}

class _FakeDuplexAudio implements DuplexVoiceAudio {
  int startCount = 0;
  int stopCount = 0;
  int flushCount = 0;
  void Function(Uint8List)? _onChunk;
  void Function()? _onRouteLost;
  final List<({Uint8List pcm, int rate})> playedChunks =
      <({Uint8List pcm, int rate})>[];
  Completer<void>? _pendingPlayback;

  void emitMicChunk(Uint8List chunk) => _onChunk?.call(chunk);

  void triggerRouteLost() => _onRouteLost?.call();

  void finishCurrentChunk() {
    if (_pendingPlayback case final Completer<void> c when !c.isCompleted) {
      c.complete();
    }
  }

  @override
  Future<void> start(
    void Function(Uint8List) onChunk,
    void Function() onLost,
  ) async {
    startCount++;
    _onChunk = onChunk;
  }

  @override
  void stop() {
    stopCount++;
    _onChunk = null;
  }

  @override
  Future<void> play(Uint8List wav) => Future<void>.value();

  @override
  Future<void> playPcmChunk(Uint8List pcm16, int sampleRateHz) {
    playedChunks.add((pcm: pcm16, rate: sampleRateHz));
    final Completer<void> c = Completer<void>();
    _pendingPlayback = c;
    return c.future;
  }

  @override
  void flushPlayback() {
    flushCount++;
    finishCurrentChunk();
  }

  @override
  void setRouteLostHandler(void Function()? onRouteLost) {
    _onRouteLost = onRouteLost;
  }

  @override
  void interrupt() => flushPlayback();

  @override
  void dispose() {
    stop();
    flushPlayback();
  }
}

void main() {
  test('streams full-duplex PCM16, flushes promptly on barge-in, drops late epoch frames, and enforces safety pause resume', () async {
    final _FakeDuplexAudio audio = _FakeDuplexAudio();
    final _DuplexSocket socket = _DuplexSocket()..attachTap();
    addTearDown(socket.dispose);

    final http.Client client = MockClient((http.Request req) async {
      if (req.url.path == '/voice/status') {
        return http.Response(
          jsonEncode(<String, Object?>{
            'dictation': true,
            'conversation': true,
            'realtime': true,
          }),
          200,
        );
      }
      return http.Response('{}', 404);
    });

    final VoiceInput? voice = VoiceInput.available(
      daemon: Uri.parse('http://127.0.0.1:8080'),
      token: 'owner-tok',
      httpClient: client,
      audio: audio,
      channelFactory: (_) => socket,
      onFinal: (_) {},
      onVoiceTurn: (_) => 'req-1',
      onDraft: (_) {},
    );
    expect(voice, isNotNull);
    addTearDown(voice!.dispose);

    await voice.checkAvailability();
    expect(voice.realtimeEnabled, isTrue);

    await voice.start(handsFree: true);
    expect(audio.startCount, 1);
    final Map<String, Object?> startMsg =
        jsonDecode(socket.clientSent.first! as String) as Map<String, Object?>;
    expect(startMsg['type'], 'start');
    expect(startMsg['sampleRateHz'], 16000);

    socket.sendFromServer(<String, Object?>{
      'type': 'ready',
      'providerId': 'local-pcm',
      'playbackEpoch': 0,
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.listening, isTrue);
    expect(voice.microphoneStateLabel, 'Mic live');

    // Server emits epoch 0 audio chunk, playback begins while mic remains open.
    socket.sendFromServer(<String, Object?>{
      'type': 'audio_out',
      'playbackEpoch': 0,
      'pcm16Base64': base64Encode(Uint8List.fromList(<int>[1, 2, 3, 4])),
      'sampleRateHz': 16000,
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.speaking, isTrue);
    expect(audio.playedChunks, hasLength(1));

    // Interrupting mic chunk streams simultaneously without being discarded.
    final Uint8List bargeSpeech = Uint8List.fromList(<int>[
      0x10,
      0x20,
      0x30,
      0x40,
    ]);
    audio.emitMicChunk(bargeSpeech);
    expect(socket.clientSent.last, bargeSpeech);

    // Server flushes on barge-in (epoch 1) -> stops local playback cleanly.
    socket.sendFromServer(<String, Object?>{
      'type': 'flush',
      'playbackEpoch': 1,
      'reason': 'barge_in',
    });
    await Future<void>.delayed(Duration.zero);
    expect(audio.flushCount, 1);
    expect(voice.playbackEpoch, 1);
    expect(voice.listening, isTrue);

    // Late epoch-0 frame arriving after flush is ignored cleanly.
    socket.sendFromServer(<String, Object?>{
      'type': 'audio_out',
      'playbackEpoch': 0,
      'pcm16Base64': base64Encode(Uint8List.fromList(<int>[9, 9, 9, 9])),
      'sampleRateHz': 16000,
    });
    await Future<void>.delayed(Duration.zero);
    expect(audio.playedChunks, hasLength(1));
    expect(voice.ignoredLateAudioFrames, 1);

    // Headset / route loss -> immediate safety pause, stops mic & flushes audio, requires deliberate resume.
    audio.triggerRouteLost();
    expect(voice.safetyPaused, isTrue);
    expect(voice.microphoneStateLabel, 'Safety paused');
    expect(audio.stopCount, 1);
    expect(audio.flushCount, 2);

    // Automatic unmute must NOT bypass safety pause.
    voice.mute();
    voice.unmute();
    expect(voice.safetyPaused, isTrue);

    // Deliberate resume restores live capture.
    await voice.resumeFromSafety();
    expect(voice.safetyPaused, isFalse);
    expect(voice.listening, isTrue);
    expect(audio.startCount, 2);
  });

  test('RealtimeVoiceController emits playback_ack with heardOffset and Interruption parses partial/uncertain', () async {
    final _FakeDuplexAudio audio = _FakeDuplexAudio();
    final _DuplexSocket socket = _DuplexSocket()..attachTap();
    addTearDown(socket.dispose);
    final http.Client client = MockClient((http.Request req) async {
      if (req.url.path == '/voice/status') {
        return http.Response(
          jsonEncode(<String, Object?>{
            'dictation': true,
            'conversation': true,
            'realtime': true,
          }),
          200,
        );
      }
      return http.Response('{}', 404);
    });
    final VoiceInput? voice = VoiceInput.available(
      daemon: Uri.parse('http://127.0.0.1:8080'),
      token: 'owner-tok',
      httpClient: client,
      audio: audio,
      channelFactory: (_) => socket,
      onFinal: (_) {},
      onVoiceTurn: (_) => 'req-1',
      onDraft: (_) {},
    );
    expect(voice, isNotNull);
    addTearDown(voice!.dispose);

    await voice.checkAvailability();
    await voice.start(handsFree: true);
    socket.sendFromServer(<String, Object?>{
      'type': 'ready',
      'providerId': 'local-pcm',
      'playbackEpoch': 0,
    });
    await Future<void>.delayed(Duration.zero);

    socket.sendFromServer(<String, Object?>{
      'type': 'audio_out',
      'playbackEpoch': 0,
      'turnId': 'rt-turn-1',
      'text': 'Hello there',
      'pcm16Base64': base64Encode(Uint8List.fromList(<int>[1, 2, 3, 4])),
      'sampleRateHz': 16000,
    });
    await Future<void>.delayed(Duration.zero);
    audio.finishCurrentChunk();
    await Future<void>.delayed(Duration.zero);

    final List<Map<String, Object?>> acks = socket.clientSent
        .whereType<String>()
        .map((String s) => jsonDecode(s) as Map<String, Object?>)
        .where((Map<String, Object?> m) => m['type'] == 'playback_ack')
        .toList();
    expect(acks, hasLength(1));
    expect(acks.first['turnId'], 'rt-turn-1');
    expect(acks.first['playbackEpoch'], 0);
    expect(acks.first['heardOffset'], 'Hello there'.length);
    expect(acks.first['heardText'], 'Hello there');

    voice.interrupt();
    await Future<void>.delayed(Duration.zero);
    final List<Map<String, Object?>> allFrames = socket.clientSent
        .whereType<String>()
        .map((String s) => jsonDecode(s) as Map<String, Object?>)
        .toList();
    final Map<String, Object?> stopAck = allFrames.lastWhere(
      (Map<String, Object?> m) => m['type'] == 'playback_ack',
    );
    expect(stopAck['turnId'], 'rt-turn-1');
    expect(stopAck['heardOffset'], 'Hello there'.length);
    expect(stopAck['completed'], isFalse);

    final Interruption parsed = Interruption.fromJsonObject(<String, Object?>{
      'requestId': 'req-1',
      'afterSentence': 0,
      'offset': 11,
      'partial': true,
      'uncertain': true,
    }, 'interruption');
    expect(parsed.partial, isTrue);
    expect(parsed.uncertain, isTrue);
    expect(parsed.toJson()['partial'], isTrue);
    expect(parsed.toJson()['uncertain'], isTrue);
  });

  test('shows the acknowledgment, a clarifying question and the exact Agent result in realtime Voice mode', () async {
    final _FakeDuplexAudio audio = _FakeDuplexAudio();
    final _DuplexSocket socket = _DuplexSocket()..attachTap();
    addTearDown(socket.dispose);
    final http.Client client = MockClient((http.Request req) async {
      if (req.url.path == '/voice/status') {
        return http.Response(
          jsonEncode(<String, Object?>{
            'dictation': true,
            'conversation': true,
            'realtime': true,
          }),
          200,
        );
      }
      return http.Response('{}', 404);
    });
    final VoiceInput? voice = VoiceInput.available(
      daemon: Uri.parse('http://127.0.0.1:8080'),
      token: 'owner-tok',
      httpClient: client,
      audio: audio,
      channelFactory: (_) => socket,
      onFinal: (_) {},
      onVoiceTurn: (_) => 'req-1',
      onDraft: (_) {},
    );
    addTearDown(voice!.dispose);
    await voice.checkAvailability();
    await voice.start(handsFree: true);
    socket.sendFromServer(<String, Object?>{
      'type': 'ready',
      'providerId': 'local-pcm',
      'playbackEpoch': 0,
    });
    await Future<void>.delayed(Duration.zero);

    socket.sendFromServer(<String, Object?>{
      'type': 'work_status',
      'requestId': 'voice:call:input:u1',
      'status': 'submitted',
      'caption': "I've asked Alfred.",
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.preview, "I've asked Alfred.");

    socket.sendFromServer(<String, Object?>{
      'type': 'clarify',
      'question': 'Sorry, what would you like me to do?',
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.preview, 'Sorry, what would you like me to do?');

    socket.sendFromServer(<String, Object?>{
      'type': 'work_result',
      'requestId': 'voice:call:input:u1',
      'outcome': 'completed',
      'display': 'Payment of 40 units is scheduled for Friday.',
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.preview, 'Payment of 40 units is scheduled for Friday.');
    expect(voice.error, isNull);
  });

  test('shows what a spoken cancellation did and ends the call when the Profile says so', () async {
    final _FakeDuplexAudio audio = _FakeDuplexAudio();
    final _DuplexSocket socket = _DuplexSocket()..attachTap();
    addTearDown(socket.dispose);
    final http.Client client = MockClient((http.Request req) async {
      if (req.url.path == '/voice/status') {
        return http.Response(
          jsonEncode(<String, Object?>{
            'dictation': true,
            'conversation': true,
            'realtime': true,
          }),
          200,
        );
      }
      return http.Response('{}', 404);
    });
    final VoiceInput? voice = VoiceInput.available(
      daemon: Uri.parse('http://127.0.0.1:8080'),
      token: 'owner-tok',
      httpClient: client,
      audio: audio,
      channelFactory: (_) => socket,
      onFinal: (_) {},
      onVoiceTurn: (_) => 'req-1',
      onDraft: (_) {},
    );
    addTearDown(voice!.dispose);
    await voice.checkAvailability();
    await voice.start(handsFree: true);
    socket.sendFromServer(<String, Object?>{
      'type': 'ready',
      'providerId': 'local-pcm',
      'playbackEpoch': 0,
    });
    await Future<void>.delayed(Duration.zero);

    socket.sendFromServer(<String, Object?>{
      'type': 'work_cancelled',
      'requestIds': <String>['voice:call:input:u1'],
      'caption': "Already done, and it can't be undone: Move a calendar event.",
    });
    await Future<void>.delayed(Duration.zero);
    expect(
      voice.preview,
      "Already done, and it can't be undone: Move a calendar event.",
    );

    socket.sendFromServer(<String, Object?>{
      'type': 'call_ended',
      'reason': 'spoken',
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.active, isFalse);
    expect(voice.realtimeCall, isFalse);
    expect(voice.error, isNull);
  });

  test(
    'stops a failed realtime call and starts again only when the Profile asks',
    () async {
      final _FakeDuplexAudio audio = _FakeDuplexAudio();
      final List<_DuplexSocket> sockets = <_DuplexSocket>[];
      addTearDown(() {
        for (final _DuplexSocket socket in sockets) {
          socket.dispose();
        }
      });
      final http.Client client = MockClient((http.Request req) async {
        if (req.url.path == '/voice/status') {
          return http.Response(
            jsonEncode(<String, Object?>{
              'dictation': true,
              'conversation': true,
              'realtime': true,
            }),
            200,
          );
        }
        return http.Response('{}', 404);
      });
      final VoiceInput? voice = VoiceInput.available(
        daemon: Uri.parse('http://127.0.0.1:8080'),
        token: 'owner-tok',
        httpClient: client,
        audio: audio,
        channelFactory: (_) {
          final _DuplexSocket socket = _DuplexSocket()..attachTap();
          sockets.add(socket);
          return socket;
        },
        onFinal: (_) {},
        onVoiceTurn: (_) => 'req-1',
        onDraft: (_) {},
      );
      addTearDown(voice!.dispose);
      await voice.checkAvailability();
      await voice.start(handsFree: true);
      sockets.single.sendFromServer(<String, Object?>{
        'type': 'ready',
        'providerId': 'local-pcm',
        'playbackEpoch': 0,
      });
      await Future<void>.delayed(Duration.zero);
      final int flushesBefore = audio.flushCount;

      sockets.single.sendFromServer(<String, Object?>{
        'type': 'error',
        'code': 'session_closed',
        'message': 'The voice engine stopped.',
        'retryable': true,
        'fallbackAvailable': true,
        'fallbackProviderId': 'classic-asr-tts',
      });
      await Future<void>.delayed(Duration.zero);

      // Capture and playback stop, and nothing reconnects by itself.
      expect(voice.active, isFalse);
      expect(audio.stopCount, greaterThan(0));
      expect(audio.flushCount, greaterThan(flushesBefore));
      expect(voice.error, 'The voice engine stopped.');
      expect(voice.retryAvailable, isTrue);
      expect(voice.fallbackProviderId, 'classic-asr-tts');
      expect(sockets, hasLength(1));

      Map<String, Object?> startFrame(_DuplexSocket socket) =>
          jsonDecode(socket.clientSent.whereType<String>().first)
              as Map<String, Object?>;

      await voice.retryCall(useFallback: true);
      expect(sockets, hasLength(2));
      expect(startFrame(sockets[1])['providerId'], 'classic-asr-tts');
      expect(voice.retryAvailable, isFalse);
      expect(voice.error, isNull);

      // A later call the Profile starts is back on the selected engine.
      voice.cancel();
      await voice.start(handsFree: true);
      expect(sockets, hasLength(3));
      expect(startFrame(sockets[2]).containsKey('providerId'), isFalse);
    },
  );

  test('follows a hands-free decision window during a realtime call', () async {
    final _FakeDuplexAudio audio = _FakeDuplexAudio();
    final _DuplexSocket socket = _DuplexSocket()..attachTap();
    addTearDown(socket.dispose);
    final List<String> requested = <String>[];
    final http.Client client = MockClient((http.Request req) async {
      requested.add(req.url.path);
      if (req.url.path == '/voice/status') {
        return http.Response(
          jsonEncode(<String, Object?>{
            'dictation': true,
            'conversation': true,
            'realtime': true,
          }),
          200,
        );
      }
      return http.Response('{}', 404);
    });
    final VoiceInput? voice = VoiceInput.available(
      daemon: Uri.parse('http://127.0.0.1:8080'),
      token: 'owner-tok',
      httpClient: client,
      audio: audio,
      channelFactory: (_) => socket,
      onFinal: (_) {},
      onVoiceTurn: (_) => 'req-1',
      onDraft: (_) {},
    );
    addTearDown(voice!.dispose);
    await voice.checkAvailability();
    await voice.start(handsFree: true);
    socket.sendFromServer(<String, Object?>{
      'type': 'ready',
      'providerId': 'local-pcm',
      'playbackEpoch': 0,
    });
    await Future<void>.delayed(Duration.zero);

    const Map<String, Object?> approval = <String, Object?>{
      'approvalId': 'apv-1',
      'digest': 'd1',
      'threadId': 'main',
      'toolLabel': 'Save a note',
    };
    socket.sendFromServer(<String, Object?>{
      'type': 'approval_window',
      'state': 'reading',
      'promptText': 'Waiting for your approval. Say approve or reject.',
      ...approval,
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.spokenApproval?.phase, SpokenApprovalPhase.readingPrompt);

    socket.sendFromServer(<String, Object?>{
      'type': 'approval_window',
      'state': 'open',
      'windowId': 'vaw-1',
      'expiresInMs': 20000,
      ...approval,
    });
    await Future<void>.delayed(Duration.zero);
    expect(
      voice.spokenApproval?.phase,
      SpokenApprovalPhase.listeningForDecision,
    );
    expect(voice.spokenApproval?.windowId, 'vaw-1');
    expect(voice.spokenApproval?.expiresAt, isNotNull);

    socket.sendFromServer(<String, Object?>{
      'type': 'approval_decision',
      'accepted': false,
      'clarify': true,
      'approvalId': 'apv-1',
      'message': 'Unclear decision. Say approve or reject.',
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.spokenApproval?.phase, SpokenApprovalPhase.clarify);

    // Another device tapped: the window closes and nothing is listened for.
    socket.sendFromServer(<String, Object?>{
      'type': 'approval_window',
      'state': 'closed',
      'reason': 'decided_elsewhere',
      ...approval,
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.spokenApproval, isNull);

    // A password-bound call is never decided by voice.
    socket.sendFromServer(<String, Object?>{
      'type': 'approval_window',
      'state': 'unavailable',
      'status': 'password_required',
      'message': 'Password required.',
      ...approval,
    });
    await Future<void>.delayed(Duration.zero);
    expect(voice.spokenApproval?.phase, SpokenApprovalPhase.passwordRequired);
    expect(voice.spokenApproval?.captureStopped, isTrue);

    // The client never opens its own classic decision window in the call,
    // and clears the banner once nothing is pending.
    voice.syncApprovals(threadId: 'main', approvals: const <Approval>[]);
    expect(voice.spokenApproval, isNull);
    expect(
      requested.where((String path) => path.startsWith('/voice/approval')),
      isEmpty,
    );
  });

  for (final ({String label, Size size}) viewport
      in <({String label, Size size})>[
        (label: 'desktop 1280x800', size: const Size(1280, 800)),
        (label: 'iPhone 390x844', size: const Size(390, 844)),
      ]) {
    testWidgets(
      'VoiceModeScreen displays mic state and requires deliberate safety resume tap on ${viewport.label}',
      (WidgetTester tester) async {
        tester.view.physicalSize = viewport.size;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

        final _FakeDuplexAudio audio = _FakeDuplexAudio();
        final _DuplexSocket socket = _DuplexSocket()..attachTap();
        addTearDown(socket.dispose);

        final VoiceInput voice = VoiceInput.available(
          daemon: Uri.parse('http://127.0.0.1:8080'),
          token: 'owner-tok',
          httpClient: MockClient(
            (_) async => http.Response(
              jsonEncode(<String, Object?>{
                'dictation': true,
                'conversation': true,
                'realtime': true,
              }),
              200,
            ),
          ),
          audio: audio,
          channelFactory: (_) => socket,
          onFinal: (_) {},
          onVoiceTurn: (_) => 'req-1',
          onDraft: (_) {},
        )!;
        addTearDown(voice.dispose);

        await voice.checkAvailability();
        await voice.start(handsFree: true);
        socket.sendFromServer(<String, Object?>{
          'type': 'ready',
          'providerId': 'local-pcm',
          'playbackEpoch': 0,
        });

        await tester.pumpWidget(
          MaterialApp(
            home: VoiceModeScreen(
              voice: voice,
              agent: const AgentAppearance(
                name: 'Alfred',
                avatar: AgentAvatar.solo,
                ink: AgentInk.blue,
              ),
              onEnd: voice.cancel,
            ),
          ),
        );
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 50));

        expect(find.text('Mic live'), findsOneWidget);
        expect(
          find.byKey(const ValueKey<String>('voice-safety-resume')),
          findsNothing,
        );

        audio.triggerRouteLost();
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 50));

        expect(find.text('Safety paused'), findsOneWidget);
        expect(
          find.byKey(const ValueKey<String>('voice-safety-resume')),
          findsOneWidget,
        );

        await tester.tap(
          find.byKey(const ValueKey<String>('voice-safety-resume')),
        );
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 50));

        expect(find.text('Mic live'), findsOneWidget);
        expect(
          find.byKey(const ValueKey<String>('voice-safety-resume')),
          findsNothing,
        );
        expect(tester.takeException(), isNull);
      },
    );
  }

  group('realtime Voice mode reports what the device shows', () {
    final Map<String, Object?> tasks = <String, Object?>{
      'surfaceId': 'tasks',
      'root': 'table',
      'components': <Object?>[
        <String, Object?>{
          'id': 'table',
          'component': 'Table',
          'columns': <Object?>[
            <String, Object?>{'key': 'title', 'label': 'Title'},
          ],
          'rows': <Object?>[
            <String, Object?>{'id': 't-1', 'title': 'Pay the invoice'},
            <String, Object?>{'id': 't-2', 'title': 'Book the dentist'},
          ],
        },
      ],
      'dataModel': <String, Object?>{},
    };

    Future<(_DuplexSocket, VoiceInput)> openCall() async {
      final _DuplexSocket socket = _DuplexSocket()..attachTap();
      addTearDown(socket.dispose);
      final VoiceInput voice = VoiceInput.available(
        daemon: Uri.parse('http://127.0.0.1:8080'),
        token: 'owner-tok',
        httpClient: MockClient(
          (_) async => http.Response(
            jsonEncode(<String, Object?>{
              'dictation': true,
              'conversation': true,
              'realtime': true,
            }),
            200,
          ),
        ),
        audio: _FakeDuplexAudio(),
        channelFactory: (_) => socket,
        onFinal: (_) {},
        onVoiceTurn: (_) => 'req-1',
        onDraft: (_) {},
      )!;
      addTearDown(voice.dispose);
      await voice.checkAvailability();
      await voice.start(handsFree: true);
      return (socket, voice);
    }

    List<Map<String, Object?>> views(_DuplexSocket socket) =>
        <Map<String, Object?>>[
          for (final Object? sent in socket.clientSent)
            if (sent is String &&
                jsonDecode(sent) is Map<String, Object?> &&
                (jsonDecode(sent) as Map<String, Object?>)['type'] ==
                    'surface_view')
              jsonDecode(sent) as Map<String, Object?>,
        ];

    test(
      'sends the view only once the call is ready, then only changes',
      () async {
        final (_DuplexSocket socket, VoiceInput voice) = await openCall();
        voice.reportSurfaceView(<String, Object?>{'surfaceId': 'tasks'});
        expect(views(socket), isEmpty);

        socket.sendFromServer(<String, Object?>{
          'type': 'ready',
          'playbackEpoch': 0,
        });
        await Future<void>.delayed(Duration.zero);
        expect(views(socket), hasLength(1));
        expect(views(socket).single['seq'], 1);
        expect(
          (views(socket).single['shown']! as Map<String, Object?>)['surfaceId'],
          'tasks',
        );

        voice.reportSurfaceView(<String, Object?>{'surfaceId': 'tasks'});
        expect(views(socket), hasLength(1));
        voice.reportSurfaceView(null);
        expect(views(socket), hasLength(2));
        expect(views(socket).last, <String, Object?>{
          'type': 'surface_view',
          'seq': 2,
          'shown': null,
        });
      },
    );

    for (final ({String label, Size size}) viewport
        in <({String label, Size size})>[
          (label: 'desktop 1280x800', size: const Size(1280, 800)),
          (label: 'iPhone 390x844', size: const Size(390, 844)),
        ]) {
      testWidgets(
        'docked Surface reports its order and a tapped selection, and none once dismissed on ${viewport.label}',
        (WidgetTester tester) async {
          tester.view.physicalSize = viewport.size;
          tester.view.devicePixelRatio = 1.0;
          addTearDown(tester.view.resetPhysicalSize);
          addTearDown(tester.view.resetDevicePixelRatio);
          final (_DuplexSocket socket, VoiceInput voice) = await openCall();
          socket.sendFromServer(<String, Object?>{
            'type': 'ready',
            'playbackEpoch': 0,
          });
          final A2uiSurfaceController controller = A2uiSurfaceController(tasks);
          addTearDown(controller.dispose);

          await tester.pumpWidget(
            MaterialApp(
              home: VoiceModeScreen(
                voice: voice,
                agent: const AgentAppearance(
                  name: 'Alfred',
                  avatar: AgentAvatar.solo,
                  ink: AgentInk.blue,
                ),
                onEnd: voice.cancel,
                surfaces: <VoiceSurfaceEntry>[
                  VoiceSurfaceEntry(
                    id: 'tasks',
                    title: 'Tasks',
                    controller: controller,
                  ),
                ],
              ),
            ),
          );
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 50));

          Map<String, Object?> latestList() =>
              ((views(socket).last['shown']! as Map<String, Object?>)['lists']!
                          as List<Object?>)
                      .single!
                  as Map<String, Object?>;
          expect(latestList()['itemIds'], <String>['t-1', 't-2']);
          expect(latestList()['selectedIds'], isEmpty);

          // Tapping a row selects it on this device, and the call is told.
          await tester.tap(find.text('Book the dentist'));
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 50));
          expect(latestList()['selectedIds'], <String>['t-2']);

          await tester.tap(
            find.byKey(const ValueKey<String>('voice-surface-dismiss')),
          );
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 50));
          expect(views(socket).last['shown'], isNull);
          expect(tester.takeException(), isNull);
        },
      );
    }
  });
}
