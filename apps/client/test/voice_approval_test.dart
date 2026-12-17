import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/approval_card.dart';
import 'package:alfred_client/thread_screen.dart';
import 'package:alfred_client/voice_audio.dart';
import 'package:alfred_client/voice_mode_screen.dart';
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
  Completer<void>? currentPlay;
  bool capturing = false;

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
    capturing = true;
  }

  @override
  void stop() {
    stops++;
    capturing = false;
  }

  @override
  Future<void> play(Uint8List wav) {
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
final String _digestB = 'b' * 64;

Approval _writeApproval({
  String id = 'apv-write-1',
  String tool = 'alfred_save_note',
  String toolLabel = 'Save a note',
  ApprovalStatus status = ApprovalStatus.pending,
  String? digest,
}) => Approval(
  id: id,
  agentName: kDefaultMainAgentName,
  threadId: kDefaultMainThreadId,
  tool: tool,
  toolLabel: toolLabel,
  risk: ApprovalRisk.write,
  arguments: const <String, Object?>{'text': 'Buy milk'},
  digest: digest ?? _digestA,
  status: status,
  createdAt: '2026-12-17T15:00:00.000Z',
  expiresAt: '2026-12-24T15:00:00.000Z',
);

Approval _destructiveApproval({
  String id = 'apv-destr-1',
  ApprovalStatus status = ApprovalStatus.pending,
}) => Approval(
  id: id,
  agentName: kDefaultMainAgentName,
  threadId: kDefaultMainThreadId,
  tool: 'alfred_delete_note',
  toolLabel: 'Delete a note',
  risk: ApprovalRisk.destructive,
  arguments: const <String, Object?>{'text': 'Secret note'},
  digest: _digestB,
  status: status,
  createdAt: '2026-12-17T15:00:00.000Z',
  expiresAt: '2026-12-24T15:00:00.000Z',
);

void _setViewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
}

void main() {
  for (final Size size in const <Size>[Size(1280, 800), Size(390, 844)]) {
    testWidgets(
      'opens visible decision window after readback, keeps touch controls, and resolves by spoken decision at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        final _FakeChannel thread = _FakeChannel();
        final List<_FakeChannel> voices = <_FakeChannel>[];
        final List<Map<String, Object?>> voiceStarts = <Map<String, Object?>>[];
        final List<Map<String, Object?>> decideRequests =
            <Map<String, Object?>>[];
        final _FakeVoiceAudio audio = _FakeVoiceAudio();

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
                  case '/health':
                    return http.Response(
                      '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                      200,
                    );
                  case '/voice/approval/prompt':
                    final Map<String, Object?> body =
                        jsonDecode(request.body) as Map<String, Object?>;
                    return http.Response(
                      jsonEncode(<String, Object?>{
                        'eligible': true,
                        'status': 'eligible',
                        'captureAllowed': true,
                        'voiceSessionId': body['voiceSessionId'],
                        'windowId': 'vaw-1',
                        'approvalId': body['approvalId'],
                        'threadId': body['threadId'],
                        'digest': body['digest'],
                        'language': 'en',
                        'promptText': 'Waiting for your approval. Alfred wants to Save a note. Say approve or reject.',
                        'expiresAt': '2099-01-01T00:00:00.000Z',
                        'sentences': <Map<String, Object?>>[
                          <String, Object?>{
                            'index': 0,
                            'text': 'Waiting for your approval. Alfred wants to Save a note. Say approve or reject.',
                            'language': 'en',
                            'durationMs': 400,
                            'audio': 'AQ==',
                          },
                        ],
                      }),
                      200,
                    );
                  case '/voice/approval/state':
                    return http.Response('{"ok":true}', 200);
                  case '/voice/approval/decide':
                    final Map<String, Object?> body =
                        jsonDecode(request.body) as Map<String, Object?>;
                    decideRequests.add(body);
                    return http.Response(
                      jsonEncode(<String, Object?>{
                        'accepted': true,
                        'decision': 'approve',
                        'approvalId': body['approvalId'],
                        'status': 'approved',
                        'message': 'Approved.',
                      }),
                      200,
                    );
                  default:
                    return http.Response('{}', 404);
                }
              }),
              webSocketChannelFactory: (Uri uri) {
                if (uri.path != '/voice') return thread;
                final _FakeChannel voice = _FakeChannel(
                  onSend: (Object? raw) {
                    voiceStarts.add(
                      jsonDecode(raw! as String) as Map<String, Object?>,
                    );
                  },
                );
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
        expect(find.text('Listening'), findsOneWidget);

        // One eligible write Approval arrives.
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

        // While prompt readback plays, capture is closed and phase is Speaking.
        expect(find.text('Speaking'), findsOneWidget);
        expect(audio.capturing, isFalse);
        expect(
          find.byKey(const ValueKey<String>('voice-spoken-approval-banner')),
          findsOneWidget,
        );
        expect(find.text('Reading pending action…'), findsOneWidget);
        final Finder card = find.descendant(
          of: find.byType(VoiceModeScreen),
          matching: find.byType(ApprovalCard),
        );
        expect(card, findsOneWidget);

        // Touch controls remain visible and inside VoiceModeScreen bounds.
        final Rect screenRect = tester.getRect(find.byType(VoiceModeScreen));
        final Finder approveBtn = find.descendant(
          of: card,
          matching: find.widgetWithText(FilledButton, 'Approve'),
        );
        final Finder rejectBtn = find.descendant(
          of: card,
          matching: find.widgetWithText(OutlinedButton, 'Reject'),
        );
        expect(approveBtn, findsOneWidget);
        expect(rejectBtn, findsOneWidget);
        expect(
          screenRect.contains(tester.getRect(approveBtn).bottomRight),
          isTrue,
        );

        // Finish readback playback -> decision window opens microphone.
        audio.finishPlayback();
        await tester.pump();
        await tester.pump();
        voices.last.sendRaw(<String, Object?>{'type': 'ready'});
        await tester.pump();

        expect(find.text('Decision window open — listening'), findsOneWidget);
        expect(find.text('Listening'), findsOneWidget);
        expect(audio.capturing, isTrue);
        expect(voiceStarts.last['approvalWindowId'], 'vaw-1');

        // Partial transcript must NOT resolve or call /voice/approval/decide.
        voices.last.sendRaw(<String, Object?>{
          'type': 'partial',
          'text': 'yes app',
        });
        await tester.pump();
        expect(decideRequests, isEmpty);

        // Final Italian or English decision resolves without a second tap.
        voices.last.sendRaw(<String, Object?>{
          'type': 'final',
          'text': 'yes approve it',
          'language': 'en',
          'approvalWindowId': 'vaw-1',
        });
        await tester.pump();
        await tester.pump();

        expect(decideRequests, hasLength(1));
        expect(decideRequests.single, containsPair('isFinal', true));
        expect(decideRequests.single, containsPair('source', 'asr_final'));
        expect(decideRequests.single, containsPair('windowId', 'vaw-1'));
        expect(
          decideRequests.single,
          containsPair('approvalId', 'apv-write-1'),
        );
        expect(decideRequests.single, containsPair('digest', _digestA));

        // Approval delta resolves card & banner and resumes ordinary listening.
        thread.sendFromServer(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 2,
            event: DeltaApprovalEvent(
              approval: _writeApproval(status: ApprovalStatus.approved),
            ),
          ),
        );
        await tester.pump();
        await tester.pump();
        voices.last.sendRaw(<String, Object?>{'type': 'ready'});
        await tester.pump();

        expect(
          find.byKey(const ValueKey<String>('voice-spoken-approval-banner')),
          findsNothing,
        );
        expect(find.byType(ApprovalCard), findsNothing);
        expect(find.text('Listening'), findsOneWidget);
      },
    );

    testWidgets(
      'stops capture immediately on destructive password Approval, keeps password touch flow, and resumes safely at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        final _FakeChannel thread = _FakeChannel();
        final List<_FakeChannel> voices = <_FakeChannel>[];
        final _FakeVoiceAudio audio = _FakeVoiceAudio();
        int promptCalls = 0;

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
                  case '/health':
                    return http.Response(
                      '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                      200,
                    );
                  case '/voice/approval/prompt':
                    promptCalls++;
                    return http.Response('{}', 500);
                  default:
                    return http.Response('{}', 404);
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
        expect(audio.capturing, isTrue);

        // Destructive Approval arrives -> capture stops immediately without even prompting voice.
        thread.sendFromServer(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 1,
            event: DeltaApprovalEvent(approval: _destructiveApproval()),
          ),
        );
        await tester.pump();
        await tester.pump();

        expect(promptCalls, 0);
        expect(audio.capturing, isFalse);
        expect(voices, hasLength(1));
        expect(find.text('Paused'), findsOneWidget);
        expect(
          find.text('Password required — voice capture stopped'),
          findsOneWidget,
        );
        final Finder card = find.descendant(
          of: find.byType(VoiceModeScreen),
          matching: find.byType(ApprovalCard),
        );
        expect(card, findsOneWidget);

        // Unmuting / tapping Approve uses the password dialog cleanly.
        await tester.tap(
          find.descendant(
            of: card,
            matching: find.widgetWithText(FilledButton, 'Approve'),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('Approve a destructive call?'), findsOneWidget);
        await tester.enterText(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.byType(TextField),
          ),
          'my-secret-password',
        );
        await tester.tap(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.widgetWithText(FilledButton, 'Approve'),
          ),
        );
        await tester.pump();

        expect(await thread.nextClientMessage(), isA<ClientHelloMessage>());
        final ClientApprovalDecisionMessage sent =
            await thread.nextClientMessage() as ClientApprovalDecisionMessage;
        expect(sent.password, 'my-secret-password');

        // Still paused until daemon confirms Approval resolution.
        expect(audio.capturing, isFalse);

        thread.sendFromServer(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 2,
            event: DeltaApprovalEvent(
              approval: _destructiveApproval(status: ApprovalStatus.approved),
            ),
          ),
        );
        await tester.pump();
        await tester.pump();
        voices.last.sendRaw(<String, Object?>{'type': 'ready'});
        await tester.pump();

        expect(voices, hasLength(2), reason: 'safe to resume listening');
        expect(audio.capturing, isTrue);
        expect(find.text('Listening'), findsOneWidget);
      },
    );
  }

  testWidgets(
    'refuses spoken window for multiple Approvals, handles Mute, and handles clarification',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      final _FakeChannel thread = _FakeChannel();
      final List<_FakeChannel> voices = <_FakeChannel>[];
      final _FakeVoiceAudio audio = _FakeVoiceAudio();
      int decideAttempts = 0;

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
                case '/health':
                  return http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  );
                case '/voice/approval/prompt':
                  final Map<String, Object?> body =
                      jsonDecode(request.body) as Map<String, Object?>;
                  return http.Response(
                    jsonEncode(<String, Object?>{
                      'eligible': true,
                      'status': 'eligible',
                      'captureAllowed': true,
                      'voiceSessionId': body['voiceSessionId'],
                      'windowId': 'vaw-clarify',
                      'approvalId': body['approvalId'],
                      'threadId': body['threadId'],
                      'digest': body['digest'],
                      'language': 'en',
                      'promptText': 'Say approve or reject.',
                      'expiresAt': '2099-01-01T00:00:00.000Z',
                      'sentences': const <Object?>[],
                    }),
                    200,
                  );
                case '/voice/approval/state':
                  return http.Response('{"ok":true}', 200);
                case '/voice/approval/decide':
                  decideAttempts++;
                  final Map<String, Object?> body =
                      jsonDecode(request.body) as Map<String, Object?>;
                  return http.Response(
                    jsonEncode(<String, Object?>{
                      'accepted': false,
                      'approvalId': body['approvalId'],
                      'reason': 'unrelated_affirmation',
                      'message': 'Please say approve or reject explicitly, or tap a button below.',
                      'clarify': true,
                    }),
                    409,
                  );
                default:
                  return http.Response('{}', 404);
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

      // Single approval -> caption-only prompt opens decision window immediately.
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
      voices.last.sendRaw(<String, Object?>{'type': 'ready'});
      await tester.pump();

      // Unrelated "yes" receives clarification without resolving.
      voices.last.sendRaw(<String, Object?>{
        'type': 'final',
        'text': 'yes',
        'approvalWindowId': 'vaw-clarify',
      });
      await tester.pump();
      await tester.pump();
      voices.last.sendRaw(<String, Object?>{'type': 'ready'});
      await tester.pump();

      expect(decideAttempts, 1);
      expect(
        find.text(
          'Please say approve or reject explicitly, or tap a button below.',
        ),
        findsOneWidget,
      );

      // Mute stops capture immediately.
      await tester.tap(find.byTooltip('Mute'));
      await tester.pump();
      expect(audio.capturing, isFalse);
      expect(find.text('Paused'), findsOneWidget);
      expect(
        find.text('Microphone muted — tap below or unmute'),
        findsOneWidget,
      );

      // A second Approval arrives -> multi-approval notice and Unmute keeps capture closed.
      thread.sendFromServer(
        DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 2,
          event: DeltaApprovalEvent(
            approval: _writeApproval(
              id: 'apv-write-2',
              toolLabel: 'Save note 2',
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.tap(find.byTooltip('Unmute'));
      await tester.pump();

      expect(audio.capturing, isFalse);
      expect(
        find.text('Multiple approvals waiting — tap one below'),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byType(VoiceModeScreen),
          matching: find.byType(ApprovalCard),
        ),
        findsNWidgets(2),
      );
    },
  );
}
