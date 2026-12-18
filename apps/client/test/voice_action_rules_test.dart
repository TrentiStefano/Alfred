import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/permissions_screen.dart';
import 'package:alfred_client/profile_client.dart';
import 'package:alfred_client/thread_screen.dart';
import 'package:alfred_client/voice_audio.dart';
import 'package:alfred_client/voice_input.dart';
import 'package:alfred_client/ws_client.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

class _FakeSink implements WebSocketSink {
  _FakeSink(this._inner);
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

class _FakeChannel extends StreamChannelMixin<Object?>
    implements WebSocketChannel {
  _FakeChannel({void Function(Object?)? onSend})
    : _controller = StreamChannelController<Object?>(sync: true) {
    _sink = _FakeSink(_controller.foreign.sink);
    _controller.local.stream.listen((Object? raw) {
      if (onSend != null) {
        onSend(raw);
        return;
      }
      final ClientMessage msg = ClientMessage.fromJsonObject(
        jsonDecode(raw! as String),
      );
      if (_waiters.isNotEmpty) {
        _waiters.removeAt(0).complete(msg);
      } else {
        _inbox.add(msg);
      }
    });
  }

  final StreamChannelController<Object?> _controller;
  late final _FakeSink _sink;
  final List<ClientMessage> _inbox = <ClientMessage>[];
  final List<Completer<ClientMessage>> _waiters = <Completer<ClientMessage>>[];

  @override
  Stream<Object?> get stream => _controller.foreign.stream;

  @override
  WebSocketSink get sink => _sink;

  @override
  Future<void> get ready => Future<void>.value();

  @override
  int? get closeCode => null;

  @override
  String? get closeReason => null;

  @override
  String? get protocol => null;

  Future<ClientMessage> nextClientMessage() {
    if (_inbox.isNotEmpty) {
      return Future<ClientMessage>.value(_inbox.removeAt(0));
    }
    final Completer<ClientMessage> completer = Completer<ClientMessage>();
    _waiters.add(completer);
    return completer.future;
  }

  void sendFromServer(DaemonMessage message) => sendRaw(message.toJson());

  void sendRaw(Map<String, Object?> event) =>
      _controller.local.sink.add(jsonEncode(event));
}

class _FakeVoiceAudio implements VoiceAudio {
  int starts = 0;
  int stops = 0;
  int interrupts = 0;
  final List<Uint8List> played = <Uint8List>[];
  Completer<void>? currentPlay;

  void finishPlayback() {
    final Completer<void>? play = currentPlay;
    if (play != null && !play.isCompleted) play.complete();
  }

  @override
  Future<void> start(
    void Function(Uint8List) onChunk,
    void Function() onLost,
  ) async {
    starts++;
  }

  @override
  void stop() {
    stops++;
  }

  @override
  Future<void> play(Uint8List wav) {
    played.add(wav);
    final Completer<void> completer = Completer<void>();
    currentPlay = completer;
    return completer.future;
  }

  @override
  void interrupt() {
    interrupts++;
    finishPlayback();
  }

  @override
  void dispose() {}
}

final String _digestA = 'a' * 64;

Approval _writeApproval() => Approval(
  id: 'apv-remember-1',
  agentName: kDefaultMainAgentName,
  threadId: kDefaultMainThreadId,
  tool: 'alfred_save_note',
  toolLabel: 'Save a note',
  risk: ApprovalRisk.write,
  arguments: const <String, Object?>{'text': 'Buy stamps'},
  digest: _digestA,
  status: ApprovalStatus.pending,
  createdAt: '2026-12-18T12:00:00.000Z',
  expiresAt: '2026-12-25T12:00:00.000Z',
);

void _setViewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
}

void main() {
  for (final Size size in const <Size>[Size(1280, 800), Size(390, 844)]) {
    testWidgets(
      'supports combined remember, forbidden clarify fallback to approve once, and readback at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        final _FakeChannel thread = _FakeChannel();
        final List<_FakeChannel> voices = <_FakeChannel>[];
        final List<Map<String, Object?>> decideRequests =
            <Map<String, Object?>>[];
        final _FakeVoiceAudio audio = _FakeVoiceAudio();
        int decideAttempt = 0;

        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: audio,
              httpClient: MockClient((http.Request request) async {
                switch (request.url.path) {
                  case '/voice/status':
                    return http.Response(
                      '{"dictation":true,"conversation":true,"spokenApproval":true}',
                      200,
                    );
                  case '/voice/approval/prompt':
                    final Map<String, Object?> promptReq =
                        jsonDecode(request.body) as Map<String, Object?>;
                    return http.Response(
                      jsonEncode(<String, Object?>{
                        'eligible': true,
                        'status': 'eligible',
                        'captureAllowed': true,
                        'voiceSessionId': promptReq['voiceSessionId'],
                        'windowId': 'vaw-rem-1',
                        'approvalId': 'apv-remember-1',
                        'threadId': kDefaultMainThreadId,
                        'digest': _digestA,
                        'language': 'en',
                        'promptText': "Waiting for your approval. Alfred wants to Save a note. Say approve, approve and don't ask again, or reject.",
                        'expiresAt': '2099-01-01T00:00:00.000Z',
                        'sentences': <Object?>[
                          <String, Object?>{
                            'index': 0,
                            'text': 'Waiting for your approval.',
                            'language': 'en',
                            'durationMs': 400,
                            'audio': base64Encode(Uint8List.fromList(<int>[1])),
                          },
                        ],
                      }),
                      200,
                    );
                  case '/voice/approval/decide':
                    decideAttempt++;
                    decideRequests.add(
                      jsonDecode(request.body) as Map<String, Object?>,
                    );
                    if (decideAttempt == 1) {
                      return http.Response(
                        jsonEncode(<String, Object?>{
                          'accepted': false,
                          'approvalId': 'apv-remember-1',
                          'reason': 'remember_forbidden',
                          'clarify': true,
                          'message': 'Remembering this action is disabled. Say approve once, or tap below.',
                          'sentences': <Object?>[
                            <String, Object?>{
                              'index': 0,
                              'text': 'Remembering disabled. Say approve once.',
                              'language': 'en',
                              'durationMs': 350,
                              'audio': base64Encode(
                                Uint8List.fromList(<int>[2]),
                              ),
                            },
                          ],
                        }),
                        409,
                      );
                    }
                    return http.Response(
                      jsonEncode(<String, Object?>{
                        'accepted': true,
                        'decision': 'approve',
                        'preference': 'remember',
                        'approvalId': 'apv-remember-1',
                        'status': 'approved',
                        'message': 'Approved and remembered for Alfred to Save a note. Unattended runs stay excluded.',
                        'sentences': <Object?>[
                          <String, Object?>{
                            'index': 0,
                            'text': 'Approved and remembered for Alfred.',
                            'language': 'en',
                            'durationMs': 350,
                            'audio': base64Encode(Uint8List.fromList(<int>[3])),
                          },
                        ],
                      }),
                      200,
                    );
                  case '/voice/approval/state':
                    return http.Response('{"ok":true}', 200);
                  default:
                    return http.Response('{}', 200);
                }
              }),
              webSocketChannelFactory: (Uri uri) {
                if (uri.path != '/voice') return thread;
                final _FakeChannel voice = _FakeChannel(onSend: (Object? _) {});
                voices.add(voice);
                return voice;
              },
            ),
          ),
        );

        await tester.pump();
        thread.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 0,
            thread: ThreadSnapshot(
              id: kDefaultMainThreadId,
              agentName: kDefaultMainAgentName,
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[],
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(find.byTooltip('Start voice mode'));
        await tester.pump();
        voices.last.sendRaw(<String, Object?>{'type': 'ready'});
        await tester.pump();

        thread.sendFromServer(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 1,
            event: DeltaApprovalEvent(approval: _writeApproval()),
          ),
        );
        await tester.pump();
        await tester.pump();

        // Finish prompt playback to open the decision window.
        audio.finishPlayback();
        await tester.pump();
        await tester.pump();

        voices.last.sendRaw(<String, Object?>{'type': 'ready'});
        await tester.pump();

        // 1) First attempt gets remember_forbidden + spoken explanation and keeps window open.
        voices.last.sendRaw(<String, Object?>{
          'type': 'final',
          'approvalWindowId': 'vaw-rem-1',
          'text': "Approve it and don't ask me again",
          'language': 'en',
        });
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 20));
        expect(
          find.textContaining('Remembering this action is disabled'),
          findsOneWidget,
        );

        // Finish clarification playback so recording re-opens on the same window.
        audio.finishPlayback();
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 20));
        expect(voices.length, greaterThanOrEqualTo(2));

        // 2) Follow-up returns accepted + plays readback sentences.
        voices.last.sendRaw(<String, Object?>{'type': 'ready'});
        await tester.pump();
        voices.last.sendRaw(<String, Object?>{
          'type': 'final',
          'approvalWindowId': 'vaw-rem-1',
          'text': 'Approve and remember',
          'language': 'en',
        });
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 20));
        expect(decideRequests, hasLength(2));
        expect(decideRequests.first['speak'], true);
        expect(find.text('Spoken decision accepted'), findsOneWidget);
        expect(
          find.byKey(const ValueKey<String>('voice-caption-current')),
          findsOneWidget,
        );
        expect(
          find.textContaining('Unattended runs stay excluded.'),
          findsOneWidget,
        );

        audio.finishPlayback();
        await tester.pump();
        await tester.tap(find.byTooltip('End voice mode'));
        await tester.pump(const Duration(milliseconds: 50));
      },
    );
  }

  testWidgets(
    'routes spoken rule inspection/revocation in idle Voice mode without hijacking ordinary turns',
    (WidgetTester tester) async {
      final List<String> voiceTurns = <String>[];
      final List<String> ruleTranscripts = <String>[];
      final List<_FakeChannel> voices = <_FakeChannel>[];
      final _FakeVoiceAudio audio = _FakeVoiceAudio();

      final VoiceInput voice = VoiceInput.available(
        daemon: Uri.parse('http://127.0.0.1:4040'),
        token: 'test-token',
        onFinal: (String _) {},
        onDraft: (String _) {},
        onVoiceTurn: (String text) {
          voiceTurns.add(text);
          return 'turn-${voiceTurns.length}';
        },
        audio: audio,
        pause: (Duration _) async {},
        httpClient: MockClient((http.Request request) async {
          switch (request.url.path) {
            case '/voice/status':
              return http.Response(
                '{"dictation":true,"conversation":true,"spokenApproval":true}',
                200,
              );
            case '/voice/approval/rules':
              final Map<String, Object?> body =
                  jsonDecode(request.body) as Map<String, Object?>;
              final String transcript = body['transcript']! as String;
              ruleTranscripts.add(transcript);
              return http.Response(
                jsonEncode(<String, Object?>{
                  'handled': true,
                  'ok': true,
                  'status': 'listed',
                  'kind': 'list',
                  'language': 'en',
                  'message': 'Allowed rules: Save a note on Buy stamps.',
                  'sentences': <Object?>[
                    <String, Object?>{
                      'index': 0,
                      'text': 'Allowed rules: Save a note on Buy stamps.',
                      'language': 'en',
                      'durationMs': 400,
                      'audio': base64Encode(Uint8List.fromList(<int>[7])),
                    },
                  ],
                }),
                200,
              );
            case '/voice/reply':
              return http.Response(
                '${jsonEncode(<String, Object?>{'type': 'done', 'sentences': 0})}\n',
                200,
              );
            default:
              return http.Response('{}', 200);
          }
        }),
        channelFactory: (Uri _) {
          final _FakeChannel ch = _FakeChannel(onSend: (Object? _) {});
          voices.add(ch);
          return ch;
        },
      )!;
      addTearDown(voice.dispose);

      await voice.checkAvailability();
      await voice.start(handsFree: true);
      expect(voice.spokenApprovalEnabled, true);

      voices.last.sendRaw(<String, Object?>{'type': 'ready'});
      await tester.pump();
      voices.last.sendRaw(<String, Object?>{
        'type': 'final',
        'text': 'What is allowed?',
      });
      await tester.pump(const Duration(milliseconds: 20));

      expect(ruleTranscripts, <String>['What is allowed?']);
      expect(voiceTurns, isEmpty);
      expect(voice.preview, 'Allowed rules: Save a note on Buy stamps.');

      // Interrupt playback cleanly and send an ordinary Thread turn ("Delete the note about stamps").
      voice.interrupt();
      await tester.pump(const Duration(milliseconds: 20));
      voices.last.sendRaw(<String, Object?>{'type': 'ready'});
      await tester.pump();
      voices.last.sendRaw(<String, Object?>{
        'type': 'final',
        'text': 'Delete the note about stamps',
      });
      await tester.pump(const Duration(milliseconds: 20));

      expect(ruleTranscripts, <String>['What is allowed?']);
      expect(voiceTurns, <String>['Delete the note about stamps']);
    },
  );

  testWidgets('Permissions change history displays voice channel metadata', (
    WidgetTester tester,
  ) async {
    _setViewport(tester, const Size(1280, 800));
    final _FakeChannel ch = _FakeChannel(onSend: (Object? _) {});
    final AlfredWsClient client = AlfredWsClient(
      daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
      sessionToken: 'test-token',
      channelFactory: (_) => ch,
    );
    addTearDown(client.dispose);

    final MockClient httpMock = MockClient((http.Request request) async {
      if (request.url.path == '/auth/permissions') {
        return http.Response(
          jsonEncode(<String, Object?>{
            'tools': <Object?>[],
            'regrantNotice': false,
            'preferences': <Object?>[],
          }),
          200,
        );
      }
      if (request.url.path == '/auth/permissions/history') {
        return http.Response(
          jsonEncode(<String, Object?>{
            'changes': <Object?>[
              <String, Object?>{
                'id': 1,
                'at': '2026-12-18T12:00:00.000Z',
                'actor': 'owner',
                'tool': 'alfred_save_note',
                'kind': 'action_preference',
                'profile': 'owner',
                'from': null,
                'to': 'remember',
                'channel': 'voice',
              },
            ],
          }),
          200,
        );
      }
      return http.Response('{}', 200);
    });

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PermissionsScreen(
            profiles: ProfileClient(
              Uri.parse('http://127.0.0.1:4040'),
              httpMock,
            ),
            client: client,
            token: 'test-token',
            owner: true,
            onBack: () {},
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.textContaining('by owner via Voice'), findsOneWidget);
  });
}
