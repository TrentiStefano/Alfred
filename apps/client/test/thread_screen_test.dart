import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:alfred_client/activity_status_line.dart';
import 'package:alfred_client/agent_appearance.dart';
import 'package:alfred_client/agent_editor.dart';
import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/app.dart';
import 'package:alfred_client/approval_card.dart';
import 'package:alfred_client/approvals_screen.dart';
import 'package:alfred_client/desktop_title_bar.dart';
import 'package:alfred_client/floating_surface.dart';
import 'package:alfred_client/handoff_card.dart';
import 'package:alfred_client/permissions_screen.dart';
import 'package:alfred_client/profile_client.dart';
import 'package:alfred_client/push_bridge.dart';
import 'package:alfred_client/shopping_list_screen.dart';
import 'package:alfred_client/thread_screen.dart';
import 'package:alfred_client/voice_audio.dart';
import 'package:alfred_client/voice_mode_screen.dart';
import 'package:alfred_client/ws_client.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

class _FakeWebSocketSink implements WebSocketSink {
  _FakeWebSocketSink(this._inner, this._onClose);

  final StreamSink<Object?> _inner;
  final void Function(int? closeCode, String? closeReason) _onClose;

  @override
  void add(Object? data) {
    _inner.add(data);
  }

  @override
  void addError(Object error, [StackTrace? stackTrace]) {
    _inner.addError(error, stackTrace);
  }

  @override
  Future<void> addStream(Stream<Object?> stream) {
    return _inner.addStream(stream);
  }

  @override
  Future<void> close([int? closeCode, String? closeReason]) {
    _onClose(closeCode, closeReason);
    return _inner.close();
  }

  @override
  Future<void> get done => _inner.done;
}

class _FakeWebSocketChannel extends StreamChannelMixin<Object?>
    implements WebSocketChannel {
  _FakeWebSocketChannel({
    Completer<void>? readyCompleter,
    void Function(Object?)? receiveRaw,
  }) : _controller = StreamChannelController<Object?>(sync: true),
       _readyCompleter = readyCompleter ?? (Completer<void>()..complete()) {
    _sink = _FakeWebSocketSink(_controller.foreign.sink, (
      int? closeCode,
      String? closeReason,
    ) {
      _closeCode = closeCode;
      _closeReason = closeReason;
    });
    _localSubscription = _controller.local.stream.listen((Object? raw) {
      if (receiveRaw != null) {
        receiveRaw(raw);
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
  final Completer<void> _readyCompleter;
  late final _FakeWebSocketSink _sink;
  late final StreamSubscription<Object?> _localSubscription;
  final List<ClientMessage> _inbox = <ClientMessage>[];
  final List<Completer<ClientMessage>> _waiters = <Completer<ClientMessage>>[];
  int? _closeCode;
  String? _closeReason;

  Future<ClientMessage> nextClientMessage() {
    if (_inbox.isNotEmpty) {
      return Future<ClientMessage>.value(_inbox.removeAt(0));
    }
    final Completer<ClientMessage> completer = Completer<ClientMessage>();
    _waiters.add(completer);
    return completer.future;
  }

  void sendFromServer(DaemonMessage message) {
    sendRaw(message.toJson());
  }

  void sendRaw(Map<String, Object?> event) {
    _controller.local.sink.add(jsonEncode(event));
  }

  Iterable<ClientSubmitMessage> get submissions =>
      _inbox.whereType<ClientSubmitMessage>();

  void closeFromServer([int? closeCode, String? closeReason]) {
    _closeCode = closeCode;
    _closeReason = closeReason;
    unawaited(_localSubscription.cancel());
    unawaited(_controller.local.sink.close());
  }

  @override
  Stream<Object?> get stream => _controller.foreign.stream;

  @override
  WebSocketSink get sink => _sink;

  @override
  Future<void> get ready => _readyCompleter.future;

  @override
  String? get protocol => null;

  @override
  int? get closeCode => _closeCode;

  @override
  String? get closeReason => _closeReason;
}

final class _CountingPushBridge implements PushBridge {
  int unsubscribed = 0;

  @override
  PushPermission permission() => PushPermission.granted;

  @override
  Future<Map<String, Object?>?> current(String publicKey) async => null;

  @override
  Future<Map<String, Object?>> subscribe(String publicKey) =>
      throw UnimplementedError();

  @override
  Future<void> unsubscribe() async => unsubscribed += 1;

  /// Every count put on the app badge, in order.
  final List<int> badges = <int>[];

  @override
  Future<void> setBadge(int count) async => badges.add(count);
}

class _MemorySessionStorage implements ProfileSessionStorage {
  final Map<String, String> values = <String, String>{};
  String? token;

  @override
  Future<String?> read(String key) async => values[key] ?? token;

  @override
  Future<void> write(String key, String? value) async {
    if (value == null) {
      values.remove(key);
    } else {
      values[key] = value;
    }
    if (!key.endsWith('-language')) {
      token = value;
    }
  }
}

final class _FakeVoiceAudio implements VoiceAudio {
  @override
  Future<void> start(
    void Function(Uint8List) onChunk,
    void Function() onLost,
  ) async {}

  @override
  void stop() {}

  @override
  Future<void> play(Uint8List wav) async {}

  @override
  void interrupt() {}

  @override
  void dispose() {}
}

const String _digest =
    '3f1c9a2be4d07a6655c1d0b8e9f2a7c4d3b1e0f9a8c7b6d5e4f3a2b1c0d9e8f7';

const Approval _pendingNote = Approval(
  id: 'apv-001',
  agentName: 'Alfred',
  threadId: kDefaultMainThreadId,
  tool: 'alfred_save_note',
  toolLabel: 'Save a note',
  risk: ApprovalRisk.write,
  arguments: <String, Object?>{'text': 'Buy stamps'},
  digest: _digest,
  status: ApprovalStatus.pending,
  createdAt: '2026-12-06T12:00:00.000Z',
  expiresAt: '2026-12-13T12:00:00.000Z',
);

Approval _answered(ApprovalStatus status, {String? note}) => Approval(
  id: _pendingNote.id,
  agentName: _pendingNote.agentName,
  threadId: _pendingNote.threadId,
  tool: _pendingNote.tool,
  toolLabel: _pendingNote.toolLabel,
  risk: _pendingNote.risk,
  arguments: _pendingNote.arguments,
  digest: _pendingNote.digest,
  status: status,
  note: note,
  createdAt: _pendingNote.createdAt,
  expiresAt: _pendingNote.expiresAt,
);

/// A destructive call, whose Approval needs the Profile's password.
const Approval _pendingDelete = Approval(
  id: 'apv-002',
  agentName: 'Alfred',
  threadId: kDefaultMainThreadId,
  tool: 'alfred_delete_note',
  toolLabel: 'Delete a note',
  risk: ApprovalRisk.destructive,
  arguments: <String, Object?>{'text': 'Buy stamps'},
  digest: _digest,
  status: ApprovalStatus.pending,
  createdAt: '2026-12-06T12:00:00.000Z',
  expiresAt: '2026-12-13T12:00:00.000Z',
);

/// Another Profile's call that the Owner's explicit rule sent to this inbox.
const Approval _routedNote = Approval(
  id: 'apv-003',
  agentName: 'Robin',
  threadId: kDefaultMainThreadId,
  tool: 'alfred_save_note',
  toolLabel: 'Save a note',
  risk: ApprovalRisk.write,
  arguments: <String, Object?>{'text': 'Water the plants'},
  digest: _digest,
  status: ApprovalStatus.pending,
  createdAt: '2026-12-06T12:00:00.000Z',
  expiresAt: '2026-12-13T12:00:00.000Z',
  requestedBy: 'example-member',
);

/// Pumps Alfred connected to a fake daemon whose Thread waits for [approvals],
/// by default [_pendingNote].
Future<_FakeWebSocketChannel> _pumpWaitingThread(
  WidgetTester tester, {
  String? initialApprovalId,
  List<Approval> approvals = const <Approval>[_pendingNote],
  List<QueuedMessage>? queued,
  ThreadStatus status = ThreadStatus.streaming,
  PushBridge? pushBridge,
}) async {
  late _FakeWebSocketChannel channel;
  int requests = 0;
  await tester.pumpWidget(
    AlfredApp(
      daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
      webSocketChannelFactory: (Uri _) => channel = _FakeWebSocketChannel(),
      requestIdGenerator: () => 'req-apv-${++requests}',
      initialApprovalId: initialApprovalId,
      pushBridge: pushBridge,
    ),
  );
  await tester.pump();
  expect(await channel.nextClientMessage(), isA<ClientHelloMessage>());
  channel.sendFromServer(
    DaemonSnapshotMessage(
      protocolVersion: 1,
      seq: 0,
      thread: ThreadSnapshot(
        id: kDefaultMainThreadId,
        agentName: kDefaultMainAgentName,
        status: status,
        messages: const <ThreadMessage>[],
        approvals: approvals,
        queued: queued,
      ),
    ),
  );
  await tester.pumpAndSettle();
  return channel;
}

void _setViewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
}

Future<void> _answeredElsewhere(
  WidgetTester tester,
  _FakeWebSocketChannel channel,
) async {
  channel.sendFromServer(
    DaemonDeltaMessage(
      protocolVersion: 1,
      threadId: kDefaultMainThreadId,
      seq: 1,
      event: DeltaApprovalEvent(approval: _answered(ApprovalStatus.approved)),
    ),
  );
  await tester.pumpAndSettle();
}

const QueuedMessage _queuedEnvelopes = QueuedMessage(
  id: 'queued-7',
  requestId: 'req-envelopes',
  text: 'Also buy envelopes',
);

/// The daemon's deltas once the Approval is answered and the Agent picks up
/// the queued message: approved, the Owner message lands, the queue empties.
Future<void> _approvedAndPickedUp(
  WidgetTester tester,
  _FakeWebSocketChannel channel, {
  required String requestId,
  required String text,
}) async {
  final List<DeltaEvent> events = <DeltaEvent>[
    DeltaApprovalEvent(approval: _answered(ApprovalStatus.approved)),
    DeltaTurnStartEvent(
      messageId: 'entry-9',
      role: ThreadMessageRole.owner,
      text: text,
      requestId: requestId,
      createdAt: '2026-12-06T12:01:00.000Z',
    ),
    const DeltaTurnFinishEvent(messageId: 'entry-9'),
    const DeltaQueuedEvent(messages: <QueuedMessage>[]),
  ];
  for (int i = 0; i < events.length; i++) {
    channel.sendFromServer(
      DaemonDeltaMessage(
        protocolVersion: 1,
        threadId: kDefaultMainThreadId,
        seq: 1 + i,
        event: events[i],
      ),
    );
  }
  await tester.pumpAndSettle();
}

/// The daemon's Approval rules for one Tool, as the signed-in Profile sees them.
Map<String, Object?> _toolRules(
  String tool, {
  required String effectiveRisk,
  bool standingAllowed = false,
  bool ownerExplicit = false,
}) => <String, Object?>{
  'tool': tool,
  'label': tool,
  'available': true,
  'governed': true,
  'builtInRisk': effectiveRisk,
  'source': <String, Object?>{'kind': 'module', 'name': 'Notes demo'},
  'baseline': null,
  'ownerExplicit': ownerExplicit,
  'effectiveRisk': effectiveRisk,
  'ownRisk': null,
  'profileRisks': <Object?>[],
  'standingAllowed': standingAllowed,
  'standingApproval': false,
};

/// Pumps Alfred signed in as [username] against a fake daemon whose Thread
/// waits for [approvals] and whose Approval rules come from [rules], read
/// again on each request.
Future<_FakeWebSocketChannel> _pumpSignedInWaitingThread(
  WidgetTester tester, {
  required List<Approval> approvals,
  required List<Map<String, Object?>> Function() rules,
  String username = 'example-member',
}) async {
  final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
  int requests = 0;
  await tester.pumpWidget(
    AlfredApp(
      daemonBaseUri: Uri.parse('https://alfred.example.invalid'),
      profileStorage: _MemorySessionStorage()..token = 'session-token',
      requestIdGenerator: () => 'req-apv-${++requests}',
      httpClient: MockClient((http.Request request) async {
        return switch (request.url.path) {
          '/auth/session' => http.Response(
            jsonEncode(<String, Object?>{
              'username': username,
              'owner': username == 'owner',
              'passwordChangeRequired': false,
            }),
            200,
          ),
          '/auth/agents/main/appearance' => http.Response('null', 200),
          '/auth/shopping-list/drafts' => http.Response(
            jsonEncode(<String, Object?>{'surfaces': <Object?>[]}),
            200,
          ),
          '/auth/permissions' => http.Response(
            jsonEncode(<String, Object?>{'tools': rules()}),
            200,
          ),
          _ => http.Response('{}', 200),
        };
      }),
      webSocketChannelFactory: (Uri _) => channel,
    ),
  );
  await tester.pump();
  expect(await channel.nextClientMessage(), isA<ClientHelloMessage>());
  channel.sendFromServer(
    DaemonSnapshotMessage(
      protocolVersion: 1,
      seq: 0,
      thread: ThreadSnapshot(
        id: kDefaultMainThreadId,
        agentName: kDefaultMainAgentName,
        status: ThreadStatus.streaming,
        messages: const <ThreadMessage>[],
        approvals: approvals,
      ),
    ),
  );
  await tester.pumpAndSettle();
  return channel;
}

/// Opens the Approvals inbox the way each layout offers it.
Future<void> _openInbox(WidgetTester tester, int waiting) async {
  final Finder sidebar = find.text('Approvals ($waiting)');
  await tester.tap(
    sidebar.evaluate().isNotEmpty
        ? sidebar
        : find.byTooltip('Approvals: $waiting waiting'),
  );
  await tester.pumpAndSettle();
  expect(find.text('Approvals inbox'), findsOneWidget);
}

final Finder _allowFromNowOn = find.widgetWithText(
  OutlinedButton,
  'Approve and allow from now on',
);

Finder _inInbox(Finder finder) => find.descendant(
  of: find.byKey(const ValueKey<String>('approvals-inbox')),
  matching: finder,
);

void main() {
  group('phone header scrim', () {
    final Finder scrim = find.byKey(
      const ValueKey<String>('phone-header-scrim'),
    );

    testWidgets('fades from the top of the screen, behind the status bar', (
      WidgetTester tester,
    ) async {
      _setViewport(tester, const Size(390, 844));
      tester.view.padding = const FakeViewPadding(top: 47);
      await _pumpWaitingThread(tester);

      final Rect box = tester.getRect(scrim);
      expect(box.top, 0);
      expect(box.height, greaterThan(47 + 40));
      expect(
        tester.getTopLeft(find.byTooltip('Navigation')).dy,
        greaterThanOrEqualTo(47),
      );
      final BoxDecoration decoration =
          tester.widget<DecoratedBox>(scrim).decoration as BoxDecoration;
      expect(decoration.gradient, isNotNull);
      expect(decoration.color, isNull);
    });

    testWidgets('is an opaque surface under high contrast', (
      WidgetTester tester,
    ) async {
      _setViewport(tester, const Size(390, 844));
      tester.view.padding = const FakeViewPadding(top: 47);
      tester.platformDispatcher.accessibilityFeaturesTestValue =
          const FakeAccessibilityFeatures(highContrast: true);
      addTearDown(
        tester.platformDispatcher.clearAccessibilityFeaturesTestValue,
      );
      await _pumpWaitingThread(tester);

      final BoxDecoration decoration =
          tester.widget<DecoratedBox>(scrim).decoration as BoxDecoration;
      expect(decoration.gradient, isNull);
      expect(decoration.color!.a, 1);
    });

    testWidgets('is absent on desktop', (WidgetTester tester) async {
      _setViewport(tester, const Size(1280, 800));
      await _pumpWaitingThread(tester);
      expect(scrim, findsNothing);
    });
  });

  for (final (String layout, Size size) in <(String, Size)>[
    ('desktop', const Size(1280, 800)),
    ('iPhone', const Size(390, 844)),
  ]) {
    testWidgets(
      'on $layout a Profile approves and allows from now on, on the Thread '
      'card and in the inbox',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        final _FakeWebSocketChannel channel = await _pumpSignedInWaitingThread(
          tester,
          approvals: const <Approval>[_pendingNote],
          rules: () => <Map<String, Object?>>[
            _toolRules(
              'alfred_save_note',
              effectiveRisk: 'write',
              standingAllowed: true,
            ),
          ],
        );

        expect(_allowFromNowOn, findsOneWidget);
        await tester.tap(_allowFromNowOn);
        await tester.pump();
        final ClientApprovalDecisionMessage answer =
            await channel.nextClientMessage() as ClientApprovalDecisionMessage;
        expect(answer.approvalId, _pendingNote.id);
        expect(answer.decision, ApprovalDecision.approve);
        expect(answer.allowFromNowOn, isTrue);
        expect(answer.password, isNull);

        // The daemon refused it (the Owner had just switched Standing off on
        // another device): the call keeps waiting, answerable from the inbox.
        channel.sendFromServer(
          const DaemonErrorMessage(
            code: ProtocolErrorCode.approvalStandingUnavailable,
            message:
                "Standing Approval can't be granted for this call, so it is "
                'still waiting.',
            requestId: 'req-apv-1',
          ),
        );
        await tester.pumpAndSettle();
        await _openInbox(tester, 1);
        expect(_inInbox(_allowFromNowOn), findsOneWidget);
        await tester.tap(_inInbox(_allowFromNowOn));
        await tester.pump();
        final ClientApprovalDecisionMessage again =
            await channel.nextClientMessage() as ClientApprovalDecisionMessage;
        expect(again.allowFromNowOn, isTrue);
      },
    );

    testWidgets(
      "on $layout the Owner's own call never offers the choice while Owner "
      'explicit Approval is on',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        await _pumpSignedInWaitingThread(
          tester,
          username: 'owner',
          approvals: const <Approval>[_pendingNote],
          rules: () => <Map<String, Object?>>[
            _toolRules(
              'alfred_save_note',
              effectiveRisk: 'write',
              standingAllowed: true,
              ownerExplicit: true,
            ),
          ],
        );
        expect(find.text('Waiting for your Approval'), findsOneWidget);
        expect(_allowFromNowOn, findsNothing);
      },
    );

    testWidgets(
      'on $layout the choice is hidden where the rules would refuse it',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        await _pumpSignedInWaitingThread(
          tester,
          approvals: const <Approval>[
            _pendingNote,
            _pendingDelete,
            _routedNote,
          ],
          rules: () => <Map<String, Object?>>[
            // The Owner hasn't allowed Standing Approval for saving.
            _toolRules('alfred_save_note', effectiveRisk: 'write'),
            _toolRules(
              'alfred_delete_note',
              effectiveRisk: 'destructive',
              standingAllowed: true,
            ),
          ],
        );
        expect(find.text('Waiting for your Approval'), findsNWidgets(2));
        expect(_allowFromNowOn, findsNothing);
        await _openInbox(tester, 3);
        expect(
          _inInbox(find.text('Waiting for your Approval')),
          findsNWidgets(3),
        );
        expect(_inInbox(_allowFromNowOn), findsNothing);
      },
    );

    testWidgets(
      'on $layout an Approval routed to the Owner never offers the choice, '
      "and a live rule change offers it on the Owner's own call",
      (WidgetTester tester) async {
        _setViewport(tester, size);
        bool standingAllowed = false;
        final _FakeWebSocketChannel channel = await _pumpSignedInWaitingThread(
          tester,
          username: 'owner',
          approvals: const <Approval>[_routedNote, _pendingNote],
          rules: () => <Map<String, Object?>>[
            _toolRules(
              'alfred_save_note',
              effectiveRisk: 'write',
              standingAllowed: standingAllowed,
            ),
          ],
        );
        expect(_allowFromNowOn, findsNothing);

        standingAllowed = true;
        channel.sendFromServer(
          const DaemonRulesChangedMessage(
            protocolVersion: 1,
            change: RuleChange(
              id: 1,
              at: '2026-12-06T12:01:00.000Z',
              actor: 'owner',
              tool: 'alfred_save_note',
              kind: 'standing_allowed',
              profile: null,
              from: false,
              to: true,
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(_allowFromNowOn, findsOneWidget);
        await _openInbox(tester, 2);
        // Only on the Owner's own call; the routed one stays with its Profile.
        expect(
          find.descendant(
            of: find.byKey(ValueKey<String>('approval-${_pendingNote.id}')),
            matching: _allowFromNowOn,
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: find.byKey(ValueKey<String>('approval-${_routedNote.id}')),
            matching: _allowFromNowOn,
          ),
          findsNothing,
        );
      },
    );
  }

  for (final (String layout, Size size) in <(String, Size)>[
    ('desktop', const Size(1280, 800)),
    ('iPhone', const Size(390, 844)),
  ]) {
    testWidgets(
      'on $layout a message queued behind an Approval survives a reload and '
      'becomes a normal message once picked up',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        // A reload while the message waits: the snapshot carries it queued.
        final _FakeWebSocketChannel channel = await _pumpWaitingThread(
          tester,
          queued: const <QueuedMessage>[_queuedEnvelopes],
        );

        expect(find.text('Also buy envelopes'), findsOneWidget);
        expect(find.text('Waiting for the Approval above'), findsOneWidget);
        expect(
          find.bySemanticsLabel(
            'Owner (queued): Also buy envelopes. '
            'Waiting for the Approval above',
          ),
          findsOneWidget,
        );

        // The Approval card stays answerable while the message is queued.
        await tester.tap(find.widgetWithText(FilledButton, 'Approve'));
        await tester.pump();
        final ClientApprovalDecisionMessage answer =
            await channel.nextClientMessage() as ClientApprovalDecisionMessage;
        expect(answer.approvalId, _pendingNote.id);

        await _approvedAndPickedUp(
          tester,
          channel,
          requestId: 'req-envelopes',
          text: 'Also buy envelopes',
        );
        expect(find.text('Waiting for the Approval above'), findsNothing);
        expect(find.text('Also buy envelopes'), findsOneWidget);
        expect(
          find.bySemanticsLabel('Owner (complete): Also buy envelopes'),
          findsOneWidget,
        );
      },
    );
  }

  testWidgets(
    'a message sent while an Approval waits shows as queued at once',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      final _FakeWebSocketChannel channel = await _pumpWaitingThread(
        tester,
        status: ThreadStatus.idle,
      );

      await tester.enterText(find.byType(TextField), 'Also buy glue');
      await tester.pump();
      await tester.tap(find.byTooltip('Send'));
      await tester.pump();
      final ClientSubmitMessage submit =
          await channel.nextClientMessage() as ClientSubmitMessage;
      expect(submit.text, 'Also buy glue');

      channel
        ..sendFromServer(
          DaemonAckMessage(
            threadId: kDefaultMainThreadId,
            requestId: submit.requestId,
            submissionId: 'sub-2',
          ),
        )
        ..sendFromServer(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 1,
            event: DeltaQueuedEvent(
              messages: <QueuedMessage>[
                QueuedMessage(
                  id: 'queued-2',
                  requestId: submit.requestId,
                  text: 'Also buy glue',
                ),
              ],
            ),
          ),
        );
      await tester.pumpAndSettle();
      expect(find.text('Also buy glue'), findsOneWidget);
      expect(find.text('Waiting for the Approval above'), findsOneWidget);
      expect(find.widgetWithText(FilledButton, 'Approve'), findsOneWidget);
    },
  );

  testWidgets(
    'the desktop sidebar opens the Approvals inbox with a live count',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(1280, 800));
      final _FakeWebSocketChannel channel = await _pumpWaitingThread(tester);

      expect(find.text('Approvals (1)'), findsOneWidget);
      await tester.tap(find.text('Approvals (1)'));
      await tester.pumpAndSettle();

      expect(find.text('Approvals inbox'), findsOneWidget);
      expect(
        find.descendant(
          of: find.byKey(const ValueKey<String>('approvals-inbox')),
          matching: find.text('Waiting for your Approval'),
        ),
        findsOneWidget,
      );

      await _answeredElsewhere(tester, channel);
      expect(
        find.text('Nothing is waiting for your Approval.'),
        findsOneWidget,
      );
      expect(find.text('Approvals'), findsOneWidget);
    },
  );

  testWidgets(
    'on iPhone the Approvals badge opens the inbox and answers from it',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      final _FakeWebSocketChannel channel = await _pumpWaitingThread(tester);

      expect(
        find.descendant(
          of: find.byTooltip('Approvals: 1 waiting'),
          matching: find.text('1'),
        ),
        findsOneWidget,
      );
      await tester.tap(find.byTooltip('Approvals: 1 waiting'));
      await tester.pumpAndSettle();
      expect(find.text('Approvals inbox'), findsOneWidget);

      await tester.tap(find.widgetWithText(FilledButton, 'Approve'));
      await tester.pump();
      final ClientApprovalDecisionMessage answer =
          await channel.nextClientMessage() as ClientApprovalDecisionMessage;
      expect(answer.approvalId, 'apv-001');
      expect(answer.decision, ApprovalDecision.approve);

      await _answeredElsewhere(tester, channel);
      expect(
        find.text('Nothing is waiting for your Approval.'),
        findsOneWidget,
      );
      expect(find.byTooltip('Approvals: 1 waiting'), findsNothing);
    },
  );

  testWidgets(
    'a deep link opens that Approval, or says it is no longer waiting',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      final _FakeWebSocketChannel channel = await _pumpWaitingThread(
        tester,
        initialApprovalId: 'apv-001',
      );

      expect(find.text('Approval'), findsOneWidget);
      expect(find.textContaining('Buy stamps'), findsOneWidget);

      await _answeredElsewhere(tester, channel);
      expect(
        find.text(
          'This Approval was already answered or is no longer waiting.',
        ),
        findsOneWidget,
      );
      await tester.tap(find.text('Show all Approvals'));
      await tester.pumpAndSettle();
      expect(find.text('Approvals inbox'), findsOneWidget);
    },
  );

  testWidgets(
    'a waiting Approval shows exactly what will run and is approved once',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final _FakeWebSocketChannel channel = await _pumpWaitingThread(tester);

      expect(find.text('Waiting for your Approval'), findsOneWidget);
      expect(find.textContaining('Save a note'), findsOneWidget);
      expect(find.textContaining('Alfred'), findsWidgets);
      expect(find.textContaining('Write'), findsOneWidget);
      expect(find.textContaining('Buy stamps'), findsOneWidget);

      await tester.tap(find.widgetWithText(FilledButton, 'Approve'));
      await tester.pump();

      final ClientMessage sent = await channel.nextClientMessage();
      expect(sent, isA<ClientApprovalDecisionMessage>());
      final ClientApprovalDecisionMessage answer =
          sent as ClientApprovalDecisionMessage;
      expect(answer.approvalId, 'apv-001');
      expect(answer.decision, ApprovalDecision.approve);
      expect(answer.digest, _digest);
      expect(answer.note, isNull);
      expect(
        tester
            .widget<FilledButton>(find.widgetWithText(FilledButton, 'Approve'))
            .onPressed,
        isNull,
        reason: 'the card waits for the daemon instead of sending twice',
      );

      channel.sendFromServer(
        DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 1,
          event: DeltaApprovalEvent(
            approval: _answered(ApprovalStatus.approved),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Waiting for your Approval'), findsNothing);
    },
  );

  testWidgets(
    'approving a destructive call asks for the password, and a wrong one keeps the card',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      final _FakeWebSocketChannel channel = await _pumpWaitingThread(
        tester,
        approvals: const <Approval>[_pendingDelete],
      );
      expect(find.textContaining('Destructive'), findsOneWidget);

      await tester.tap(find.widgetWithText(FilledButton, 'Approve'));
      await tester.pumpAndSettle();
      expect(find.text('Approve a destructive call?'), findsOneWidget);
      await tester.tap(find.widgetWithText(TextButton, 'Cancel'));
      await tester.pumpAndSettle();

      await tester.tap(find.widgetWithText(FilledButton, 'Approve'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.widgetWithText(TextField, 'Password'),
        'not-my-password',
      );
      await tester.tap(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.widgetWithText(FilledButton, 'Approve'),
        ),
      );
      await tester.pumpAndSettle();

      // Cancelling sent nothing: the first answer is the one with a password.
      final ClientApprovalDecisionMessage answer =
          await channel.nextClientMessage() as ClientApprovalDecisionMessage;
      expect(answer.approvalId, 'apv-002');
      expect(answer.decision, ApprovalDecision.approve);
      expect(answer.password, 'not-my-password');

      channel.sendFromServer(
        const DaemonErrorMessage(
          code: ProtocolErrorCode.approvalPasswordRejected,
          message: 'That password is not right, so the call is still waiting.',
          requestId: 'req-apv-1',
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Waiting for your Approval'), findsOneWidget);
      expect(find.textContaining('password is not right'), findsOneWidget);
    },
  );

  testWidgets(
    'the open app keeps the Home Screen badge equal to the waiting Approvals',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      final _CountingPushBridge push = _CountingPushBridge();
      final _FakeWebSocketChannel channel = await _pumpWaitingThread(
        tester,
        pushBridge: push,
      );
      expect(push.badges, <int>[1]);

      await _answeredElsewhere(tester, channel);
      expect(push.badges, <int>[1, 0]);
    },
  );

  testWidgets('an Approval that expires leaves the Thread and the inbox', (
    WidgetTester tester,
  ) async {
    _setViewport(tester, const Size(1280, 800));
    final _FakeWebSocketChannel channel = await _pumpWaitingThread(tester);
    expect(find.text('Waiting for your Approval'), findsOneWidget);

    channel.sendFromServer(
      DaemonDeltaMessage(
        protocolVersion: 1,
        threadId: kDefaultMainThreadId,
        seq: 1,
        event: DeltaApprovalEvent(approval: _answered(ApprovalStatus.expired)),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Waiting for your Approval'), findsNothing);
    expect(find.text('Approvals'), findsOneWidget);
  });

  testWidgets(
    'an Approval routed from another Profile waits in the inbox, not the Thread',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(1280, 800));
      final _FakeWebSocketChannel channel = await _pumpWaitingThread(
        tester,
        approvals: const <Approval>[_routedNote],
      );
      expect(find.text('Waiting for your Approval'), findsNothing);

      await tester.tap(find.text('Approvals (1)'));
      await tester.pumpAndSettle();
      expect(
        find.text('Robin (for example-member) wants to: Save a note'),
        findsOneWidget,
      );
      await tester.tap(find.widgetWithText(FilledButton, 'Approve'));
      await tester.pump();
      final ClientApprovalDecisionMessage answer =
          await channel.nextClientMessage() as ClientApprovalDecisionMessage;
      expect(answer.approvalId, 'apv-003');
      expect(answer.password, isNull);
    },
  );

  testWidgets(
    'on iPhone a Profile rejects with a note, and a refused answer keeps the card',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final _FakeWebSocketChannel channel = await _pumpWaitingThread(tester);

      await tester.tap(find.widgetWithText(OutlinedButton, 'Reject'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.widgetWithText(TextField, 'Note for Alfred (optional)'),
        'Not today',
      );
      await tester.tap(find.widgetWithText(FilledButton, 'Reject'));
      await tester.pumpAndSettle();

      final ClientApprovalDecisionMessage answer =
          await channel.nextClientMessage() as ClientApprovalDecisionMessage;
      expect(answer.decision, ApprovalDecision.reject);
      expect(answer.note, 'Not today');

      channel.sendFromServer(
        const DaemonErrorMessage(
          code: ProtocolErrorCode.approvalMismatch,
          message: 'This Approval no longer matches the call that is waiting.',
          requestId: 'req-apv-1',
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Waiting for your Approval'), findsOneWidget);
      expect(find.textContaining('no longer matches the call'), findsOneWidget);
      expect(
        tester
            .widget<OutlinedButton>(
              find.widgetWithText(OutlinedButton, 'Reject'),
            )
            .onPressed,
        isNotNull,
      );

      channel.sendFromServer(
        DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 1,
          event: DeltaApprovalEvent(
            approval: _answered(ApprovalStatus.rejected, note: 'Not today'),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Waiting for your Approval'), findsNothing);
    },
  );

  testWidgets('signed-in Alfred opens and pins the Shopping List Page', (
    WidgetTester tester,
  ) async {
    final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
    bool pinned = false;
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('https://alfred.example'),
        profileStorage: _MemorySessionStorage()..token = 'session-token',
        httpClient: MockClient((http.Request request) async {
          if (request.url.path == '/auth/session') {
            return http.Response(
              jsonEncode(<String, Object?>{
                'username': 'owner',
                'owner': true,
                'passwordChangeRequired': false,
              }),
              200,
            );
          }
          if (request.url.path == '/auth/agents/main/appearance') {
            return http.Response('null', 200);
          }
          if (request.url.path == '/auth/shopping-list' &&
              request.method == 'GET') {
            return http.Response(
              jsonEncode(<String, Object?>{
                'enabled': true,
                'access': 'edit',
                'pinned': pinned,
                'items': <Object?>[],
              }),
              200,
            );
          }
          if (request.url.path == '/auth/shopping-list' &&
              request.method == 'POST') {
            final Map<String, Object?> body =
                jsonDecode(request.body) as Map<String, Object?>;
            pinned = body['pinned']! as bool;
            return http.Response('{}', 200);
          }
          return http.Response('{}', 200);
        }),
        webSocketChannelFactory: (Uri _) => channel,
      ),
    );
    await tester.pump();
    channel.sendFromServer(
      const DaemonSnapshotMessage(
        protocolVersion: 1,
        seq: 0,
        thread: ThreadSnapshot(
          id: 'main',
          agentName: 'Alfred',
          status: ThreadStatus.idle,
          messages: <ThreadMessage>[],
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Shopping List'));
    await tester.pumpAndSettle();
    expect(find.text('Shopping List'), findsOneWidget);
    await tester.tap(find.byTooltip('Pin Shopping List Page'));
    await tester.pumpAndSettle();
    expect(pinned, isTrue);
    expect(find.text('Shopping List'), findsWidgets);
  });

  testWidgets(
    'signed-in Alfred renders v1.0 Shopping List drafts on desktop and phone',
    (WidgetTester tester) async {
      Map<String, Object?> makeDraft(String id, String stage) {
        final bool picker = stage == 'picker';
        final List<Map<String, Object?>> components = <Map<String, Object?>>[
          <String, Object?>{
            'id': 'root',
            'component': 'Column',
            'children': picker
                ? <String>['title', 'list-shared', 'cancel']
                : <String>['title', 'destination', 'items', 'submit', 'cancel'],
          },
          <String, Object?>{
            'id': 'title',
            'component': 'Text',
            'text': picker
                ? 'Choose a Shopping List'
                : 'Review Shopping List batch',
          },
        ];
        if (picker) {
          components.addAll(<Map<String, Object?>>[
            <String, Object?>{
              'id': 'list-shared',
              'component': 'Button',
              'child': 'shared-label',
              'action': <String, Object?>{
                'event': <String, Object?>{
                  'name': 'select',
                  'context': <String, Object?>{'listId': 'shared'},
                },
              },
            },
            <String, Object?>{
              'id': 'shared-label',
              'component': 'Text',
              'text': 'Shared Shopping List',
            },
          ]);
        } else {
          components.addAll(<Map<String, Object?>>[
            <String, Object?>{
              'id': 'destination',
              'component': 'Text',
              'text': 'Shared Shopping List',
            },
            <String, Object?>{
              'id': 'items',
              'component': 'TextField',
              'value': <String, String>{'@path': '/itemsText'},
              'usageHint': 'multiline',
            },
            <String, Object?>{
              'id': 'submit',
              'component': 'Button',
              'child': 'submit-label',
              'action': <String, Object?>{
                'event': <String, Object?>{
                  'name': 'submit',
                  'context': <String, Object?>{
                    'itemsText': <String, String>{'@path': '/itemsText'},
                  },
                },
              },
            },
            <String, Object?>{
              'id': 'submit-label',
              'component': 'Text',
              'text': 'Submit batch',
            },
          ]);
        }
        components.addAll(<Map<String, Object?>>[
          <String, Object?>{
            'id': 'cancel',
            'component': 'Button',
            'child': 'cancel-label',
            'action': <String, Object?>{
              'event': <String, Object?>{
                'name': 'cancel',
                'context': <String, Object?>{},
              },
            },
          },
          <String, Object?>{
            'id': 'cancel-label',
            'component': 'Text',
            'text': 'Cancel',
          },
        ]);
        return <String, Object?>{
          'id': id,
          'listId': picker ? null : 'shared',
          'items': <String>['Tea', 'Rice'],
          'status': stage,
          'surface': <String, Object?>{
            'version': '1.0',
            'createSurface': <String, Object?>{
              'surfaceId': '$id-$stage',
              'catalogId': 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
              'components': components,
              'dataModel': <String, Object?>{
                'itemsText': 'Tea\nRice',
                'listId': picker ? null : 'shared',
              },
            },
          },
        };
      }

      final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
      Map<String, Object?> activeDraft = makeDraft('draft-desktop', 'picker');
      final List<Map<String, Object?>> submitted = <Map<String, Object?>>[];
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(1280, 900);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('https://alfred.example'),
          profileStorage: _MemorySessionStorage()..token = 'session-token',
          httpClient: MockClient((http.Request request) async {
            if (request.url.path == '/auth/session') {
              return http.Response(
                jsonEncode(<String, Object?>{
                  'username': 'owner',
                  'owner': true,
                  'passwordChangeRequired': false,
                }),
                200,
              );
            }
            if (request.url.path == '/auth/agents/main/appearance') {
              return http.Response('null', 200);
            }
            if (request.url.path == '/auth/shopping-list/drafts' &&
                request.method == 'GET') {
              return http.Response(
                jsonEncode(<String, Object?>{
                  'surfaces': <Object?>[activeDraft],
                }),
                200,
              );
            }
            if (request.url.path.startsWith('/auth/shopping-list/drafts/') &&
                request.method == 'POST') {
              final Map<String, Object?> body =
                  jsonDecode(request.body) as Map<String, Object?>;
              final Map<String, Object?> action =
                  body['action']! as Map<String, Object?>;
              if (action['name'] == 'select') {
                activeDraft = makeDraft('draft-desktop', 'draft');
              } else if (action['name'] == 'submit') {
                submitted.add(action);
                activeDraft = makeDraft('draft-phone', 'picker');
              } else if (action['name'] == 'cancel') {
                activeDraft = <String, Object?>{};
              }
              return http.Response('{}', 200);
            }
            return http.Response('{}', 200);
          }),
          webSocketChannelFactory: (Uri _) => channel,
        ),
      );
      await tester.pump();
      channel.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 0,
          thread: ThreadSnapshot(
            id: 'main',
            agentName: 'Alfred',
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[],
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Choose a Shopping List'), findsOneWidget);
      await tester.tap(find.text('Shared Shopping List'));
      await tester.pumpAndSettle();
      expect(find.text('Review Shopping List batch'), findsOneWidget);
      final Finder previewItems = find.byWidgetPredicate(
        (Widget widget) =>
            widget is TextField &&
            widget.decoration?.labelText == 'Items (one per line)',
      );
      await tester.enterText(previewItems, 'Tea\nBrown rice');
      await tester.tap(find.text('Submit batch'));
      await tester.pumpAndSettle();
      expect(submitted.single['context'], <String, Object?>{
        'itemsText': 'Tea\nBrown rice',
      });

      tester.view.physicalSize = const Size(390, 844);
      await tester.pump(const Duration(seconds: 2));
      await tester.pumpAndSettle();
      expect(find.text('Choose a Shopping List'), findsOneWidget);
      await tester.tap(find.text('Shared Shopping List'));
      await tester.pumpAndSettle();
      await tester.enterText(previewItems, 'Apples\nMilk');
      await tester.tap(find.text('Submit batch'));
      await tester.pumpAndSettle();
      expect(submitted.last['context'], <String, Object?>{
        'itemsText': 'Apples\nMilk',
      });
    },
  );

  testWidgets('desktop menus navigate without replacing the live Thread', (
    WidgetTester tester,
  ) async {
    final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
    int connections = 0;
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        httpClient: MockClient((http.Request _) async {
          return http.Response(
            '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
            200,
          );
        }),
        webSocketChannelFactory: (Uri _) {
          connections += 1;
          return channel;
        },
      ),
    );
    await tester.pump();
    channel.sendFromServer(
      const DaemonSnapshotMessage(
        protocolVersion: 1,
        seq: 0,
        thread: ThreadSnapshot(
          id: 'main',
          agentName: 'Alfred',
          status: ThreadStatus.idle,
          messages: <ThreadMessage>[],
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(
      find.descendant(
        of: find.byType(DesktopTitleBar),
        matching: find.text('File'),
      ),
      findsOneWidget,
    );
    expect(find.byTooltip('Close'), findsOneWidget);
    await tester.enterText(find.byType(TextField), 'Draft from the menu');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.comma);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(find.text('Daemon connected'), findsOneWidget);

    await tester.tap(find.text('File'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(MenuItemButton, 'Main Agent Thread'));
    await tester.pumpAndSettle();
    expect(find.text('Draft from the menu'), findsOneWidget);
    expect(connections, 1);

    await tester.tap(find.text('View'));
    await tester.pumpAndSettle();
    await tester.tap(
      find.widgetWithText(MenuItemButton, 'Show Thread details'),
    );
    await tester.pumpAndSettle();
    expect(find.text('Thread details'), findsOneWidget);

    tester.view.physicalSize = const Size(640, 600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpAndSettle();
    expect(find.byType(MenuBar), findsOneWidget);
    expect(find.text('Thread details'), findsNothing);
    expect(find.text('Draft from the menu'), findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.windows));

  testWidgets('GTK header commands use the live desktop shell', (
    WidgetTester tester,
  ) async {
    final List<MethodCall> configurations = <MethodCall>[];
    final TestDefaultBinaryMessenger messenger =
        tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(desktopTitleBarChannel, (
      MethodCall call,
    ) async {
      configurations.add(call);
      return null;
    });
    final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        httpClient: MockClient((http.Request _) async {
          return http.Response(
            '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
            200,
          );
        }),
        webSocketChannelFactory: (Uri _) => channel,
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byType(MenuBar), findsNothing);
    expect(
      configurations.last.arguments,
      containsPair('navigationEnabled', true),
    );

    Future<void> select(String command) async {
      await messenger.handlePlatformMessage(
        desktopTitleBarChannel.name,
        desktopTitleBarChannel.codec.encodeMethodCall(
          MethodCall('command', command),
        ),
        null,
      );
      await tester.pumpAndSettle();
    }

    await select('navigation');
    expect(
      configurations.last.arguments,
      containsPair('navigationLabel', 'Expand navigation'),
    );
    await select('settings');
    expect(find.text('Daemon connected'), findsOneWidget);
    await select('details');
    expect(find.text('Thread details'), findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.linux));

  testWidgets('macOS registers native Alfred, Edit, View, and Window menus', (
    WidgetTester tester,
  ) async {
    final List<MethodCall> menuUpdates = <MethodCall>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.menu,
      (MethodCall call) async {
        menuUpdates.add(call);
        return null;
      },
    );
    final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        webSocketChannelFactory: (Uri _) => channel,
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byType(MenuBar), findsNothing);
    expect(find.byType(PlatformMenuBar), findsOneWidget);
    expect(find.byType(DesktopTitleBar), findsOneWidget);
    final String publishedMenu = menuUpdates.last.arguments.toString();
    for (final String label in <String>[
      'Alfred',
      'Settings…',
      'Edit',
      'View',
      'Window',
    ]) {
      expect(publishedMenu, contains('label: $label'));
    }
    channel.sendFromServer(
      const DaemonSnapshotMessage(
        protocolVersion: 1,
        seq: 0,
        thread: ThreadSnapshot(
          id: 'main',
          agentName: 'Alfred',
          status: ThreadStatus.idle,
          messages: <ThreadMessage>[],
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Connected'), findsOneWidget);
    final int registrations = menuUpdates.length;
    await tester.enterText(find.byType(TextField), 'Draft with native menu');
    await tester.pumpAndSettle();
    expect(menuUpdates, hasLength(registrations));
  }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

  testWidgets('Agent appearance can be previewed from the desktop row', (
    WidgetTester tester,
  ) async {
    final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        webSocketChannelFactory: (Uri _) => channel,
      ),
    );
    await tester.pumpAndSettle();

    final Finder agentRow = find.widgetWithText(TextButton, 'Alfred');
    await tester.tap(agentRow, buttons: kSecondaryMouseButton);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Edit Agent'));
    await tester.pumpAndSettle();
    expect(find.text('Edit Agent'), findsOneWidget);
    expect(
      tester
          .widget<FilledButton>(find.widgetWithText(FilledButton, 'Save'))
          .onPressed,
      isNull,
    );

    await tester.enterText(
      find.widgetWithText(TextField, 'Name'),
      'Alfred Example',
    );
    await tester.tap(find.byTooltip('Pair right'));
    await tester.tap(find.text('Blue'));
    await tester.pumpAndSettle();
    expect(find.text('Alfred Example'), findsWidgets);

    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(agentRow, findsOneWidget);
    expect(find.text('Alfred Example'), findsNothing);
  });

  testWidgets('Agent appearance applies only after Save is acknowledged', (
    WidgetTester tester,
  ) async {
    final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
    Completer<AgentAppearance> saveResult = Completer<AgentAppearance>();
    final List<AgentAppearance> edits = <AgentAppearance>[];
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        webSocketChannelFactory: (Uri _) => channel,
        saveAgentAppearance: (AgentAppearance edit) {
          edits.add(edit);
          return saveResult.future;
        },
      ),
    );
    await tester.pumpAndSettle();
    final TextButton agentRow = tester.widget<TextButton>(
      find.widgetWithText(TextButton, 'Alfred'),
    );
    TextButton? focusedButton;
    for (int step = 0; step < 6 && focusedButton != agentRow; step++) {
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      focusedButton = FocusManager.instance.primaryFocus?.context
          ?.findAncestorWidgetOfExactType<TextButton>();
    }
    expect(focusedButton, same(agentRow));
    await tester.sendKeyEvent(LogicalKeyboardKey.contextMenu);
    await tester.pumpAndSettle();
    expect(find.text('Edit Agent'), findsOneWidget);

    final Finder name = find.widgetWithText(TextField, 'Name');
    final Finder save = find.widgetWithText(FilledButton, 'Save');
    await tester.enterText(name, '   ');
    await tester.pumpAndSettle();
    expect(find.text('Enter an Agent name.'), findsOneWidget);
    expect(tester.widget<FilledButton>(save).onPressed, isNull);

    await tester.enterText(name, '  Alfred Example  ');
    await tester.tap(find.byTooltip('Pair right'));
    await tester.tap(find.text('Blue'));
    await tester.pumpAndSettle();
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(find.text('Saving…'), findsOneWidget);
    final AgentAppearance requested = edits.single;
    expect(requested.name, 'Alfred Example');
    expect(requested.avatar, AgentAvatar.pairRight);
    expect(requested.ink, AgentInk.blue);
    expect(find.widgetWithText(TextButton, 'Alfred'), findsOneWidget);

    saveResult.completeError(StateError('Save rejected'));
    await tester.pumpAndSettle();
    expect(
      find.text('Could not save Agent appearance. Try again.'),
      findsOneWidget,
    );
    expect(find.widgetWithText(TextButton, 'Alfred'), findsOneWidget);

    saveResult = Completer<AgentAppearance>();
    await tester.tap(save);
    await tester.pumpAndSettle();
    saveResult.complete(edits.last);
    await tester.pumpAndSettle();
    expect(find.widgetWithText(TextButton, 'Alfred Example'), findsOneWidget);
    expect(find.byType(AgentAvatarImage), findsNWidgets(3));
    final AgentAvatarImage rowAvatar = tester.widget<AgentAvatarImage>(
      find.descendant(
        of: find.widgetWithText(TextButton, 'Alfred Example'),
        matching: find.byType(AgentAvatarImage),
      ),
    );
    expect(rowAvatar.avatar, AgentAvatar.pairRight);
    expect(rowAvatar.ink, AgentInk.blue);
    expect(find.text('Edit Agent'), findsNothing);
  });

  testWidgets('Alfred starts in light theme even when the OS is dark', (
    WidgetTester tester,
  ) async {
    final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
    tester.binding.platformDispatcher.platformBrightnessTestValue =
        Brightness.dark;
    addTearDown(
      tester.binding.platformDispatcher.clearPlatformBrightnessTestValue,
    );
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        webSocketChannelFactory: (Uri _) => channel,
        httpClient: MockClient((http.Request _) async {
          return http.Response(
            '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
            200,
          );
        }),
      ),
    );
    await tester.pumpAndSettle();
    expect(
      Theme.of(tester.element(find.byType(TextField))).brightness,
      Brightness.light,
    );
    await tester.tap(find.text('Settings'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Use dark theme'));
    await tester.pumpAndSettle();
    expect(
      Theme.of(tester.element(find.text('Daemon connected'))).brightness,
      Brightness.dark,
    );
  });

  testWidgets('Windows sign-in retains the integrated title bar', (
    WidgetTester tester,
  ) async {
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        profileStorage: _MemorySessionStorage(),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Sign in to Alfred'), findsOneWidget);
    expect(find.byType(DesktopTitleBar), findsOneWidget);
    expect(find.byTooltip('Close'), findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.windows));

  testWidgets(
    'off the tailnet a notification link shows Not connected, then opens the Approval',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      const String token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      final _MemorySessionStorage storage = _MemorySessionStorage()
        ..token = token;
      bool reachable = false;
      final http.Client api = MockClient((http.Request request) async {
        if (!reachable) throw http.ClientException('No route to host');
        return http.Response(
          '{"username":"test-owner","owner":true,"passwordChangeRequired":false}',
          200,
        );
      });
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('https://alfred-dev.example.ts.net'),
          httpClient: api,
          profileStorage: storage,
          initialApprovalId: 'apv-001',
          webSocketChannelFactory: (Uri _) {
            final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
            channels.add(channel);
            return channel;
          },
        ),
      );
      await tester.pump();
      await tester.pump();

      expect(find.text('Not connected'), findsOneWidget);
      expect(find.textContaining('Turn on Tailscale'), findsOneWidget);
      expect(storage.token, token, reason: 'the saved session is kept');

      reachable = true;
      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();
      expect(
        await channels.single.nextClientMessage(),
        isA<ClientHelloMessage>(),
      );
      channels.single.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 0,
          thread: ThreadSnapshot(
            id: kDefaultMainThreadId,
            agentName: kDefaultMainAgentName,
            status: ThreadStatus.streaming,
            messages: <ThreadMessage>[],
            approvals: <Approval>[_pendingNote],
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Approval'), findsOneWidget);
      expect(find.textContaining('Buy stamps'), findsOneWidget);
    },
  );

  testWidgets(
    'saves Agent appearance through the daemon and reloads on iPhone',
    (WidgetTester tester) async {
      const String token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      final _MemorySessionStorage storage = _MemorySessionStorage()
        ..token = token;
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
      Map<String, Object?>? storedAppearance;
      final http.Client api = MockClient((http.Request request) async {
        expect(request.headers['authorization'], 'Bearer $token');
        if (request.url.path == '/auth/session') {
          return http.Response(
            '{"username":"test-owner","owner":true,"passwordChangeRequired":false}',
            200,
          );
        }
        expect(request.url.path, '/auth/agents/main/appearance');
        if (request.method == 'POST') {
          final Map<String, Object?> appearance =
              jsonDecode(request.body) as Map<String, Object?>;
          if (appearance['name'] == 'Fixture Agent') {
            return http.Response('{"error":"duplicate_agent_name"}', 409);
          }
          storedAppearance = appearance;
        }
        return http.Response(jsonEncode(storedAppearance), 200);
      });
      final AlfredApp app = AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        httpClient: api,
        profileStorage: storage,
        reconnectDelay: (int _) => const Duration(milliseconds: 100),
        webSocketChannelFactory: (Uri _) {
          final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
          channels.add(channel);
          return channel;
        },
      );
      Future<void> connect() async {
        await tester.pumpAndSettle();
        expect(
          (await channels.last.nextClientMessage() as ClientHelloMessage)
              .sessionToken,
          token,
        );
        channels.last.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 0,
            thread: ThreadSnapshot(
              id: 'main',
              agentName: 'Alfred',
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[],
            ),
          ),
        );
        await tester.pumpAndSettle();
      }

      await tester.pumpWidget(app);
      await connect();
      await tester.tap(
        find.widgetWithText(TextButton, 'Alfred'),
        buttons: kSecondaryMouseButton,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Edit Agent'));
      await tester.pumpAndSettle();
      final Finder name = find.widgetWithText(TextField, 'Name');
      final Finder save = find.widgetWithText(FilledButton, 'Save');
      await tester.enterText(name, 'Fixture Agent');
      await tester.tap(find.byTooltip('Pair right'));
      await tester.tap(find.text('Plum'));
      await tester.pumpAndSettle();
      await tester.tap(save);
      await tester.pumpAndSettle();
      expect(
        find.text('An Agent in this Profile already uses that name.'),
        findsOneWidget,
      );
      expect(find.widgetWithText(TextButton, 'Alfred'), findsOneWidget);
      await tester.enterText(name, 'Kitchen Agent');
      await tester.tap(save);
      await tester.pumpAndSettle();
      expect(storedAppearance, <String, Object>{
        'name': 'Kitchen Agent',
        'avatarId': 'pair-right',
        'ink': 'plum',
      });
      expect(find.widgetWithText(TextButton, 'Kitchen Agent'), findsOneWidget);

      await tester.pumpWidget(const SizedBox());
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(390, 844);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);
      await tester.pumpWidget(app);
      await connect();
      expect(
        find.descendant(
          of: find.byType(AppBar),
          matching: find.text('Kitchen Agent'),
        ),
        findsOneWidget,
      );
      expect(
        tester
            .widget<AgentAvatarImage>(
              find.descendant(
                of: find.byType(AppBar),
                matching: find.byType(AgentAvatarImage),
              ),
            )
            .avatar,
        AgentAvatar.pairRight,
      );

      storedAppearance = <String, Object>{
        'name': 'Pantry Agent',
        'avatarId': 'pair-left',
        'ink': 'green',
      };
      channels.last.closeFromServer();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      await connect();
      expect(
        find.descendant(
          of: find.byType(AppBar),
          matching: find.text('Pantry Agent'),
        ),
        findsOneWidget,
      );
      expect(
        tester
            .widget<AgentAvatarImage>(
              find.descendant(
                of: find.byType(AppBar),
                matching: find.byType(AgentAvatarImage),
              ),
            )
            .ink,
        AgentInk.green,
      );
    },
  );

  testWidgets(
    'restores a Profile and clears its Thread when switching or signing out on iPhone',
    (WidgetTester tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(390, 844);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);
      final _MemorySessionStorage storage = _MemorySessionStorage();
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
      final List<String> signedOut = <String>[];
      const String ownerToken = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const String guestToken = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      Map<String, Object> profile(String username) => <String, Object>{
        'username': username,
        'owner': username == 'test-owner',
        'passwordChangeRequired': false,
      };
      final http.Client api = MockClient((http.Request request) async {
        final String? auth = request.headers['authorization'];
        switch (request.url.path) {
          case '/auth/sign-in':
            final Map<String, Object?> credentials =
                jsonDecode(request.body) as Map<String, Object?>;
            if (credentials['password'] != 'example-password') {
              return http.Response('{}', 401);
            }
            final String username = credentials['username']! as String;
            return http.Response(
              jsonEncode(<String, Object>{
                'token': username == 'test-owner' ? ownerToken : guestToken,
                'profile': profile(username),
              }),
              200,
            );
          case '/auth/session':
            expect(auth, 'Bearer $ownerToken');
            return http.Response(jsonEncode(profile('test-owner')), 200);
          case '/auth/profiles':
            expect(auth, 'Bearer $ownerToken');
            return http.Response('[]', 200);
          case '/auth/sign-out':
            signedOut.add(auth!);
            return http.Response('{}', 200);
          case '/voice/status':
            return http.Response('{"dictation":false}', 200);
          default:
            throw StateError('Unexpected route ${request.url.path}');
        }
      });
      final _CountingPushBridge push = _CountingPushBridge();
      final AlfredApp app = AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        httpClient: api,
        profileStorage: storage,
        pushBridge: push,
        webSocketChannelFactory: (Uri _) {
          final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
          channels.add(channel);
          return channel;
        },
      );
      Future<void> signIn(String username, String password) async {
        await tester.enterText(find.byType(TextField).first, username);
        await tester.enterText(find.byType(TextField).last, password);
        await tester.tap(find.text('Sign in'));
        await tester.pumpAndSettle();
      }

      await tester.pumpWidget(app);
      await tester.pumpAndSettle();
      expect(channels, isEmpty);
      await signIn('test-owner', 'example-password');
      expect(storage.token, ownerToken);
      expect(
        (await channels.single.nextClientMessage() as ClientHelloMessage)
            .sessionToken,
        ownerToken,
      );

      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(app);
      await tester.pumpAndSettle();
      expect(
        (await channels.last.nextClientMessage() as ClientHelloMessage)
            .sessionToken,
        ownerToken,
      );
      channels.last.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 0,
          thread: ThreadSnapshot(
            id: 'main',
            agentName: 'Owner fixture Agent',
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[],
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Private draft');
      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Profile'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Switch Profile'));
      await tester.pumpAndSettle();
      expect(storage.token, isNull);
      expect(find.text('Private draft'), findsNothing);
      expect(find.text('Owner fixture Agent'), findsNothing);
      await signIn('test-guest', 'wrong-password');
      expect(channels, hasLength(2));
      await signIn('test-guest', 'example-password');
      expect(
        (await channels.last.nextClientMessage() as ClientHelloMessage)
            .sessionToken,
        guestToken,
      );
      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Profile'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Sign out'));
      await tester.pumpAndSettle();
      expect(signedOut, <String>['Bearer $ownerToken', 'Bearer $guestToken']);
      expect(
        push.unsubscribed,
        2,
        reason: 'switching and signing out remove the device subscription',
      );
      expect(storage.token, isNull);
      expect(find.text('Sign in to Alfred'), findsOneWidget);
    },
  );
  testWidgets('desktop Settings preserves the live Thread and draft', (
    WidgetTester tester,
  ) async {
    final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
    int connections = 0;
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        httpClient: MockClient((http.Request request) async {
          expect(request.url.path, '/health');
          return http.Response(
            '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
            200,
          );
        }),
        webSocketChannelFactory: (Uri _) {
          connections += 1;
          return channel;
        },
      ),
    );
    await tester.pump();
    channel.sendFromServer(
      const DaemonSnapshotMessage(
        protocolVersion: 1,
        seq: 0,
        thread: ThreadSnapshot(
          id: 'main',
          agentName: 'Main Agent Example',
          status: ThreadStatus.idle,
          messages: <ThreadMessage>[],
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Settings'), findsOneWidget);
    await tester.enterText(find.byType(TextField), 'Keep this draft');
    await tester.tap(find.byTooltip('Collapse navigation'));
    await tester.pumpAndSettle();
    expect(find.text('Settings'), findsNothing);

    await tester.tap(find.bySemanticsLabel('Settings'));
    await tester.pumpAndSettle();
    expect(find.text('Daemon connected'), findsOneWidget);
    expect(find.byType(TextField).hitTestable(), findsNothing);

    await tester.tap(find.bySemanticsLabel('Main Agent Example'));
    await tester.pumpAndSettle();
    expect(find.text('Keep this draft'), findsOneWidget);
    expect(find.text('Connected'), findsOneWidget);
    expect(connections, 1);

    await tester.tap(find.byTooltip('Expand navigation'));
    await tester.pumpAndSettle();
    expect(find.text('Settings'), findsOneWidget);
  });

  testWidgets(
    'desktop dictation sends only the final transcript when enabled',
    (WidgetTester tester) async {
      final _MemorySessionStorage storage = _MemorySessionStorage();
      final _FakeWebSocketChannel thread = _FakeWebSocketChannel();
      final List<Object?> voiceCommands = <Object?>[];
      late _FakeWebSocketChannel voice;

      await tester.pumpWidget(
        MaterialApp(
          home: ThreadScreen(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            sessionToken: 'test-token',
            dictationStorage: (storage: storage, key: 'dictation-test'),
            voiceAudio: _FakeVoiceAudio(),
            httpClient: MockClient(
              (http.Request request) async => switch (request.url.path) {
                '/voice/status' => http.Response('{"dictation":true}', 200),
                '/health' => http.Response(
                  '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                  200,
                ),
                _ => http.Response('{}', 404),
              },
            ),
            webSocketChannelFactory: (Uri uri) => uri.path == '/voice'
                ? voice = _FakeWebSocketChannel(receiveRaw: voiceCommands.add)
                : thread,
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

      Future<void> finalize(String transcript) async {
        await tester.tap(find.byTooltip('Dictate'));
        await tester.pump();
        voice.sendRaw(<String, Object?>{'type': 'ready'});
        voice.sendRaw(<String, Object?>{
          'type': 'partial',
          'text': 'Live words',
        });
        await tester.pump();
        expect(find.text('Live words'), findsOneWidget);
        expect(thread.submissions, isEmpty);
        await tester.tap(find.byTooltip('Finish dictation'));
        await tester.pump();
        expect(voiceCommands.last, '{"type":"stop"}');
        expect(thread.submissions, isEmpty);
        voice.sendRaw(<String, Object?>{'type': 'final', 'text': transcript});
        await tester.pumpAndSettle();
      }

      await finalize('Editable dictation');
      expect(find.text('Editable dictation'), findsOneWidget);
      expect(thread.submissions, isEmpty);

      await tester.tap(find.bySemanticsLabel('Settings'));
      await tester.pumpAndSettle();
      final Finder toggle = find.widgetWithText(
        SwitchListTile,
        'Send dictation automatically',
      );
      expect(tester.widget<SwitchListTile>(toggle).value, isFalse);
      await tester.tap(toggle);
      await tester.pumpAndSettle();
      expect(tester.widget<SwitchListTile>(toggle).value, isTrue);
      expect(storage.token, 'true');

      await tester.tap(find.bySemanticsLabel(kDefaultMainAgentName));
      await tester.pumpAndSettle();
      await finalize('Check my inbox');
      expect(thread.submissions.single.text, 'Check my inbox');
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller?.text,
        'Editable dictation',
      );
    },
  );

  testWidgets('Thread details start closed and show the live Thread', (
    WidgetTester tester,
  ) async {
    final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        webSocketChannelFactory: (Uri _) => channel,
      ),
    );
    await tester.pump();
    channel.sendFromServer(
      const DaemonSnapshotMessage(
        protocolVersion: 1,
        seq: 0,
        thread: ThreadSnapshot(
          id: 'main',
          agentName: 'Alfred',
          status: ThreadStatus.idle,
          messages: <ThreadMessage>[],
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Thread details'), findsNothing);
    await tester.tap(find.byTooltip('Show Thread details'));
    await tester.pumpAndSettle();
    expect(find.text('Thread details'), findsOneWidget);
    expect(find.text('main'), findsOneWidget);

    await tester.tap(find.byTooltip('Collapse navigation'));
    await tester.pumpAndSettle();
    expect(find.text('Thread details'), findsOneWidget);
    await tester.tap(find.byTooltip('Hide Thread details'));
    await tester.pumpAndSettle();
    expect(find.text('Thread details'), findsNothing);
  });

  testWidgets(
    'Thread details renders as an 8px-inset 16px-radius card and AppBar obeys high-contrast',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(size: Size(1280, 800)),
          child: AlfredApp(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            webSocketChannelFactory: (Uri _) => channel,
          ),
        ),
      );
      await tester.pump();
      channel.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 0,
          thread: ThreadSnapshot(
            id: 'main',
            agentName: 'Alfred',
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[],
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.descendant(
          of: find.byType(AppBar),
          matching: find.byType(FloatingSurface),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byType(AppBar),
          matching: find.byType(BackdropFilter),
        ),
        findsOneWidget,
      );

      await tester.tap(find.byTooltip('Show Thread details'));
      await tester.pumpAndSettle();

      expect(find.byType(VerticalDivider), findsNothing);
      final Finder detailsCardFinder = find
          .ancestor(
            of: find.text('Thread details'),
            matching: find.byType(Card),
          )
          .first;
      final Card detailsCard = tester.widget<Card>(detailsCardFinder);
      expect(
        (detailsCard.shape! as RoundedRectangleBorder).borderRadius,
        BorderRadius.circular(16),
      );
      final Rect threadScaffoldRect = tester.getRect(
        find
            .ancestor(of: find.byType(AppBar), matching: find.byType(Scaffold))
            .first,
      );
      final Rect cardRect = tester.getRect(detailsCardFinder);
      expect(threadScaffoldRect.right - cardRect.right, 8);
      expect(threadScaffoldRect.bottom - cardRect.bottom, 8);

      // High-contrast mode removes BackdropFilter blur and renders opaque chrome.
      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(size: Size(1280, 800), highContrast: true),
          child: AlfredApp(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            webSocketChannelFactory: (Uri _) => _FakeWebSocketChannel(),
          ),
        ),
      );
      await tester.pump();
      expect(
        find.descendant(
          of: find.byType(AppBar),
          matching: find.byType(BackdropFilter),
        ),
        findsNothing,
      );
    },
  );

  test('deriveWebSocketUri maps http/https base URIs to /ws', () {
    expect(
      deriveWebSocketUri(Uri.parse('http://127.0.0.1:4040')),
      Uri.parse('ws://127.0.0.1:4040/ws'),
    );
    expect(
      deriveWebSocketUri(Uri.parse('https://alfred.example:8443')),
      Uri.parse('wss://alfred.example:8443/ws'),
    );
  });

  testWidgets(
    'performs hello -> snapshot handshake, renders Thread, and submits prompt with requestId',
    (WidgetTester tester) async {
      final List<Uri> connectedUris = <Uri>[];
      late _FakeWebSocketChannel fakeChannel;
      final Completer<void> readyCompleter = Completer<void>();
      int requestCounter = 0;

      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          webSocketChannelFactory: (Uri uri) {
            connectedUris.add(uri);
            fakeChannel = _FakeWebSocketChannel(readyCompleter: readyCompleter);
            return fakeChannel;
          },
          requestIdGenerator: () {
            requestCounter += 1;
            return 'req-test-$requestCounter';
          },
        ),
      );
      await tester.pump();

      expect(connectedUris, <Uri>[Uri.parse('ws://127.0.0.1:4040/ws')]);
      expect(find.text('Connecting'), findsOneWidget);

      readyCompleter.complete();
      await tester.pump();

      final ClientMessage hello = await fakeChannel.nextClientMessage();
      expect(hello, isA<ClientHelloMessage>());
      expect((hello as ClientHelloMessage).protocolVersion, 1);

      fakeChannel.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 0,
          thread: ThreadSnapshot(
            id: kDefaultMainThreadId,
            agentName: kDefaultMainAgentName,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[
              ThreadMessage(
                id: 'msg-0',
                role: ThreadMessageRole.agent,
                text: 'Welcome back.',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-11-27T12:00:00.000Z',
              ),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Connected'), findsOneWidget);
      expect(find.text('Welcome back.'), findsOneWidget);

      // Type and submit a prompt
      await tester.enterText(find.byType(TextField), 'Check my inbox');
      await tester.pump();
      await tester.tap(find.byTooltip('Send'));
      await tester.pump();

      final ClientMessage submitted = await fakeChannel.nextClientMessage();
      expect(submitted, isA<ClientSubmitMessage>());
      final ClientSubmitMessage submitMsg = submitted as ClientSubmitMessage;
      expect(submitMsg.threadId, kDefaultMainThreadId);
      expect(submitMsg.requestId, 'req-test-1');
      expect(submitMsg.text, 'Check my inbox');

      fakeChannel.sendFromServer(
        const DaemonAckMessage(
          threadId: kDefaultMainThreadId,
          requestId: 'req-test-1',
          submissionId: 'sub-1',
          deduplicated: false,
        ),
      );
      fakeChannel.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 1,
          thread: ThreadSnapshot(
            id: kDefaultMainThreadId,
            agentName: kDefaultMainAgentName,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[
              ThreadMessage(
                id: 'msg-0',
                role: ThreadMessageRole.agent,
                text: 'Welcome back.',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-11-27T12:00:00.000Z',
              ),
              ThreadMessage(
                id: 'msg-1',
                role: ThreadMessageRole.owner,
                text: 'Check my inbox',
                status: ThreadMessageStatus.complete,
                requestId: 'req-test-1',
                createdAt: '2026-11-27T12:00:01.000Z',
              ),
              ThreadMessage(
                id: 'msg-2',
                role: ThreadMessageRole.agent,
                text: 'Stub Alfred received: Check my inbox',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-11-27T12:00:01.000Z',
              ),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Check my inbox'), findsOneWidget);
      expect(find.text('Stub Alfred received: Check my inbox'), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'surfaces clear version-mismatch error when hello is rejected and does not auto-reconnect',
    (WidgetTester tester) async {
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];

      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          webSocketChannelFactory: (Uri _) {
            final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
            channels.add(channel);
            return channel;
          },
          reconnectDelay: (_) => Duration.zero,
          maxReconnectAttempts: 3,
        ),
      );
      await tester.pump();

      channels.first.sendFromServer(
        const DaemonErrorMessage(
          code: ProtocolErrorCode.unsupportedProtocolVersion,
          message: 'Unsupported protocol version 1; expected 2.',
          protocolVersion: 1,
          expectedProtocolVersion: 2,
        ),
      );
      channels.first.closeFromServer(1008, 'unsupported_protocol_version');
      await tester.pumpAndSettle();

      expect(channels, hasLength(1));
      expect(find.text('Error'), findsOneWidget);
      expect(
        find.textContaining('Unsupported protocol version'),
        findsOneWidget,
      );
      expect(find.textContaining('v2'), findsOneWidget);
    },
  );

  testWidgets(
    'shows Reconnecting then Disconnected when reconnect attempts exhaust and reconnects on tap',
    (WidgetTester tester) async {
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];

      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          webSocketChannelFactory: (Uri _) {
            final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
            channels.add(channel);
            return channel;
          },
          reconnectDelay: (_) => const Duration(milliseconds: 20),
          maxReconnectAttempts: 1,
        ),
      );
      await tester.pump();

      channels.first.sendFromServer(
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
      expect(find.text('Connected'), findsOneWidget);

      // Unexpected close triggers Reconnecting while backing off.
      channels.first.closeFromServer(1001, 'server_shutdown');
      await tester.pump();
      expect(find.text('Reconnecting'), findsOneWidget);

      // Backoff timer fires and opens attempt #2.
      await tester.pump(const Duration(milliseconds: 25));
      expect(channels, hasLength(2));

      // Attempt #2 also drops before handshake; attempts exhausted -> Disconnected.
      channels[1].closeFromServer(1006, 'connection_lost');
      await tester.pump();
      expect(find.text('Disconnected'), findsOneWidget);
      expect(find.widgetWithText(OutlinedButton, 'Reconnect'), findsOneWidget);

      // Manual Reconnect button opens attempt #3 and recovers.
      await tester.tap(find.widgetWithText(OutlinedButton, 'Reconnect'));
      await tester.pump();
      expect(channels, hasLength(3));

      channels.last.sendFromServer(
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
      expect(find.text('Connected'), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'streams incremental deltas live (Streaming -> Connected) and handles turn_error recovery',
    (WidgetTester tester) async {
      late _FakeWebSocketChannel fakeChannel;

      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          webSocketChannelFactory: (Uri _) {
            fakeChannel = _FakeWebSocketChannel();
            return fakeChannel;
          },
          requestIdGenerator: () => 'req-stream-ui-1',
        ),
      );
      await tester.pump();
      await fakeChannel.nextClientMessage(); // hello

      fakeChannel.sendFromServer(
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
      expect(find.text('Connected'), findsOneWidget);

      await tester.enterText(find.byType(TextField), 'Hello');
      await tester.pump();
      await tester.tap(find.byTooltip('Send'));
      await tester.pump();
      await fakeChannel.nextClientMessage(); // submit

      fakeChannel.sendFromServer(
        const DaemonAckMessage(
          threadId: kDefaultMainThreadId,
          requestId: 'req-stream-ui-1',
          submissionId: 'sub-1',
        ),
      );
      fakeChannel.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 1,
          event: DeltaTurnStartEvent(
            messageId: 'm-owner-1',
            role: ThreadMessageRole.owner,
            text: 'Hello',
            requestId: 'req-stream-ui-1',
            createdAt: '2026-11-27T12:00:00.000Z',
          ),
        ),
      );
      fakeChannel.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 2,
          event: DeltaTurnFinishEvent(messageId: 'm-owner-1'),
        ),
      );
      fakeChannel.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 3,
          event: DeltaTurnStartEvent(
            messageId: 'live-gen-1',
            role: ThreadMessageRole.agent,
            createdAt: '2026-11-27T12:00:01.000Z',
          ),
        ),
      );
      fakeChannel.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 4,
          event: DeltaTextDeltaEvent(messageId: 'live-gen-1', delta: 'Good '),
        ),
      );
      await tester.pump();

      expect(find.text('Streaming'), findsOneWidget);
      expect(find.text('Good '), findsOneWidget);

      fakeChannel.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 5,
          event: DeltaTextDeltaEvent(
            messageId: 'live-gen-1',
            delta: 'morning!',
          ),
        ),
      );
      fakeChannel.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 6,
          event: DeltaTurnFinishEvent(messageId: 'live-gen-1'),
        ),
      );
      await tester.pump();

      expect(find.text('Connected'), findsOneWidget);
      expect(find.text('Good morning!'), findsOneWidget);

      // A turn_error updates status to Error, displays error message, and still allows follow-up submit.
      fakeChannel.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 7,
          event: DeltaTurnStartEvent(
            messageId: 'live-gen-2',
            role: ThreadMessageRole.agent,
            createdAt: '2026-11-27T12:00:02.000Z',
          ),
        ),
      );
      fakeChannel.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 8,
          event: DeltaTurnErrorEvent(
            messageId: 'live-gen-2',
            status: ThreadMessageStatus.error,
            message: 'Model request failed.',
          ),
        ),
      );
      await tester.pump();

      // A failed turn is not a dropped connection: stay Connected, no Reconnect button,
      // show the turn error in the Thread and a banner, and keep the composer usable.
      expect(find.text('Connected'), findsOneWidget);
      expect(find.text('Error'), findsNothing);
      expect(find.widgetWithText(OutlinedButton, 'Reconnect'), findsNothing);
      expect(find.text('Model request failed.'), findsOneWidget);
      expect(
        find.text(
          'Alfred could not finish the last reply: Model request failed.',
        ),
        findsOneWidget,
      );
      expect(tester.widget<TextField>(find.byType(TextField)).enabled, isTrue);

      // Sending the next prompt clears the turn error banner.
      await tester.enterText(find.byType(TextField), 'Try again');
      await tester.pump();
      await tester.tap(find.byTooltip('Send'));
      await tester.pump();
      final ClientMessage retry = await fakeChannel.nextClientMessage();
      expect(retry, isA<ClientSubmitMessage>());
      expect(
        find.text(
          'Alfred could not finish the last reply: Model request failed.',
        ),
        findsNothing,
      );

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'resyncs mid-stream disconnect via hello -> snapshot -> delta without losing or duplicating tokens',
    (WidgetTester tester) async {
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];

      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          webSocketChannelFactory: (Uri _) {
            final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
            channels.add(channel);
            return channel;
          },
          reconnectDelay: (_) => Duration.zero,
          maxReconnectAttempts: 3,
        ),
      );
      await tester.pump();
      await channels.first.nextClientMessage(); // hello

      channels.first.sendFromServer(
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

      channels.first.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 1,
          event: DeltaTurnStartEvent(
            messageId: 'live-gen-1',
            role: ThreadMessageRole.agent,
            createdAt: '2026-11-27T12:00:00.000Z',
          ),
        ),
      );
      channels.first.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 2,
          event: DeltaTextDeltaEvent(messageId: 'live-gen-1', delta: 'Part 1 '),
        ),
      );
      await tester.pump();
      expect(find.text('Streaming'), findsOneWidget);
      expect(find.text('Part 1 '), findsOneWidget);

      // Socket drops mid-stream and auto-reconnects.
      channels.first.closeFromServer(1006, 'network_drop');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 1));
      expect(channels, hasLength(2));

      final ClientMessage hello2 = await channels[1].nextClientMessage();
      expect(hello2, isA<ClientHelloMessage>());

      // Daemon sends fresh snapshot with seq: 3 (already includes 'Part 1 Part 2 ').
      channels[1].sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 3,
          thread: ThreadSnapshot(
            id: kDefaultMainThreadId,
            agentName: kDefaultMainAgentName,
            status: ThreadStatus.streaming,
            messages: <ThreadMessage>[
              ThreadMessage(
                id: 'live-gen-1',
                role: ThreadMessageRole.agent,
                text: 'Part 1 Part 2 ',
                status: ThreadMessageStatus.streaming,
                createdAt: '2026-11-27T12:00:00.000Z',
              ),
            ],
          ),
        ),
      );
      // Stale delta (seq <= 3) must be ignored; seq 4 and 5 apply cleanly.
      channels[1].sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 3,
          event: DeltaTextDeltaEvent(messageId: 'live-gen-1', delta: 'Part 2 '),
        ),
      );
      channels[1].sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 4,
          event: DeltaTextDeltaEvent(messageId: 'live-gen-1', delta: 'Part 3!'),
        ),
      );
      channels[1].sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 5,
          event: DeltaTurnFinishEvent(messageId: 'live-gen-1'),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Connected'), findsOneWidget);
      expect(find.text('Part 1 Part 2 Part 3!'), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'preserves unacknowledged requestId across disconnect and retries automatically with same requestId',
    (WidgetTester tester) async {
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
      int requestCounter = 0;

      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          webSocketChannelFactory: (Uri _) {
            final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
            channels.add(channel);
            return channel;
          },
          requestIdGenerator: () {
            requestCounter += 1;
            return 'req-retry-$requestCounter';
          },
          reconnectDelay: (_) => Duration.zero,
          maxReconnectAttempts: 3,
        ),
      );
      await tester.pump();
      await channels.first.nextClientMessage(); // hello

      channels.first.sendFromServer(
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

      // Submit a prompt; no ack arrives before the socket drops.
      await tester.enterText(find.byType(TextField), 'Retry me');
      await tester.pump();
      await tester.tap(find.byTooltip('Send'));
      await tester.pump();

      final ClientSubmitMessage firstSubmit =
          await channels.first.nextClientMessage() as ClientSubmitMessage;
      expect(firstSubmit.requestId, 'req-retry-1');
      expect(firstSubmit.text, 'Retry me');

      channels.first.closeFromServer(1006, 'dropped_before_ack');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 1));
      expect(channels, hasLength(2));

      await channels[1].nextClientMessage(); // hello
      // Snapshot after reconnect does NOT include req-retry-1 -> client automatically retries with same requestId.
      channels[1].sendFromServer(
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
      await tester.pump();

      final ClientSubmitMessage retriedSubmit =
          await channels[1].nextClientMessage() as ClientSubmitMessage;
      expect(retriedSubmit.requestId, 'req-retry-1');
      expect(retriedSubmit.text, 'Retry me');
      expect(requestCounter, 1);

      // Ack arrives on the reconnected socket.
      channels[1].sendFromServer(
        const DaemonAckMessage(
          threadId: kDefaultMainThreadId,
          requestId: 'req-retry-1',
          submissionId: 'sub-retry-1',
        ),
      );
      await tester.pump();

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'skips retry when pending requestId is already in reconnect snapshot and resyncs on sequence gap',
    (WidgetTester tester) async {
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];

      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          webSocketChannelFactory: (Uri _) {
            final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
            channels.add(channel);
            return channel;
          },
          requestIdGenerator: () => 'req-already-persisted',
          reconnectDelay: (_) => Duration.zero,
          maxReconnectAttempts: 3,
        ),
      );
      await tester.pump();
      await channels.first.nextClientMessage(); // hello

      channels.first.sendFromServer(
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

      await tester.enterText(find.byType(TextField), 'Persisted before ack');
      await tester.pump();
      await tester.tap(find.byTooltip('Send'));
      await tester.pump();
      await channels.first.nextClientMessage(); // submit

      // Drop before ack, reconnect, and snapshot already has req-already-persisted.
      channels.first.closeFromServer(1006, 'drop');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 1));
      expect(channels, hasLength(2));
      await channels[1].nextClientMessage(); // hello

      channels[1].sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 2,
          thread: ThreadSnapshot(
            id: kDefaultMainThreadId,
            agentName: kDefaultMainAgentName,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[
              ThreadMessage(
                id: 'entry-1',
                role: ThreadMessageRole.owner,
                text: 'Persisted before ack',
                status: ThreadMessageStatus.complete,
                requestId: 'req-already-persisted',
                createdAt: '2026-11-27T12:00:00.000Z',
              ),
            ],
          ),
        ),
      );
      await tester.pump();

      // Send a delta with a sequence gap (seq 5 when lastSeq is 2) -> triggers resync reconnect!
      channels[1].sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 5,
          event: DeltaTextDeltaEvent(messageId: 'entry-2', delta: 'gapped'),
        ),
      );
      await tester.pump();
      expect(channels, hasLength(3));

      final ClientMessage hello3 = await channels[2].nextClientMessage();
      expect(hello3, isA<ClientHelloMessage>());
      channels[2].sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 5,
          thread: ThreadSnapshot(
            id: kDefaultMainThreadId,
            agentName: kDefaultMainAgentName,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[
              ThreadMessage(
                id: 'entry-1',
                role: ThreadMessageRole.owner,
                text: 'Persisted before ack',
                status: ThreadMessageStatus.complete,
                requestId: 'req-already-persisted',
                createdAt: '2026-11-27T12:00:00.000Z',
              ),
              ThreadMessage(
                id: 'entry-2',
                role: ThreadMessageRole.agent,
                text: 'Recovered after gap',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-11-27T12:00:01.000Z',
              ),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Recovered after gap'), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('navigates to HealthCheckScreen from ThreadScreen AppBar', (
    WidgetTester tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    late _FakeWebSocketChannel fakeChannel;
    final MockClient httpClient = MockClient((http.Request request) async {
      expect(request.url.path, '/health');
      return http.Response(
        jsonEncode(<String, Object>{
          'ok': true,
          'service': 'alfred-daemon',
          'protocolVersion': 1,
        }),
        200,
      );
    });

    await tester.pumpWidget(
      AlfredApp(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        httpClient: httpClient,
        webSocketChannelFactory: (Uri _) {
          fakeChannel = _FakeWebSocketChannel();
          return fakeChannel;
        },
      ),
    );
    await tester.pump();

    await tester.tap(find.byTooltip('Navigation'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Daemon health'));
    await tester.pumpAndSettle();

    expect(find.text('Daemon connected'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  test('AlfredWsClient completes hello -> snapshot -> submit against real in-process WebSocket server', () async {
    final HttpServer server = await HttpServer.bind(
      InternetAddress.loopbackIPv4,
      0,
    );
    addTearDown(() async {
      await server.close(force: true);
    });

    final List<ClientMessage> received = <ClientMessage>[];
    final StreamSubscription<HttpRequest> serverSub = server.listen((
      HttpRequest request,
    ) async {
      expect(request.uri.path, '/ws');
      final WebSocket socket = await WebSocketTransformer.upgrade(request);
      socket.listen((Object? raw) {
        final ClientMessage msg = ClientMessage.fromJsonObject(
          jsonDecode(raw! as String),
        );
        received.add(msg);
        if (msg is ClientHelloMessage) {
          socket.add(
            jsonEncode(
              const DaemonSnapshotMessage(
                protocolVersion: 1,
                seq: 0,
                thread: ThreadSnapshot(
                  id: kDefaultMainThreadId,
                  agentName: kDefaultMainAgentName,
                  status: ThreadStatus.idle,
                  messages: <ThreadMessage>[],
                ),
              ).toJson(),
            ),
          );
        } else if (msg is ClientSubmitMessage) {
          socket.add(
            jsonEncode(
              DaemonAckMessage(
                threadId: msg.threadId,
                requestId: msg.requestId,
                submissionId: 'sub-real-1',
                deduplicated: false,
              ).toJson(),
            ),
          );
          socket.add(
            jsonEncode(
              DaemonSnapshotMessage(
                protocolVersion: 1,
                seq: 1,
                thread: ThreadSnapshot(
                  id: msg.threadId,
                  agentName: kDefaultMainAgentName,
                  status: ThreadStatus.idle,
                  messages: <ThreadMessage>[
                    ThreadMessage(
                      id: 'm1',
                      role: ThreadMessageRole.owner,
                      text: msg.text,
                      status: ThreadMessageStatus.complete,
                      requestId: msg.requestId,
                      createdAt: '2026-11-27T12:00:00.000Z',
                    ),
                  ],
                ),
              ).toJson(),
            ),
          );
        }
      });
    });
    addTearDown(serverSub.cancel);

    final AlfredWsClient client = AlfredWsClient(
      daemonBaseUri: Uri.parse('http://127.0.0.1:${server.port}'),
      requestIdGenerator: () => 'req-real-1',
    );
    addTearDown(client.dispose);

    final Completer<void> connected = Completer<void>();
    final Completer<void> gotReply = Completer<void>();
    client.addListener(() {
      if (client.status == ThreadConnectionStatus.connected &&
          !connected.isCompleted) {
        connected.complete();
      }
      if ((client.thread?.messages.length ?? 0) == 1 && !gotReply.isCompleted) {
        gotReply.complete();
      }
    });

    client.connect();
    await connected.future;
    client.submitPrompt('Real socket test');
    await gotReply.future;

    expect(received, hasLength(2));
    expect(client.thread!.messages.single.text, 'Real socket test');
  });

  group('Subagents', () {
    /// Pumps Alfred signed in as the Owner, whose daemon lists a Shopping
    /// Subagent. Every connection is a new fake channel, newest last.
    Future<List<_FakeWebSocketChannel>> pumpWithSubagent(
      WidgetTester tester, {
      List<http.Request>? saves,
    }) async {
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
      int requests = 0;
      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('https://alfred.example.invalid'),
          profileStorage: _MemorySessionStorage()..token = 'session-token',
          requestIdGenerator: () => 'req-sub-${++requests}',
          httpClient: MockClient((http.Request request) async {
            return switch (request.url.path) {
              '/auth/session' => http.Response(
                jsonEncode(<String, Object?>{
                  'username': 'owner',
                  'owner': true,
                  'passwordChangeRequired': false,
                }),
                200,
              ),
              '/auth/agents/main/appearance' => http.Response('null', 200),
              // The daemon refuses a name another Agent of the Profile uses.
              '/auth/agents/shopping/appearance'
                  when request.method == 'POST' =>
                () {
                  saves?.add(request);
                  final Object? name = (jsonDecode(
                    request.body,
                  ) as Map<String, Object?>)['name'];
                  return name == 'Alfred'
                      ? http.Response('{"error":"duplicate_agent_name"}', 409)
                      : http.Response(request.body, 200);
                }(),
              '/auth/agents' => http.Response(
                jsonEncode(<String, Object?>{
                  'agents': <Object?>[
                    <String, Object?>{
                      'id': 'main',
                      'kind': 'main',
                      'description': 'The Main Agent.',
                      'threadId': kDefaultMainThreadId,
                      'appearance': <String, Object?>{
                        'name': 'Alfred',
                        'avatarId': 'solo',
                        'ink': 'black',
                      },
                    },
                    <String, Object?>{
                      'id': 'shopping',
                      'kind': 'sub',
                      'description': 'Keeps the Shopping Lists.',
                      'threadId': 'direct:shopping',
                      'delegatedThreadId': 'delegated:shopping:main',
                      'appearance': <String, Object?>{
                        'name': 'Shopping',
                        'avatarId': 'pair-left',
                        'ink': 'blue',
                      },
                    },
                  ],
                }),
                200,
              ),
              '/auth/shopping-list/drafts' => http.Response(
                jsonEncode(<String, Object?>{'surfaces': <Object?>[]}),
                200,
              ),
              _ => http.Response('{}', 200),
            };
          }),
          webSocketChannelFactory: (Uri _) {
            final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
            channels.add(channel);
            return channel;
          },
        ),
      );
      await tester.pump();
      final ClientMessage hello = await channels.last.nextClientMessage();
      expect(hello, isA<ClientHelloMessage>());
      expect((hello as ClientHelloMessage).threadId, isNull);
      channels.last.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 0,
          thread: ThreadSnapshot(
            id: kDefaultMainThreadId,
            agentName: kDefaultMainAgentName,
            agentId: 'main',
            kind: ThreadKind.main,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[],
          ),
        ),
      );
      await tester.pumpAndSettle();
      return channels;
    }

    /// The daemon's answer to opening the Shopping Subagent's direct Thread.
    Future<void> openShoppingThread(
      WidgetTester tester,
      List<_FakeWebSocketChannel> channels,
    ) async {
      await tester.pump();
      final ClientMessage hello = await channels.last.nextClientMessage();
      expect(hello, isA<ClientHelloMessage>());
      expect((hello as ClientHelloMessage).threadId, 'direct:shopping');
      channels.last.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 2,
          thread: ThreadSnapshot(
            id: 'direct:shopping',
            agentName: 'Shopping',
            agentId: 'shopping',
            kind: ThreadKind.direct,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[
              ThreadMessage(
                id: 'entry-1',
                role: ThreadMessageRole.agent,
                text: 'Your lists are ready.',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-12-06T12:00:00.000Z',
              ),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();
    }

    testWidgets(
      'a Subagent in the Agents sidebar has its own look and opens its direct Thread',
      (WidgetTester tester) async {
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
        );

        final Finder shoppingRow = find.widgetWithText(TextButton, 'Shopping');
        expect(shoppingRow, findsOneWidget);
        final AgentAvatarImage avatar = tester.widget<AgentAvatarImage>(
          find.descendant(
            of: shoppingRow,
            matching: find.byType(AgentAvatarImage),
          ),
        );
        expect(avatar.avatar, AgentAvatar.pairLeft);
        expect(avatar.ink, AgentInk.blue);

        await tester.tap(shoppingRow);
        await openShoppingThread(tester, channels);
        expect(find.text('Your lists are ready.'), findsOneWidget);
        expect(
          find.descendant(
            of: find.byType(AppBar),
            matching: find.text('Shopping'),
          ),
          findsOneWidget,
        );

        await tester.enterText(find.byType(TextField), 'Add tea');
        await tester.pump();
        await tester.tap(find.byTooltip('Send'));
        await tester.pump();
        final ClientMessage submit = await channels.last.nextClientMessage();
        expect(submit, isA<ClientSubmitMessage>());
        expect((submit as ClientSubmitMessage).threadId, 'direct:shopping');

        await tester.tap(find.widgetWithText(TextButton, 'Alfred'));
        await tester.pump();
        final ClientMessage back = await channels.last.nextClientMessage();
        expect((back as ClientHelloMessage).threadId, kDefaultMainThreadId);
        await tester.pumpAndSettle();
      },
    );

    testWidgets(
      'a Subagent is edited from its sidebar row and its new look shows in the sidebar and Thread header',
      (WidgetTester tester) async {
        final List<http.Request> saves = <http.Request>[];
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
          saves: saves,
        );
        await tester.tap(find.widgetWithText(TextButton, 'Shopping'));
        await openShoppingThread(tester, channels);

        await tester.tap(
          find.widgetWithText(TextButton, 'Shopping'),
          buttons: kSecondaryMouseButton,
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('Edit Agent'));
        await tester.pumpAndSettle();
        final Finder name = find.widgetWithText(TextField, 'Name');
        expect(tester.widget<TextField>(name).controller!.text, 'Shopping');
        await tester.enterText(name, 'Alfred');
        await tester.tap(find.byTooltip('Pair right'));
        await tester.tap(find.text('Plum'));
        await tester.pumpAndSettle();
        await tester.tap(find.widgetWithText(FilledButton, 'Save'));
        await tester.pumpAndSettle();
        expect(
          find.text('An Agent in this Profile already uses that name.'),
          findsOneWidget,
        );
        expect(find.widgetWithText(TextButton, 'Shopping'), findsOneWidget);

        await tester.enterText(name, 'Groceries');
        await tester.pumpAndSettle();
        await tester.tap(find.widgetWithText(FilledButton, 'Save'));
        await tester.pumpAndSettle();

        expect(find.text('Edit Agent'), findsNothing);
        expect(jsonDecode(saves.last.body), <String, Object?>{
          'name': 'Groceries',
          'avatarId': 'pair-right',
          'ink': 'plum',
        });
        final Finder row = find.widgetWithText(TextButton, 'Groceries');
        expect(row, findsOneWidget);
        final AgentAvatarImage avatar = tester.widget<AgentAvatarImage>(
          find.descendant(of: row, matching: find.byType(AgentAvatarImage)),
        );
        expect(avatar.avatar, AgentAvatar.pairRight);
        expect(avatar.ink, AgentInk.plum);
        expect(
          find.descendant(
            of: find.byType(AppBar),
            matching: find.text('Groceries'),
          ),
          findsOneWidget,
        );
        // The Main Agent keeps its own look.
        expect(find.widgetWithText(TextButton, 'Alfred'), findsOneWidget);
      },
    );

    testWidgets('a Subagent opens from the app bar on a phone', (
      WidgetTester tester,
    ) async {
      _setViewport(tester, const Size(390, 844));
      final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
        tester,
      );

      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Shopping').last);
      await openShoppingThread(tester, channels);
      expect(find.text('Your lists are ready.'), findsOneWidget);
    });

    const String brief = 'Plan the weekly shop: tea, oats and apples.';

    testWidgets(
      'a Handoff card opens the Subagent with its brief as an editable draft',
      (WidgetTester tester) async {
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
        );
        channels.last.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 1,
            event: DeltaHandoffEvent(
              messageId: 'entry-7',
              handoff: HandoffSuggestion(agentId: 'shopping', brief: brief),
              createdAt: '2026-12-06T12:00:00.000Z',
            ),
          ),
        );
        await tester.pumpAndSettle();

        final Finder card = find.byType(HandoffCard);
        expect(card, findsOneWidget);
        expect(
          find.descendant(
            of: card,
            matching: find.text('Continue with Shopping'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(of: card, matching: find.text(brief)),
          findsOneWidget,
        );
        final AgentAvatarImage avatar = tester.widget<AgentAvatarImage>(
          find.descendant(of: card, matching: find.byType(AgentAvatarImage)),
        );
        expect(avatar.avatar, AgentAvatar.pairLeft);
        expect(avatar.ink, AgentInk.blue);

        await tester.tap(card);
        await openShoppingThread(tester, channels);
        final TextField composer = tester.widget<TextField>(
          find.byType(TextField),
        );
        expect(composer.controller!.text, brief);
        // Nothing is sent until the Profile sends it.
        expect(channels.last.submissions, isEmpty);

        await tester.enterText(find.byType(TextField), '$brief Also bread.');
        await tester.pump();
        await tester.tap(find.byTooltip('Send'));
        await tester.pump();
        final ClientMessage submit = await channels.last.nextClientMessage();
        expect(submit, isA<ClientSubmitMessage>());
        expect((submit as ClientSubmitMessage).threadId, 'direct:shopping');
        expect(submit.text, '$brief Also bread.');
      },
    );

    testWidgets('a Handoff card from the snapshot works on a phone', (
      WidgetTester tester,
    ) async {
      _setViewport(tester, const Size(390, 844));
      final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
        tester,
      );
      channels.last.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 3,
          thread: ThreadSnapshot(
            id: kDefaultMainThreadId,
            agentName: kDefaultMainAgentName,
            agentId: 'main',
            kind: ThreadKind.main,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[
              ThreadMessage(
                id: 'entry-7',
                role: ThreadMessageRole.agent,
                text: '',
                status: ThreadMessageStatus.complete,
                handoff: HandoffSuggestion(agentId: 'shopping', brief: brief),
                createdAt: '2026-12-06T12:00:00.000Z',
              ),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.text('Continue with Shopping'));
      await openShoppingThread(tester, channels);
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        brief,
      );
      expect(channels.last.submissions, isEmpty);
    });

    group('Interrupted marker', () {
      const ThreadSnapshot spoken = ThreadSnapshot(
        id: kDefaultMainThreadId,
        agentName: kDefaultMainAgentName,
        agentId: 'main',
        kind: ThreadKind.main,
        status: ThreadStatus.idle,
        messages: <ThreadMessage>[
          ThreadMessage(
            id: 'entry-1',
            role: ThreadMessageRole.owner,
            text: 'What is on the list?',
            status: ThreadMessageStatus.complete,
            requestId: 'req-1',
            createdAt: '2026-12-06T12:00:00.000Z',
          ),
          ThreadMessage(
            id: 'entry-2',
            role: ThreadMessageRole.agent,
            text: 'The bread is on the list. The milk is too.',
            status: ThreadMessageStatus.complete,
            createdAt: '2026-12-06T12:00:01.000Z',
          ),
        ],
      );

      testWidgets('appears after the last heard sentence from a delta', (
        WidgetTester tester,
      ) async {
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
        );
        channels.last.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 3,
            thread: spoken,
          ),
        );
        await tester.pumpAndSettle();
        expect(
          find.byKey(const ValueKey<String>('interrupted-marker')),
          findsNothing,
        );

        channels.last.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 4,
            event: DeltaInterruptedEvent(
              interruption: Interruption(
                requestId: 'req-1',
                afterSentence: 0,
                offset: 25,
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        final Finder marker = find.byKey(
          const ValueKey<String>('interrupted-marker'),
        );
        expect(marker, findsOneWidget);
        expect(find.text('Interrupted'), findsOneWidget);
        // The full reply stays, split around the marker.
        expect(find.text('The bread is on the list.'), findsOneWidget);
        expect(find.text('The milk is too.'), findsOneWidget);
        expect(
          tester.getTopLeft(marker).dy,
          greaterThan(
            tester.getTopLeft(find.text('The bread is on the list.')).dy,
          ),
        );
        expect(
          tester.getTopLeft(marker).dy,
          lessThan(tester.getTopLeft(find.text('The milk is too.')).dy),
        );
      });

      testWidgets('is part of a reloaded snapshot, on a phone', (
        WidgetTester tester,
      ) async {
        _setViewport(tester, const Size(390, 844));
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
        );
        channels.last.sendFromServer(
          DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 5,
            thread: ThreadSnapshot(
              id: spoken.id,
              agentName: spoken.agentName,
              agentId: 'main',
              kind: ThreadKind.main,
              status: ThreadStatus.idle,
              messages: spoken.messages,
              interruptions: const <Interruption>[
                Interruption(requestId: 'req-1', afterSentence: -1, offset: 0),
              ],
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('Interrupted'), findsOneWidget);
        expect(
          find.text('The bread is on the list. The milk is too.'),
          findsOneWidget,
        );
      });
    });

    /// The daemon's answer to opening the Shopping Subagent's delegated Thread.
    Future<void> openDelegatedThread(
      WidgetTester tester,
      List<_FakeWebSocketChannel> channels,
    ) async {
      await tester.pump();
      final ClientMessage hello = await channels.last.nextClientMessage();
      expect(hello, isA<ClientHelloMessage>());
      expect((hello as ClientHelloMessage).threadId, 'delegated:shopping:main');
      channels.last.sendFromServer(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 3,
          thread: ThreadSnapshot(
            id: 'delegated:shopping:main',
            agentName: 'Shopping',
            agentId: 'shopping',
            kind: ThreadKind.delegated,
            delegatedFrom: kDefaultMainThreadId,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[
              ThreadMessage(
                id: 'entry-1',
                role: ThreadMessageRole.owner,
                text: 'Is tea on the list?',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-12-06T12:00:00.000Z',
              ),
              ThreadMessage(
                id: 'entry-2',
                role: ThreadMessageRole.agent,
                text: 'Yes, tea is on the list.',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-12-06T12:00:01.000Z',
              ),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();
    }

    testWidgets(
      'a delegated Thread opens under its Subagent, marked and read-only',
      (WidgetTester tester) async {
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
        );

        await tester.tap(
          find.widgetWithText(TextButton, 'Shopping: Delegated from Alfred'),
        );
        await openDelegatedThread(tester, channels);

        expect(find.text('Delegated from Alfred'), findsOneWidget);
        expect(find.text('Is tea on the list?'), findsOneWidget);
        expect(find.text('Yes, tea is on the list.'), findsOneWidget);
        expect(find.byType(TextField), findsNothing);
        expect(find.byTooltip('Send'), findsNothing);
        expect(
          find.text(
            'Read-only: the questions Alfred delegated to Shopping, and its answers.',
          ),
          findsOneWidget,
        );

        // The Subagent's direct Thread still takes the Profile's messages.
        await tester.tap(find.widgetWithText(TextButton, 'Shopping'));
        await openShoppingThread(tester, channels);
        expect(find.text('Delegated from Alfred'), findsNothing);
        expect(find.byType(TextField), findsOneWidget);
      },
    );

    testWidgets('a delegated Thread opens from the app bar on a phone', (
      WidgetTester tester,
    ) async {
      _setViewport(tester, const Size(390, 844));
      final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
        tester,
      );

      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Shopping: Delegated from Alfred'));
      await openDelegatedThread(tester, channels);
      expect(find.text('Delegated from Alfred'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
    });

    /// Sends the Main Agent Thread's activity, or clears it with null.
    void sendActivity(
      _FakeWebSocketChannel channel,
      int seq,
      AgentActivity? activity,
    ) {
      channel.sendFromServer(
        DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: seq,
          event: DeltaActivityEvent(activity: activity),
        ),
      );
    }

    /// The status line's label text, as drawn.
    Text statusText(WidgetTester tester, String label) => tester.widget<Text>(
      find.descendant(
        of: find.byType(ActivityStatusLine),
        matching: find.text(label),
      ),
    );

    Finder shimmer() => find.descendant(
      of: find.byType(ActivityStatusLine),
      matching: find.byType(ShaderMask),
    );

    testWidgets(
      'a renamed Subagent keeps its delegated Thread, from the sidebar and the status line',
      (WidgetTester tester) async {
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
        );
        await tester.tap(
          find.widgetWithText(TextButton, 'Shopping'),
          buttons: kSecondaryMouseButton,
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('Edit Agent'));
        await tester.pumpAndSettle();
        await tester.enterText(
          find.widgetWithText(TextField, 'Name'),
          'Groceries',
        );
        await tester.pumpAndSettle();
        await tester.tap(find.widgetWithText(FilledButton, 'Save'));
        await tester.pumpAndSettle();

        expect(
          find.widgetWithText(TextButton, 'Groceries: Delegated from Alfred'),
          findsOneWidget,
        );
        sendActivity(
          channels.last,
          1,
          const AgentActivity(
            agentId: 'main',
            label: 'Asking Groceries…',
            delegation: ActivityDelegation(
              agentId: 'shopping',
              threadId: 'delegated:shopping:main',
            ),
          ),
        );
        await tester.pump();
        await tester.tap(find.text('Asking Groceries…'));
        await openDelegatedThread(tester, channels);
        expect(find.text('Delegated from Alfred'), findsOneWidget);
        expect(find.byType(TextField), findsNothing);
      },
    );

    for (final (String layout, Size size) in <(String, Size)>[
      ('desktop', const Size(1280, 800)),
      ('iPhone', const Size(390, 844)),
    ]) {
      testWidgets(
        'on $layout the status line shimmers with what the Main Agent does '
        'and disappears when the turn ends',
        (WidgetTester tester) async {
          _setViewport(tester, size);
          final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
            tester,
          );
          expect(find.byType(ActivityStatusLine), findsNothing);

          sendActivity(
            channels.last,
            1,
            const AgentActivity(agentId: 'main', label: 'Thinking…'),
          );
          await tester.pump();
          expect(find.text('Thinking…'), findsOneWidget);
          expect(shimmer(), findsOneWidget);
          final BuildContext context = tester.element(
            find.byType(ActivityStatusLine),
          );
          expect(
            statusText(tester, 'Thinking…').style?.color,
            Theme.of(context).colorScheme.onSurface,
          );
          // It keeps sweeping while the Agent works.
          await tester.pump(const Duration(seconds: 1));
          expect(tester.hasRunningAnimations, isTrue);

          sendActivity(
            channels.last,
            2,
            const AgentActivity(agentId: 'main', label: 'Searching the web…'),
          );
          await tester.pump(const Duration(milliseconds: 100));
          expect(find.text('Thinking…'), findsNothing);
          expect(find.text('Searching the web…'), findsOneWidget);

          sendActivity(channels.last, 3, null);
          await tester.pump();
          expect(find.byType(ActivityStatusLine), findsNothing);
          await tester.pumpAndSettle();
        },
      );

      testWidgets(
        'on $layout a Delegation shows the Subagent in its ink and icon, '
        'tapping through to its delegated Thread',
        (WidgetTester tester) async {
          _setViewport(tester, size);
          final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
            tester,
          );

          sendActivity(
            channels.last,
            1,
            const AgentActivity(
              agentId: 'main',
              label: 'Asking Shopping…',
              delegation: ActivityDelegation(
                agentId: 'shopping',
                threadId: 'delegated:shopping:main',
              ),
            ),
          );
          await tester.pump();
          expect(shimmer(), findsOneWidget);
          expect(
            statusText(tester, 'Asking Shopping…').style?.color,
            AgentInk.blue.color,
          );
          final AgentAvatarImage icon = tester.widget<AgentAvatarImage>(
            find.descendant(
              of: find.byType(ActivityStatusLine),
              matching: find.byType(AgentAvatarImage),
            ),
          );
          expect(icon.avatar, AgentAvatar.pairLeft);
          expect(icon.ink, AgentInk.blue);

          await tester.tap(find.text('Asking Shopping…'));
          await openDelegatedThread(tester, channels);
          expect(find.text('Delegated from Alfred'), findsOneWidget);
          expect(find.byType(ActivityStatusLine), findsNothing);
        },
      );
    }

    testWidgets('under reduced motion the status line is still, plain text', (
      WidgetTester tester,
    ) async {
      tester.platformDispatcher.accessibilityFeaturesTestValue =
          const FakeAccessibilityFeatures(disableAnimations: true);
      addTearDown(
        tester.platformDispatcher.clearAccessibilityFeaturesTestValue,
      );
      final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
        tester,
      );

      sendActivity(
        channels.last,
        1,
        const AgentActivity(agentId: 'main', label: 'Thinking…'),
      );
      // Nothing animates, so the screen settles with the line showing.
      await tester.pumpAndSettle();
      expect(find.text('Thinking…'), findsOneWidget);
      expect(shimmer(), findsNothing);
    });

    /// A write call the Shopping Subagent made while answering Alfred.
    const Approval delegatedNote = Approval(
      id: 'apv-021',
      agentName: 'Shopping',
      agentId: 'shopping',
      threadId: 'delegated:shopping:main',
      delegatedFrom: kDefaultMainThreadId,
      tool: 'alfred_save_note',
      toolLabel: 'Save a note',
      risk: ApprovalRisk.write,
      arguments: <String, Object?>{'text': 'Buy tea'},
      digest: _digest,
      status: ApprovalStatus.pending,
      createdAt: '2026-12-06T12:00:00.000Z',
      expiresAt: '2026-12-13T12:00:00.000Z',
    );

    /// A call the Profile asked Shopping for directly, in its own Thread.
    const Approval directNote = Approval(
      id: 'apv-022',
      agentName: 'Shopping',
      agentId: 'shopping',
      threadId: 'direct:shopping',
      tool: 'alfred_save_note',
      toolLabel: 'Save a note',
      risk: ApprovalRisk.write,
      arguments: <String, Object?>{'text': 'Buy milk'},
      digest: _digest,
      status: ApprovalStatus.pending,
      createdAt: '2026-12-06T12:00:00.000Z',
      expiresAt: '2026-12-13T12:00:00.000Z',
    );

    Finder approvalCard(Approval approval) =>
        find.byKey(ValueKey<String>('approval-${approval.id}'));

    /// The Subagent's avatar in its ink, on [approval]'s card.
    Finder shoppingAvatarOn(Approval approval) => find.descendant(
      of: approvalCard(approval),
      matching: find.byWidgetPredicate(
        (Widget widget) =>
            widget is AgentAvatarImage &&
            widget.avatar == AgentAvatar.pairLeft &&
            widget.ink == AgentInk.blue,
      ),
    );

    testWidgets(
      'a delegated Approval waits in the Main Agent Thread and its delegated Thread only, labelled with the Subagent',
      (WidgetTester tester) async {
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
        );
        channels.last.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 3,
            thread: ThreadSnapshot(
              id: kDefaultMainThreadId,
              agentName: kDefaultMainAgentName,
              agentId: 'main',
              kind: ThreadKind.main,
              status: ThreadStatus.streaming,
              messages: <ThreadMessage>[],
              approvals: <Approval>[delegatedNote, directNote],
            ),
          ),
        );
        await tester.pump();

        expect(approvalCard(delegatedNote), findsOneWidget);
        expect(approvalCard(directNote), findsNothing);
        expect(shoppingAvatarOn(delegatedNote), findsOneWidget);
        expect(
          find.descendant(
            of: approvalCard(delegatedNote),
            matching: find.text('Shopping wants to: Save a note'),
          ),
          findsOneWidget,
        );

        await tester.tap(
          find.widgetWithText(TextButton, 'Shopping: Delegated from Alfred'),
        );
        await openDelegatedThread(tester, channels);
        channels.last.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: 'delegated:shopping:main',
            seq: 4,
            event: DeltaApprovalEvent(approval: delegatedNote),
          ),
        );
        await tester.pump();
        expect(approvalCard(delegatedNote), findsOneWidget);
        expect(shoppingAvatarOn(delegatedNote), findsOneWidget);

        // Answering here settles it: the daemon confirms on every Thread.
        await tester.tap(
          find.descendant(
            of: approvalCard(delegatedNote),
            matching: find.widgetWithText(FilledButton, 'Approve'),
          ),
        );
        await tester.pump();
        final ClientMessage decision = await channels.last.nextClientMessage();
        expect(decision, isA<ClientApprovalDecisionMessage>());
        expect(
          (decision as ClientApprovalDecisionMessage).approvalId,
          delegatedNote.id,
        );
        channels.last.sendFromServer(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: 'delegated:shopping:main',
            seq: 5,
            event: DeltaApprovalEvent(
              approval: Approval(
                id: delegatedNote.id,
                agentName: delegatedNote.agentName,
                agentId: delegatedNote.agentId,
                threadId: delegatedNote.threadId,
                delegatedFrom: delegatedNote.delegatedFrom,
                tool: delegatedNote.tool,
                toolLabel: delegatedNote.toolLabel,
                risk: delegatedNote.risk,
                arguments: delegatedNote.arguments,
                digest: delegatedNote.digest,
                status: ApprovalStatus.approved,
                createdAt: delegatedNote.createdAt,
                expiresAt: delegatedNote.expiresAt,
              ),
            ),
          ),
        );
        await tester.pump();
        expect(approvalCard(delegatedNote), findsNothing);
      },
    );

    testWidgets(
      "a delegated Approval does not wait inline in the Subagent's direct Thread",
      (WidgetTester tester) async {
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
        );
        await tester.tap(find.widgetWithText(TextButton, 'Shopping'));
        await openShoppingThread(tester, channels);
        channels.last.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: 'direct:shopping',
            seq: 3,
            event: DeltaApprovalEvent(approval: delegatedNote),
          ),
        );
        channels.last.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: 'direct:shopping',
            seq: 4,
            event: DeltaApprovalEvent(approval: directNote),
          ),
        );
        await tester.pump();

        expect(approvalCard(delegatedNote), findsNothing);
        expect(approvalCard(directNote), findsOneWidget);
      },
    );

    testWidgets('the inbox labels a delegated Approval with its Subagent', (
      WidgetTester tester,
    ) async {
      final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
        tester,
      );
      channels.last.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: kDefaultMainThreadId,
          seq: 1,
          event: DeltaApprovalEvent(approval: delegatedNote),
        ),
      );
      await tester.pump();
      await _openInbox(tester, 1);
      expect(shoppingAvatarOn(delegatedNote), findsOneWidget);
      expect(
        find.descendant(
          of: approvalCard(delegatedNote),
          matching: find.text('Shopping wants to: Save a note'),
        ),
        findsOneWidget,
      );
    });

    Approval stoppableApproval(ApprovalStatus status) => Approval(
      id: 'apv-delegated',
      agentName: 'Shopping',
      agentId: 'shopping',
      threadId: 'delegated:shopping:main',
      delegatedFrom: kDefaultMainThreadId,
      tool: 'alfred_save_note',
      toolLabel: 'Save a note',
      risk: ApprovalRisk.write,
      arguments: const <String, Object?>{'text': 'Buy stamps'},
      digest: _digest,
      status: status,
      createdAt: '2026-12-06T12:00:00.000Z',
      expiresAt: '2026-12-13T12:00:00.000Z',
    );

    const AgentActivity askingShopping = AgentActivity(
      agentId: 'main',
      label: 'Asking Shopping…',
      delegation: ActivityDelegation(
        agentId: 'shopping',
        threadId: 'delegated:shopping:main',
      ),
    );

    testWidgets(
      'Stop ends the Main Agent turn, and its cancelled Approval leaves the Thread',
      (WidgetTester tester) async {
        final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
          tester,
        );
        expect(find.byTooltip('Stop'), findsNothing);
        expect(find.widgetWithText(OutlinedButton, 'Stop'), findsNothing);

        sendActivity(channels.last, 1, askingShopping);
        channels.last.sendFromServer(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 2,
            event: DeltaApprovalEvent(
              approval: stoppableApproval(ApprovalStatus.pending),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 100));
        expect(find.byType(ApprovalCard), findsOneWidget);

        await tester.tap(find.byTooltip('Stop'));
        await tester.pump(const Duration(milliseconds: 100));
        final ClientMessage stop = await channels.last.nextClientMessage();
        expect(stop, isA<ClientStopMessage>());
        expect((stop as ClientStopMessage).threadId, kDefaultMainThreadId);

        channels.last.sendFromServer(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 3,
            event: DeltaApprovalEvent(
              approval: stoppableApproval(ApprovalStatus.cancelled),
            ),
          ),
        );
        sendActivity(channels.last, 4, null);
        await tester.pumpAndSettle();
        expect(find.byType(ApprovalCard), findsNothing);
        expect(find.byType(ActivityStatusLine), findsNothing);
        expect(find.byTooltip('Stop'), findsNothing);
        expect(find.widgetWithText(OutlinedButton, 'Stop'), findsNothing);
      },
    );

    testWidgets('a read-only delegated Thread offers no Stop', (
      WidgetTester tester,
    ) async {
      final List<_FakeWebSocketChannel> channels = await pumpWithSubagent(
        tester,
      );
      sendActivity(channels.last, 1, askingShopping);
      await tester.pump(const Duration(milliseconds: 100));
      await tester.tap(find.text('Asking Shopping…'));
      await openDelegatedThread(tester, channels);
      channels.last.sendFromServer(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: 'delegated:shopping:main',
          seq: 4,
          event: DeltaActivityEvent(
            activity: AgentActivity(agentId: 'shopping', label: 'Thinking…'),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text('Thinking…'), findsOneWidget);
      expect(find.byTooltip('Stop'), findsNothing);
      expect(find.widgetWithText(OutlinedButton, 'Stop'), findsNothing);
    });
  });

  group('iPhone header and Navigation drawer', () {
    testWidgets(
      'displays 3-zone header at 390x844 with contextual right slot and no overflow',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        const String token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        final _MemorySessionStorage storage = _MemorySessionStorage()
          ..token = token;
        final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
        await tester.pumpWidget(
          AlfredApp(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            profileStorage: storage,
            maxReconnectAttempts: 0,
            httpClient: MockClient((http.Request request) async {
              return switch (request.url.path) {
                '/auth/session' => http.Response(
                  '{"username":"test-owner","owner":true,"passwordChangeRequired":false}',
                  200,
                ),
                '/auth/agents/main/appearance' => http.Response('{}', 404),
                '/auth/agents' => http.Response('{"agents":[]}', 200),
                '/auth/shopping-list/drafts' => http.Response(
                  '{"surfaces":[]}',
                  200,
                ),
                _ => http.Response('{}', 200),
              };
            }),
            webSocketChannelFactory: (Uri _) {
              final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
              channels.add(channel);
              return channel;
            },
          ),
        );
        await tester.pump();
        channels.last.sendFromServer(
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
        expect(tester.takeException(), isNull);

        // Left: Navigation trigger; Center: Agent pill; no Shopping List in header.
        final Finder navButton = find.byTooltip('Navigation');
        expect(navButton, findsOneWidget);
        expect(find.byTooltip('Shopping List'), findsNothing);
        expect(find.byTooltip('Profile'), findsNothing);
        expect(find.byTooltip('Daemon health'), findsNothing);

        final Finder appBar = find.byType(AppBar);
        final Finder avatar = find.descendant(
          of: appBar,
          matching: find.byType(AgentAvatarImage),
        );
        expect(avatar, findsOneWidget);
        expect(tester.widget<AgentAvatarImage>(avatar).size, 20);
        expect(
          find.descendant(of: appBar, matching: find.text('Alfred')),
          findsOneWidget,
        );
        expect(
          find.descendant(of: appBar, matching: find.text('Connected')),
          findsOneWidget,
        );
        expect(
          find.bySemanticsLabel('Connection status: Connected'),
          findsOneWidget,
        );

        // Agent pill uses capsule geometry and sits centered between Left & Right.
        final Material pillMaterial = tester.widget<Material>(
          find
              .ancestor(
                of: find.descendant(of: appBar, matching: find.text('Alfred')),
                matching: find.byType(Material),
              )
              .first,
        );
        expect(pillMaterial.shape, isA<StadiumBorder>());
        final Rect navRect = tester.getRect(navButton);
        final Rect pillRect = tester.getRect(
          find
              .ancestor(
                of: find.descendant(of: appBar, matching: find.text('Alfred')),
                matching: find.byType(Material),
              )
              .first,
        );
        expect(navRect.right, lessThanOrEqualTo(pillRect.left));
        expect((pillRect.center.dx - 195).abs(), lessThan(8));

        // Waiting Approval replaces Shopping List in the Right slot.
        channels.last.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 1,
            event: DeltaApprovalEvent(approval: _pendingNote),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.byTooltip('Approvals: 1 waiting'), findsOneWidget);
        expect(find.byTooltip('Shopping List'), findsNothing);

        // Clearing the Approval and disconnecting shows Reconnect in the Right slot.
        channels.last.sendFromServer(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 2,
            event: DeltaApprovalEvent(
              approval: Approval(
                id: _pendingNote.id,
                agentName: _pendingNote.agentName,
                threadId: _pendingNote.threadId,
                tool: _pendingNote.tool,
                toolLabel: _pendingNote.toolLabel,
                risk: _pendingNote.risk,
                arguments: _pendingNote.arguments,
                digest: _pendingNote.digest,
                status: ApprovalStatus.approved,
                createdAt: _pendingNote.createdAt,
                expiresAt: _pendingNote.expiresAt,
              ),
            ),
          ),
        );
        channels.last.closeFromServer(1006, 'connection_lost');
        await tester.pumpAndSettle();
        expect(find.byTooltip('Approvals: 1 waiting'), findsNothing);
        expect(find.byTooltip('Reconnect'), findsOneWidget);
        expect(find.byTooltip('Shopping List'), findsNothing);

        // When signed out and disconnected, Right slot falls back to Reconnect.
        await tester.pumpWidget(const SizedBox.shrink());
        await tester.pumpWidget(
          AlfredApp(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            maxReconnectAttempts: 0,
            webSocketChannelFactory: (Uri _) {
              final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
              channels.add(channel);
              return channel;
            },
          ),
        );
        await tester.pump();
        channels.last.closeFromServer(1006, 'connection_lost');
        await tester.pumpAndSettle();
        expect(find.byTooltip('Reconnect'), findsOneWidget);
      },
    );

    testWidgets(
      'tapping the centered Agent pill at 390x844 edits the active Agent and long names truncate cleanly',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        const String token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        final _MemorySessionStorage storage = _MemorySessionStorage()
          ..token = token;
        Map<String, Object?>? savedAppearance;
        final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
        await tester.pumpWidget(
          AlfredApp(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            profileStorage: storage,
            httpClient: MockClient((http.Request request) async {
              if (request.url.path == '/auth/session') {
                return http.Response(
                  '{"username":"test-owner","owner":true,"passwordChangeRequired":false}',
                  200,
                );
              }
              if (request.url.path == '/auth/agents/main/appearance') {
                if (request.method == 'POST') {
                  savedAppearance =
                      jsonDecode(request.body) as Map<String, Object?>;
                  return http.Response(request.body, 200);
                }
                return http.Response(jsonEncode(savedAppearance), 200);
              }
              if (request.url.path == '/auth/agents') {
                return http.Response('{"agents":[]}', 200);
              }
              if (request.url.path == '/auth/shopping-list/drafts') {
                return http.Response('{"surfaces":[]}', 200);
              }
              return http.Response('{}', 200);
            }),
            webSocketChannelFactory: (Uri _) {
              final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
              channels.add(channel);
              return channel;
            },
          ),
        );
        await tester.pump();
        channels.last.sendFromServer(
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

        await tester.tap(find.byTooltip('Edit Alfred'));
        await tester.pumpAndSettle();
        expect(find.text('Edit Agent'), findsOneWidget);

        await tester.enterText(
          find.widgetWithText(TextField, 'Name'),
          'A Very Long Main Agent Name For iPhone Header',
        );
        await tester.tap(find.byTooltip('Pair left'));
        await tester.tap(find.text('Green'));
        await tester.pumpAndSettle();
        await tester.tap(find.widgetWithText(FilledButton, 'Save'));
        await tester.pumpAndSettle();

        expect(tester.takeException(), isNull);
        expect(
          find.descendant(
            of: find.byType(AppBar),
            matching: find.text(
              'A Very Long Main Agent Name For iPhone Header',
            ),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: find.byType(AppBar),
            matching: find.text('Connected'),
          ),
          findsOneWidget,
        );
      },
    );

    testWidgets(
      'Navigation opens a left drawer with Agents, Edit Agent, and delegated Threads at 390x844',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        const String token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        final _MemorySessionStorage storage = _MemorySessionStorage()
          ..token = token;
        Map<String, Object?> shoppingAppearance = <String, Object?>{
          'name': 'Shopping',
          'avatarId': 'pair-left',
          'ink': 'blue',
        };
        final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
        await tester.pumpWidget(
          AlfredApp(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            profileStorage: storage,
            httpClient: MockClient((http.Request request) async {
              return switch (request.url.path) {
                '/auth/session' => http.Response(
                  '{"username":"test-owner","owner":true,"passwordChangeRequired":false}',
                  200,
                ),
                '/auth/agents/main/appearance' => http.Response('null', 200),
                '/auth/agents/shopping/appearance' => () {
                  if (request.method == 'POST') {
                    shoppingAppearance =
                        jsonDecode(request.body) as Map<String, Object?>;
                  }
                  return http.Response(jsonEncode(shoppingAppearance), 200);
                }(),
                '/auth/agents' => http.Response(
                  jsonEncode(<String, Object?>{
                    'agents': <Object?>[
                      <String, Object?>{
                        'id': 'main',
                        'kind': 'main',
                        'description': 'The Main Agent.',
                        'threadId': kDefaultMainThreadId,
                        'appearance': <String, Object?>{
                          'name': 'Alfred',
                          'avatarId': 'solo',
                          'ink': 'black',
                        },
                      },
                      <String, Object?>{
                        'id': 'shopping',
                        'kind': 'sub',
                        'description': 'Keeps the Shopping Lists.',
                        'threadId': 'direct:shopping',
                        'delegatedThreadId': 'delegated:shopping:main',
                        'appearance': shoppingAppearance,
                      },
                    ],
                  }),
                  200,
                ),
                '/auth/shopping-list/drafts' => http.Response(
                  '{"surfaces":[]}',
                  200,
                ),
                _ => http.Response('{}', 200),
              };
            }),
            webSocketChannelFactory: (Uri _) {
              final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
              channels.add(channel);
              return channel;
            },
          ),
        );
        await tester.pump();
        await channels.last.nextClientMessage();
        channels.last.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 0,
            thread: ThreadSnapshot(
              id: kDefaultMainThreadId,
              agentName: kDefaultMainAgentName,
              agentId: 'main',
              kind: ThreadKind.main,
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[],
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(find.byTooltip('Navigation'));
        await tester.pumpAndSettle();

        // A left drawer: a FloatingSurface rounded on its right edge.
        final Finder sheetSurfaceFinder = find
            .ancestor(
              of: find.text('Agents'),
              matching: find.byType(FloatingSurface),
            )
            .first;
        final FloatingSurface sheetSurface = tester.widget<FloatingSurface>(
          sheetSurfaceFinder,
        );
        expect(
          sheetSurface.borderRadius,
          const BorderRadius.only(
            bottomRight: Radius.circular(AlfredRadii.sheet),
          ),
        );
        expect(tester.getTopLeft(sheetSurfaceFinder).dx, 0);

        // Main Agent, Subagent with Edit action, and delegated Thread listed.
        expect(
          find.descendant(
            of: sheetSurfaceFinder,
            matching: find.text('Alfred'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: sheetSurfaceFinder,
            matching: find.text('Shopping'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: sheetSurfaceFinder,
            matching: find.text('Shopping: Delegated from Alfred'),
          ),
          findsOneWidget,
        );
        expect(find.byTooltip('Edit Alfred'), findsWidgets);
        expect(find.byTooltip('Edit Shopping'), findsOneWidget);

        // Edit Subagent from the sheet.
        await tester.tap(find.byTooltip('Edit Shopping'));
        await tester.pumpAndSettle();
        expect(find.text('Edit Agent'), findsOneWidget);
        await tester.enterText(
          find.widgetWithText(TextField, 'Name'),
          'Groceries',
        );
        await tester.pumpAndSettle();
        await tester.tap(find.widgetWithText(FilledButton, 'Save'));
        await tester.pumpAndSettle();

        // Reopen sheet, switch to Groceries direct Thread.
        await tester.tap(find.byTooltip('Navigation'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Groceries').last);
        await tester.pump();
        final ClientMessage directHello = await channels.last
            .nextClientMessage();
        expect((directHello as ClientHelloMessage).threadId, 'direct:shopping');
        channels.last.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 1,
            thread: ThreadSnapshot(
              id: 'direct:shopping',
              agentName: 'Groceries',
              agentId: 'shopping',
              kind: ThreadKind.direct,
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[],
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: find.byType(AppBar),
            matching: find.text('Groceries'),
          ),
          findsOneWidget,
        );

        // Open delegated Thread from the sheet.
        await tester.tap(find.byTooltip('Navigation'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Groceries: Delegated from Alfred'));
        await tester.pump();
        final ClientMessage delegatedHello = await channels.last
            .nextClientMessage();
        expect(
          (delegatedHello as ClientHelloMessage).threadId,
          'delegated:shopping:main',
        );
        channels.last.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 2,
            thread: ThreadSnapshot(
              id: 'delegated:shopping:main',
              agentName: 'Groceries',
              agentId: 'shopping',
              kind: ThreadKind.delegated,
              delegatedFrom: kDefaultMainThreadId,
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[],
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('Delegated from Alfred'), findsOneWidget);

        // Return to Main Agent from the sheet.
        await tester.tap(find.byTooltip('Navigation'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Alfred').last);
        await tester.pump();
        final ClientMessage mainHello = await channels.last.nextClientMessage();
        expect(
          (mainHello as ClientHelloMessage).threadId,
          kDefaultMainThreadId,
        );
      },
    );

    Future<void> pumpPhoneThread(WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      final _MemorySessionStorage storage = _MemorySessionStorage()
        ..token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
      await tester.pumpWidget(
        AlfredApp(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          profileStorage: storage,
          maxReconnectAttempts: 0,
          httpClient: MockClient((http.Request request) async {
            return switch (request.url.path) {
              '/auth/session' => http.Response(
                '{"username":"test-owner","owner":true,"passwordChangeRequired":false}',
                200,
              ),
              '/auth/agents/main/appearance' => http.Response('{}', 404),
              '/auth/agents' => http.Response('{"agents":[]}', 200),
              _ => http.Response('{}', 200),
            };
          }),
          webSocketChannelFactory: (Uri _) {
            final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
            channels.add(channel);
            return channel;
          },
        ),
      );
      await tester.pump();
      channels.last.sendFromServer(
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
    }

    testWidgets('a left-edge drag pulls the drawer out with the finger, and a '
        'short drag snaps back', (WidgetTester tester) async {
      await pumpPhoneThread(tester);
      expect(find.text('Agents'), findsNothing);

      final TestGesture drag = await tester.startGesture(const Offset(5, 400));
      await drag.moveBy(const Offset(60, 0));
      await tester.pump();
      final double partial = tester.getTopRight(find.byType(Drawer)).dx;
      await drag.moveBy(const Offset(60, 0));
      await tester.pump();
      final double further = tester.getTopRight(find.byType(Drawer)).dx;
      // Progressive: the drawer is part-way out and keeps following.
      expect(partial, greaterThan(0));
      expect(further, greaterThan(partial));
      expect(find.text('Agents'), findsOneWidget);

      // Letting go well short of halfway snaps it back shut.
      await drag.moveBy(const Offset(-110, 0));
      await tester.pump();
      await drag.up();
      await tester.pumpAndSettle();
      expect(find.text('Agents'), findsNothing);

      // A long drag opens it for good.
      final TestGesture open = await tester.startGesture(const Offset(5, 400));
      await open.moveBy(const Offset(250, 0));
      await open.up();
      await tester.pumpAndSettle();
      expect(find.text('Agents'), findsOneWidget);
    });

    testWidgets('a drag that starts outside the edge strip does not open it', (
      WidgetTester tester,
    ) async {
      await pumpPhoneThread(tester);
      final TestGesture drag = await tester.startGesture(const Offset(80, 400));
      await drag.moveBy(const Offset(250, 0));
      await drag.up();
      await tester.pumpAndSettle();
      expect(find.text('Agents'), findsNothing);
    });

    testWidgets('the drawer closes on a leftward drag, a scrim tap, the back '
        'gesture and an item tap', (WidgetTester tester) async {
      await pumpPhoneThread(tester);

      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      expect(find.text('Agents'), findsOneWidget);
      await tester.dragFrom(const Offset(250, 400), const Offset(-200, 0));
      await tester.pumpAndSettle();
      expect(find.text('Agents'), findsNothing);

      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      await tester.tapAt(const Offset(380, 400));
      await tester.pumpAndSettle();
      expect(find.text('Agents'), findsNothing);

      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('Agents'), findsNothing);

      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Settings'));
      await tester.pumpAndSettle();
      expect(find.text('Agents'), findsNothing);
      expect(find.text('Permissions'), findsOneWidget);
    });

    testWidgets('with reduced motion the drawer is out within a short beat', (
      WidgetTester tester,
    ) async {
      tester.platformDispatcher.accessibilityFeaturesTestValue =
          const FakeAccessibilityFeatures(disableAnimations: true);
      addTearDown(
        tester.platformDispatcher.clearAccessibilityFeaturesTestValue,
      );
      await pumpPhoneThread(tester);
      await tester.tap(find.byTooltip('Navigation'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(tester.getTopLeft(find.byType(Drawer)).dx, 0);
    });

    testWidgets(
      'Navigation drawer lists the Shopping List once pinned, Profile and Settings, and Reconnect stays in the header at 390x844',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        const String token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        final _MemorySessionStorage storage = _MemorySessionStorage()
          ..token = token;
        bool pinned = false;
        final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
        await tester.pumpWidget(
          MediaQuery(
            data: const MediaQueryData(
              size: Size(390, 844),
              highContrast: true,
            ),
            child: AlfredApp(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              profileStorage: storage,
              maxReconnectAttempts: 0,
              httpClient: MockClient((http.Request request) async {
                if (request.url.path == '/auth/session') {
                  return http.Response(
                    '{"username":"test-owner","owner":true,"passwordChangeRequired":false}',
                    200,
                  );
                }
                if (request.url.path == '/health') {
                  return http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  );
                }
                if (request.url.path == '/auth/shopping-list') {
                  if (request.method == 'POST') {
                    pinned =
                        (jsonDecode(request.body)
                                as Map<String, Object?>)['pinned']!
                            as bool;
                    return http.Response('{}', 200);
                  }
                  return http.Response(
                    jsonEncode(<String, Object?>{
                      'enabled': true,
                      'access': 'edit',
                      'pinned': pinned,
                      'items': <Object?>[],
                    }),
                    200,
                  );
                }
                if (request.url.path == '/auth/agents/main/appearance') {
                  return http.Response('null', 200);
                }
                if (request.url.path == '/auth/agents') {
                  return http.Response('{"agents":[]}', 200);
                }
                if (request.url.path == '/auth/shopping-list/drafts') {
                  return http.Response('{"surfaces":[]}', 200);
                }
                return http.Response('{}', 200);
              }),
              webSocketChannelFactory: (Uri _) {
                final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
                channels.add(channel);
                return channel;
              },
            ),
          ),
        );
        await tester.pump();
        channels.last.sendFromServer(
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

        // Unpinned, the Navigation drawer lists no Pages.
        await tester.tap(find.byTooltip('Navigation'));
        await tester.pumpAndSettle();
        expect(find.text('Profile'), findsOneWidget);
        expect(find.text('Settings'), findsOneWidget);
        expect(find.text('Daemon health'), findsOneWidget);
        expect(find.text('Shopping List'), findsNothing);
        expect(find.text('Reconnect'), findsNothing);
        await tester.tapAt(const Offset(195, 40));
        await tester.pumpAndSettle();

        // Open the Shopping List from the Modules panel and pin it.
        await tester.dragFrom(const Offset(389, 400), const Offset(-250, 0));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Shopping List').last);
        await tester.pumpAndSettle();
        await tester.tap(find.byTooltip('Pin Shopping List Page'));
        await tester.pumpAndSettle();
        expect(pinned, isTrue);
        await tester.tap(find.byTooltip('Back to Thread'));
        await tester.pumpAndSettle();

        // Pinned, it appears in the Navigation drawer, with no extra badge.
        await tester.tap(find.byTooltip('Navigation'));
        await tester.pumpAndSettle();
        expect(find.text('Shopping List'), findsOneWidget);
        expect(find.text('Pinned'), findsNothing);

        // Open Settings / Daemon health from the sheet.
        await tester.tap(find.text('Settings'));
        await tester.pumpAndSettle();
        expect(find.text('Daemon connected'), findsOneWidget);
        await tester.tap(find.byTooltip('Back'));
        await tester.pumpAndSettle();

        // Disconnected: Reconnect is in the header, not the sheet.
        channels.last.closeFromServer(1006, 'connection_lost');
        await tester.pumpAndSettle();
        await tester.tap(find.byTooltip('Navigation'));
        await tester.pumpAndSettle();
        expect(find.text('Reconnect'), findsNothing);
        await tester.tapAt(const Offset(195, 40));
        await tester.pumpAndSettle();
        await tester.tap(find.byTooltip('Reconnect'));
        await tester.pump();
        expect(channels, hasLength(2));
      },
    );
  });

  group('Floating composer island', () {
    testWidgets(
      'renders inside a 24px-radius FloatingSurface with 1px outlineVariant border, multi-line auto-grow, and safe-area bottom margin',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
        await tester.pumpWidget(
          MediaQuery(
            data: const MediaQueryData(
              size: Size(390, 844),
              padding: EdgeInsets.only(bottom: 34),
            ),
            child: AlfredApp(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              webSocketChannelFactory: (Uri _) => channel,
            ),
          ),
        );
        await tester.pump();
        expect(await channel.nextClientMessage(), isA<ClientHelloMessage>());
        channel.sendFromServer(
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
        final Finder composerField = find.byType(TextField);
        expect(composerField, findsOneWidget);
        final TextField textField = tester.widget<TextField>(composerField);
        expect(textField.minLines, 1);
        expect(textField.maxLines, 6);
        expect(textField.decoration?.hintText, 'Message Alfred...');
        expect(textField.decoration?.border, InputBorder.none);
        expect(textField.decoration?.filled, isFalse);

        final Finder islandFinder = find.ancestor(
          of: composerField,
          matching: find.byType(FloatingSurface),
        );
        expect(islandFinder, findsOneWidget);

        final FloatingSurface island = tester.widget<FloatingSurface>(
          islandFinder,
        );
        expect(island.borderRadius, BorderRadius.circular(26));

        final ThemeData theme = Theme.of(tester.element(islandFinder));
        expect(island.color, theme.colorScheme.surfaceContainerHighest);

        final DecoratedBox decorated = tester.widget<DecoratedBox>(
          find
              .descendant(of: islandFinder, matching: find.byType(DecoratedBox))
              .first,
        );
        final BoxDecoration decoration = decorated.decoration as BoxDecoration;
        expect(
          decoration.border,
          Border.all(color: theme.colorScheme.outlineVariant),
        );

        final SafeArea safeArea = tester.widget<SafeArea>(
          find
              .ancestor(of: islandFinder, matching: find.byType(SafeArea))
              .first,
        );
        expect(safeArea.top, isFalse);
        expect(safeArea.bottom, isTrue);

        final Rect islandRect = tester.getRect(islandFinder);
        expect(844 - islandRect.bottom, greaterThanOrEqualTo(34 + 16));
      },
    );
    for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
      testWidgets(
        'Start voice mode opens the Voice mode screen at ${size.width.toInt()}x${size.height.toInt()} and End returns to the Thread',
        (WidgetTester tester) async {
          _setViewport(tester, size);
          final _FakeWebSocketChannel thread = _FakeWebSocketChannel();
          await tester.pumpWidget(
            MaterialApp(
              home: ThreadScreen(
                daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
                sessionToken: 'test-token',
                voiceAudio: _FakeVoiceAudio(),
                httpClient: MockClient(
                  (http.Request request) async => switch (request.url.path) {
                    '/voice/status' => http.Response(
                      '{"dictation":true,"conversation":true}',
                      200,
                    ),
                    '/health' => http.Response(
                      '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                      200,
                    ),
                    _ => http.Response('{}', 404),
                  },
                ),
                webSocketChannelFactory: (Uri uri) => uri.path == '/voice'
                    ? _FakeWebSocketChannel(receiveRaw: (Object? _) {})
                    : thread,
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
          expect(find.byType(VoiceModeScreen), findsNothing);

          await tester.tap(find.byTooltip('Start voice mode'));
          await tester.pump();
          expect(find.byType(VoiceModeScreen), findsOneWidget);
          final Rect screen = tester.getRect(find.byType(VoiceModeScreen));
          if (size.width < 720) {
            expect(screen, Offset.zero & size);
          } else {
            expect(screen.width, lessThan(size.width));
            expect(screen.width, greaterThan(size.width / 2));
          }

          await tester.tap(find.byTooltip('End voice mode'));
          await tester.pumpAndSettle();
          expect(find.byType(VoiceModeScreen), findsNothing);
          expect(find.byType(TextField), findsOneWidget);
        },
      );
    }

    for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
      testWidgets(
        'an Approval during Voice mode pauses the microphone, shows its card in the screen, answers by tap and resumes at ${size.width.toInt()}x${size.height.toInt()}',
        (WidgetTester tester) async {
          _setViewport(tester, size);
          final _FakeWebSocketChannel thread = _FakeWebSocketChannel();
          final List<_FakeWebSocketChannel> voices = <_FakeWebSocketChannel>[];
          await tester.pumpWidget(
            MaterialApp(
              home: ThreadScreen(
                daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
                sessionToken: 'test-token',
                voiceAudio: _FakeVoiceAudio(),
                httpClient: MockClient(
                  (http.Request request) async => switch (request.url.path) {
                    '/voice/status' => http.Response(
                      '{"dictation":true,"conversation":true}',
                      200,
                    ),
                    '/health' => http.Response(
                      '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                      200,
                    ),
                    _ => http.Response('{}', 404),
                  },
                ),
                webSocketChannelFactory: (Uri uri) {
                  if (uri.path != '/voice') return thread;
                  final _FakeWebSocketChannel voice = _FakeWebSocketChannel(
                    receiveRaw: (Object? _) {},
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

          thread.sendFromServer(
            const DaemonDeltaMessage(
              protocolVersion: 1,
              threadId: kDefaultMainThreadId,
              seq: 1,
              event: DeltaApprovalEvent(approval: _pendingNote),
            ),
          );
          await tester.pumpAndSettle();
          expect(find.byType(VoiceModeScreen), findsOneWidget);
          expect(find.text('Paused'), findsOneWidget);
          final Finder card = find.descendant(
            of: find.byType(VoiceModeScreen),
            matching: find.byType(ApprovalCard),
          );
          expect(card, findsOneWidget);
          final Rect screen = tester.getRect(find.byType(VoiceModeScreen));
          expect(screen.contains(tester.getRect(card).bottomRight), isTrue);
          expect(voices, hasLength(1), reason: 'the microphone stays closed');

          await tester.tap(
            find.descendant(
              of: card,
              matching: find.widgetWithText(FilledButton, 'Approve'),
            ),
          );
          await tester.pump();
          expect(await thread.nextClientMessage(), isA<ClientHelloMessage>());
          expect(
            await thread.nextClientMessage(),
            isA<ClientApprovalDecisionMessage>(),
          );
          thread.sendFromServer(
            DaemonDeltaMessage(
              protocolVersion: 1,
              threadId: kDefaultMainThreadId,
              seq: 2,
              event: DeltaApprovalEvent(
                approval: _answered(ApprovalStatus.approved),
              ),
            ),
          );
          await tester.pump();
          expect(find.byType(ApprovalCard), findsNothing);
          expect(voices, hasLength(2), reason: 'listening resumes');
          voices.last.sendRaw(<String, Object?>{'type': 'ready'});
          await tester.pump();
          expect(find.text('Listening'), findsOneWidget);
        },
      );
    }

    testWidgets(
      'keeps Voice mode and Dictate in the phone pill without a language button, with Dictate on the right when voice is enabled',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: _FakeVoiceAudio(),
              httpClient: MockClient(
                (http.Request request) async => switch (request.url.path) {
                  '/voice/status' => http.Response(
                    '{"dictation":true,"conversation":true}',
                    200,
                  ),
                  '/health' => http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  ),
                  _ => http.Response('{}', 404),
                },
              ),
              webSocketChannelFactory: (Uri _) => channel,
            ),
          ),
        );
        await tester.pump();
        channel.sendFromServer(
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

        final Finder islandFinder = find.ancestor(
          of: find.byType(TextField),
          matching: find.byType(FloatingSurface),
        );
        final Finder languageFinder = find.descendant(
          of: islandFinder,
          matching: find.byTooltip('Speech language'),
        );
        final Finder dictateFinder = find.descendant(
          of: islandFinder,
          matching: find.byTooltip('Dictate'),
        );
        final Finder voiceModeFinder = find.descendant(
          of: islandFinder,
          matching: find.byTooltip('Start voice mode'),
        );
        expect(languageFinder, findsNothing);
        expect(dictateFinder, findsOneWidget);
        expect(voiceModeFinder, findsNothing);
        expect(
          find.descendant(
            of: find.byType(AppBar),
            matching: find.byTooltip('Start voice mode'),
          ),
          findsOneWidget,
        );

        final Rect textFieldRect = tester.getRect(find.byType(TextField));
        final Rect dictateRect = tester.getRect(dictateFinder);
        final Rect islandRect = tester.getRect(islandFinder);

        // One pill row: the field first, then Dictate in the far-right slot
        // (Voice mode lives in the phone header).
        expect(textFieldRect.right, lessThanOrEqualTo(dictateRect.left));
        expect(dictateRect.right, lessThanOrEqualTo(islandRect.right));
        expect(dictateRect.right, greaterThan(islandRect.right - 16));
        expect(islandRect.height, lessThan(64));
        expect(find.byTooltip('Send'), findsNothing);
        expect(dictateRect.shortestSide, greaterThanOrEqualTo(44));

        // Typing slides Dictate left and puts Send in the far-right slot.
        await tester.enterText(find.byType(TextField), 'Hello');
        await tester.pumpAndSettle();
        final Rect sendRect = tester.getRect(find.byTooltip('Send'));
        final Rect movedDictate = tester.getRect(dictateFinder);
        expect(sendRect.right, greaterThan(islandRect.right - 16));
        expect(sendRect.shortestSide, greaterThanOrEqualTo(44));
        expect(movedDictate.right, lessThanOrEqualTo(sendRect.left));
        expect(movedDictate.left, lessThan(dictateRect.left));

        // Clearing the draft reverses it.
        await tester.enterText(find.byType(TextField), '');
        await tester.pumpAndSettle();
        expect(find.byTooltip('Send'), findsNothing);
        expect(tester.getRect(dictateFinder), dictateRect);
      },
    );

    Future<(_FakeWebSocketChannel, List<_FakeWebSocketChannel>)>
    pumpDictationThread(
      WidgetTester tester, {
      List<ThreadMessage> messages = const <ThreadMessage>[],
    }) async {
      _setViewport(tester, const Size(390, 844));
      final _FakeWebSocketChannel thread = _FakeWebSocketChannel();
      final List<_FakeWebSocketChannel> voices = <_FakeWebSocketChannel>[];
      await tester.pumpWidget(
        MaterialApp(
          home: ThreadScreen(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            sessionToken: 'test-token',
            voiceAudio: _FakeVoiceAudio(),
            httpClient: MockClient(
              (http.Request request) async => switch (request.url.path) {
                '/voice/status' => http.Response('{"dictation":true}', 200),
                '/health' => http.Response(
                  '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                  200,
                ),
                _ => http.Response('{}', 404),
              },
            ),
            webSocketChannelFactory: (Uri uri) => uri.path == '/voice'
                ? (voices..add(
                        _FakeWebSocketChannel(receiveRaw: (Object? _) {}),
                      ))
                      .last
                : thread,
          ),
        ),
      );
      await tester.pump();
      thread.sendFromServer(
        DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 0,
          thread: ThreadSnapshot(
            id: kDefaultMainThreadId,
            agentName: kDefaultMainAgentName,
            status: ThreadStatus.idle,
            messages: messages,
          ),
        ),
      );
      await tester.pumpAndSettle();
      return (thread, voices);
    }

    Future<void> dictatePhrase(
      WidgetTester tester,
      List<_FakeWebSocketChannel> voices,
      String phrase,
    ) async {
      await tester.tap(find.byTooltip('Dictate'));
      await tester.pump();
      voices.last.sendRaw(<String, Object?>{'type': 'ready'});
      await tester.pump();
      await tester.tap(find.byTooltip('Finish dictation'));
      await tester.pump();
      voices.last.sendRaw(<String, Object?>{'type': 'final', 'text': phrase});
      await tester.pumpAndSettle();
    }

    TextEditingController composerController(WidgetTester tester) =>
        tester.widget<TextField>(find.byType(TextField)).controller!;

    testWidgets(
      'shows the live dictation preview inside the composer island, not over the transcript',
      (WidgetTester tester) async {
        final (
          _,
          List<_FakeWebSocketChannel> voices,
        ) = await pumpDictationThread(
          tester,
          messages: <ThreadMessage>[
            for (int i = 0; i < 30; i++)
              ThreadMessage(
                id: 'msg-$i',
                role: ThreadMessageRole.agent,
                text: 'Transcript line $i',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-11-27T12:00:00.000Z',
              ),
          ],
        );
        await tester.tap(find.byTooltip('Dictate'));
        await tester.pump();
        voices.last.sendRaw(<String, Object?>{'type': 'ready'});
        await tester.pump();
        final Finder island = find.ancestor(
          of: find.byType(TextField),
          matching: find.byType(FloatingSurface),
        );
        expect(
          find.descendant(of: island, matching: find.text('Listening…')),
          findsOneWidget,
        );
        voices.last.sendRaw(<String, Object?>{
          'type': 'partial',
          'text': 'Live words',
        });
        await tester.pump();
        final Finder preview = find.text('Live words');
        expect(find.descendant(of: island, matching: preview), findsOneWidget);
        expect(find.text('Listening…'), findsNothing);

        await tester.drag(find.byType(Scrollable).first, const Offset(0, -200));
        await tester.pump();
        final Rect islandRect = tester.getRect(island);
        final Rect previewRect = tester.getRect(preview);
        expect(previewRect.top, greaterThanOrEqualTo(islandRect.top));
        expect(previewRect.bottom, lessThanOrEqualTo(islandRect.bottom));
        expect(previewRect.left, greaterThanOrEqualTo(islandRect.left));
        expect(previewRect.right, lessThanOrEqualTo(islandRect.right));
      },
    );

    testWidgets('moves Dictate without animating when reduced motion is on', (
      WidgetTester tester,
    ) async {
      tester.platformDispatcher.accessibilityFeaturesTestValue =
          const FakeAccessibilityFeatures(disableAnimations: true);
      addTearDown(
        tester.platformDispatcher.clearAccessibilityFeaturesTestValue,
      );
      await pumpDictationThread(tester);
      final Rect emptyDictate = tester.getRect(find.byTooltip('Dictate'));
      await tester.enterText(find.byType(TextField), 'Hello');
      await tester.pump();
      final Rect sendRect = tester.getRect(find.byTooltip('Send'));
      final Rect dictateRect = tester.getRect(find.byTooltip('Dictate'));
      expect(dictateRect.right, lessThanOrEqualTo(sendRect.left));
      expect(dictateRect.left, lessThan(emptyDictate.left));
      await tester.enterText(find.byType(TextField), '');
      await tester.pump();
      expect(tester.getRect(find.byTooltip('Dictate')), emptyDictate);
    });

    testWidgets('spaces consecutive final dictated phrases', (
      WidgetTester tester,
    ) async {
      final (_, List<_FakeWebSocketChannel> voices) = await pumpDictationThread(
        tester,
      );
      await dictatePhrase(tester, voices, 'comprare la tv');
      expect(composerController(tester).text, 'comprare la tv');
      await dictatePhrase(tester, voices, 'Perché');
      expect(composerController(tester).text, 'comprare la tv Perché');
      await dictatePhrase(tester, voices, '?');
      expect(composerController(tester).text, 'comprare la tv Perché?');
    });

    testWidgets('spaces a phrase dictated in the middle of the draft', (
      WidgetTester tester,
    ) async {
      final (_, List<_FakeWebSocketChannel> voices) = await pumpDictationThread(
        tester,
      );
      final TextEditingController controller = composerController(tester);
      controller.value = const TextEditingValue(
        text: 'il testo di Prova',
        selection: TextSelection.collapsed(offset: 11),
      );
      await tester.pumpAndSettle();
      await dictatePhrase(tester, voices, 'mio');
      expect(controller.text, 'il testo di mio Prova');
      controller.value = const TextEditingValue(
        text: 'ab',
        selection: TextSelection.collapsed(offset: 1),
      );
      await tester.pumpAndSettle();
      await dictatePhrase(tester, voices, 'x');
      expect(controller.text, 'a x b');
    });

    testWidgets(
      'morphs primary 999px circular button between Send and Stop when turn is active and draft is empty',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
        await tester.pumpWidget(
          AlfredApp(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            webSocketChannelFactory: (Uri _) => channel,
          ),
        );
        await tester.pump();
        expect(await channel.nextClientMessage(), isA<ClientHelloMessage>());
        channel.sendFromServer(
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

        final Finder sendFinder = find.byTooltip('Send');
        // An empty draft has no Send button at all.
        expect(sendFinder, findsNothing);
        expect(find.byTooltip('Stop'), findsNothing);
        expect(find.widgetWithText(OutlinedButton, 'Stop'), findsNothing);

        await tester.enterText(find.byType(TextField), 'Hello');
        await tester.pumpAndSettle();
        expect(sendFinder, findsOneWidget);
        final IconButton sendButton = tester.widget<IconButton>(
          find.ancestor(of: sendFinder, matching: find.byType(IconButton)),
        );
        expect(sendButton.onPressed, isNotNull);
        expect(
          tester.getSize(sendFinder).shortestSide,
          greaterThanOrEqualTo(44),
        );
        final OutlinedBorder? sendShape = sendButton.style?.shape?.resolve(
          <WidgetState>{},
        );
        expect(
          sendShape,
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder b) => b.borderRadius,
            'borderRadius',
            BorderRadius.circular(999),
          ),
        );
        final SemanticsNode sendSemantics = tester.getSemantics(sendFinder);
        expect(sendSemantics.flagsCollection.isButton, isTrue);
        expect(sendSemantics.tooltip, 'Send');

        await tester.enterText(find.byType(TextField), '');
        await tester.pumpAndSettle();
        expect(sendFinder, findsNothing);

        // Active turn with empty draft morphs circular Send -> Stop.
        channel.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 1,
            event: DeltaActivityEvent(
              activity: AgentActivity(agentId: 'main', label: 'Thinking…'),
            ),
          ),
        );
        await tester.pump();

        expect(find.byTooltip('Send'), findsNothing);
        expect(find.widgetWithText(OutlinedButton, 'Stop'), findsNothing);
        final Finder stopFinder = find.byTooltip('Stop');
        expect(stopFinder, findsOneWidget);

        final IconButton stopButton = tester.widget<IconButton>(
          find.ancestor(of: stopFinder, matching: find.byType(IconButton)),
        );
        expect(stopButton.onPressed, isNotNull);
        final OutlinedBorder? stopShape = stopButton.style?.shape?.resolve(
          <WidgetState>{},
        );
        expect(
          stopShape,
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder b) => b.borderRadius,
            'borderRadius',
            BorderRadius.circular(999),
          ),
        );
        final SemanticsNode stopSemantics = tester.getSemantics(stopFinder);
        expect(stopSemantics.flagsCollection.isButton, isTrue);
        expect(stopSemantics.tooltip, 'Stop');

        await tester.tap(stopFinder);
        await tester.pump();
        final ClientMessage stopMsg = await channel.nextClientMessage();
        expect(stopMsg, isA<ClientStopMessage>());
      },
    );

    testWidgets(
      'shows compact Stop pill beside active Send when turn is stoppable and draft is non-empty, allowing mid-turn queuing',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: _FakeVoiceAudio(),
              httpClient: MockClient(
                (http.Request request) async => switch (request.url.path) {
                  '/voice/status' => http.Response(
                    '{"dictation":true,"conversation":true}',
                    200,
                  ),
                  '/health' => http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  ),
                  _ => http.Response('{}', 404),
                },
              ),
              webSocketChannelFactory: (Uri _) => channel,
              requestIdGenerator: () => 'req-queue-1',
            ),
          ),
        );
        await tester.pump();
        expect(await channel.nextClientMessage(), isA<ClientHelloMessage>());
        channel.sendFromServer(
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

        channel.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 1,
            event: DeltaActivityEvent(
              activity: AgentActivity(agentId: 'main', label: 'Working…'),
            ),
          ),
        );
        await tester.pump();

        expect(find.byTooltip('Stop'), findsOneWidget);
        expect(find.byTooltip('Send'), findsNothing);

        // Typing a follow-up reveals both Stop pill and active Send button.
        await tester.enterText(find.byType(TextField), 'Queue this follow-up');
        await tester.pump();

        final Finder stopPillFinder = find.widgetWithText(
          OutlinedButton,
          'Stop',
        );
        final Finder sendFinder = find.byTooltip('Send');
        expect(stopPillFinder, findsOneWidget);
        expect(sendFinder, findsOneWidget);
        expect(find.byTooltip('Stop'), findsNothing);

        final OutlinedButton stopPill = tester.widget<OutlinedButton>(
          stopPillFinder,
        );
        final OutlinedBorder? pillShape = stopPill.style?.shape?.resolve(
          <WidgetState>{},
        );
        expect(
          pillShape,
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder b) => b.borderRadius,
            'borderRadius',
            BorderRadius.circular(999),
          ),
        );
        final SemanticsNode stopPillSemantics = tester.getSemantics(
          stopPillFinder,
        );
        expect(stopPillSemantics.flagsCollection.isButton, isTrue);
        expect(stopPillSemantics.label, 'Stop');

        final IconButton sendButton = tester.widget<IconButton>(
          find.ancestor(of: sendFinder, matching: find.byType(IconButton)),
        );
        expect(sendButton.onPressed, isNotNull);

        // Queue the follow-up mid-turn without interrupting.
        await tester.tap(sendFinder);
        await tester.pump();
        final ClientMessage submitted = await channel.nextClientMessage();
        expect(submitted, isA<ClientSubmitMessage>());
        expect((submitted as ClientSubmitMessage).text, 'Queue this follow-up');

        // Draft cleared -> morphs back to single circular Stop button.
        expect(find.byTooltip('Stop'), findsOneWidget);
        expect(find.byTooltip('Send'), findsNothing);
        expect(stopPillFinder, findsNothing);

        // Daemon acknowledges the queued submission -> composer is ready again.
        channel.sendFromServer(
          const DaemonAckMessage(
            threadId: kDefaultMainThreadId,
            requestId: 'req-queue-1',
            submissionId: 'sub-q1',
          ),
        );
        await tester.pump();

        // Typing again brings back the Stop pill, which stops the turn on tap.
        await tester.enterText(find.byType(TextField), 'Another draft');
        await tester.pump();
        expect(stopPillFinder, findsOneWidget);
        await tester.tap(stopPillFinder);
        await tester.pump();
        final ClientMessage stopMsg = await channel.nextClientMessage();
        expect(stopMsg, isA<ClientStopMessage>());
      },
    );

    testWidgets(
      'a follow-up sent while the reply streams is queued, and voice waits',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: _FakeVoiceAudio(),
              httpClient: MockClient(
                (http.Request request) async => switch (request.url.path) {
                  '/voice/status' => http.Response(
                    '{"dictation":true,"conversation":true}',
                    200,
                  ),
                  '/health' => http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  ),
                  _ => http.Response('{}', 404),
                },
              ),
              webSocketChannelFactory: (Uri _) => channel,
              requestIdGenerator: () => 'req-stream-queue-1',
            ),
          ),
        );
        await tester.pump();
        expect(await channel.nextClientMessage(), isA<ClientHelloMessage>());
        channel.sendFromServer(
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

        // Enter real ThreadConnectionStatus.streaming via DeltaTurnStartEvent.
        channel.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 1,
            event: DeltaTurnStartEvent(
              messageId: 'msg-agent-1',
              role: ThreadMessageRole.agent,
              createdAt: '2026-12-09T10:00:00.000Z',
            ),
          ),
        );
        await tester.pump();

        expect(find.text('Streaming'), findsOneWidget);
        expect(find.byTooltip('Stop'), findsOneWidget);

        // Dictation and Voice mode stay disabled while streaming.
        final IconButton dictateButton = tester.widget<IconButton>(
          find.ancestor(
            of: find.byTooltip('Dictate'),
            matching: find.byType(IconButton),
          ),
        );
        expect(dictateButton.onPressed, isNull);
        final IconButton voiceModeButton = tester.widget<IconButton>(
          find.ancestor(
            of: find.byTooltip('Start voice mode'),
            matching: find.byType(IconButton),
          ),
        );
        expect(voiceModeButton.onPressed, isNull);

        // Entering a follow-up draft shows compact Stop pill + active Send.
        await tester.enterText(find.byType(TextField), 'Queue while streaming');
        await tester.pump();

        final Finder stopPillFinder = find.widgetWithText(
          OutlinedButton,
          'Stop',
        );
        final Finder sendFinder = find.byTooltip('Send');
        expect(stopPillFinder, findsOneWidget);
        expect(sendFinder, findsOneWidget);

        final IconButton sendButton = tester.widget<IconButton>(
          find.ancestor(of: sendFinder, matching: find.byType(IconButton)),
        );
        expect(sendButton.onPressed, isNotNull);

        await tester.tap(sendFinder);
        await tester.pump();
        final ClientMessage submitted = await channel.nextClientMessage();
        expect(submitted, isA<ClientSubmitMessage>());
        expect(
          (submitted as ClientSubmitMessage).text,
          'Queue while streaming',
        );

        // The daemon admits it to the running turn's inbox: it shows as queued.
        channel.sendFromServer(
          const DaemonAckMessage(
            threadId: kDefaultMainThreadId,
            requestId: 'req-stream-queue-1',
            submissionId: 'sub-stream-queue-1',
          ),
        );
        channel.sendFromServer(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: kDefaultMainThreadId,
            seq: 2,
            event: DeltaQueuedEvent(
              messages: <QueuedMessage>[
                QueuedMessage(
                  id: 'queued-1',
                  requestId: 'req-stream-queue-1',
                  text: 'Queue while streaming',
                ),
              ],
            ),
          ),
        );
        await tester.pump();
        expect(find.text('Queued'), findsOneWidget);
        expect(find.text('Streaming'), findsOneWidget);
      },
    );

    testWidgets(
      'the transcript scrolls beneath the floating header and composer island',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        tester.view.padding = const FakeViewPadding(top: 47, bottom: 34);
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              webSocketChannelFactory: (Uri _) => channel,
            ),
          ),
        );
        await tester.pump();
        expect(await channel.nextClientMessage(), isA<ClientHelloMessage>());
        channel.sendFromServer(
          DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 0,
            thread: ThreadSnapshot(
              id: kDefaultMainThreadId,
              agentName: kDefaultMainAgentName,
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[
                for (int i = 0; i < 24; i++)
                  ThreadMessage(
                    id: 'm-$i',
                    role: i.isEven
                        ? ThreadMessageRole.owner
                        : ThreadMessageRole.agent,
                    text: 'Transcript line $i',
                    status: ThreadMessageStatus.complete,
                    createdAt: '2026-12-09T10:00:00.000Z',
                  ),
              ],
            ),
          ),
        );
        await tester.pumpAndSettle();
        // A three-line draft grows the island; the transcript must clear it.
        await tester.enterText(find.byType(TextField), 'One\nTwo\nThree');
        await tester.pumpAndSettle();

        final Rect header = tester.getRect(find.byType(AppBar));
        final Finder transcript = find.byType(ListView);
        final Rect island = tester.getRect(
          find.ancestor(
            of: find.byType(TextField),
            matching: find.byType(FloatingSurface),
          ),
        );
        // The list runs under both floating layers, edge to edge.
        expect(tester.getRect(transcript).top, 0);
        expect(tester.getRect(transcript).bottom, 844);
        expect(
          tester.getRect(find.text('Transcript line 0')).top,
          greaterThan(header.bottom),
        );

        await tester.drag(transcript, const Offset(0, -5000));
        await tester.pumpAndSettle();
        expect(
          tester.getRect(find.text('Transcript line 23')).bottom,
          lessThan(island.top),
        );
      },
    );
  });

  group('Thread transcript refresh', () {
    testWidgets(
      'asymmetric Owner bubble and borderless Agent prose preserve semantics and active AgentAppearance',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(1280, 800));
        final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
        await tester.pumpWidget(
          AlfredApp(
            daemonBaseUri: Uri.parse('https://alfred.example.invalid'),
            profileStorage: _MemorySessionStorage()..token = 'session-token',
            httpClient: MockClient((http.Request request) async {
              return switch (request.url.path) {
                '/auth/session' => http.Response(
                  jsonEncode(<String, Object?>{
                    'username': 'owner',
                    'owner': true,
                    'passwordChangeRequired': false,
                  }),
                  200,
                ),
                '/auth/agents/main/appearance' => http.Response('null', 200),
                '/auth/agents' => http.Response(
                  jsonEncode(<String, Object?>{
                    'agents': <Object?>[
                      <String, Object?>{
                        'id': 'main',
                        'kind': 'main',
                        'description': 'The Main Agent.',
                        'threadId': kDefaultMainThreadId,
                        'appearance': <String, Object?>{
                          'name': 'Alfred',
                          'avatarId': 'solo',
                          'ink': 'black',
                        },
                      },
                      <String, Object?>{
                        'id': 'shopping',
                        'kind': 'sub',
                        'description': 'Keeps the Shopping Lists.',
                        'threadId': 'direct:shopping',
                        'appearance': <String, Object?>{
                          'name': 'Shopping',
                          'avatarId': 'pair-left',
                          'ink': 'blue',
                        },
                      },
                    ],
                  }),
                  200,
                ),
                '/auth/shopping-list/drafts' => http.Response(
                  jsonEncode(<String, Object?>{'surfaces': <Object?>[]}),
                  200,
                ),
                _ => http.Response('{}', 200),
              };
            }),
            webSocketChannelFactory: (Uri _) {
              final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
              channels.add(channel);
              return channel;
            },
          ),
        );
        await tester.pump();
        await channels.last.nextClientMessage();
        channels.last.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 0,
            thread: ThreadSnapshot(
              id: kDefaultMainThreadId,
              agentName: kDefaultMainAgentName,
              agentId: 'main',
              kind: ThreadKind.main,
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[],
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(find.widgetWithText(TextButton, 'Shopping'));
        await tester.pump();
        await channels.last.nextClientMessage();
        const String ownerText = 'Buy tea';
        const String agentText =
            'Added green tea and chamomile tea to your Shared Shopping List '
            'with a reminder for Saturday morning.';
        channels.last.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 1,
            thread: ThreadSnapshot(
              id: 'direct:shopping',
              agentName: 'Shopping',
              agentId: 'shopping',
              kind: ThreadKind.direct,
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[
                ThreadMessage(
                  id: 'm1',
                  role: ThreadMessageRole.owner,
                  text: ownerText,
                  status: ThreadMessageStatus.complete,
                  createdAt: '2026-12-06T12:00:00.000Z',
                ),
                ThreadMessage(
                  id: 'm2',
                  role: ThreadMessageRole.agent,
                  text: agentText,
                  status: ThreadMessageStatus.complete,
                  createdAt: '2026-12-06T12:00:01.000Z',
                ),
              ],
            ),
          ),
        );
        await tester.pumpAndSettle();

        // Owner bubble: no visible "Owner" text, 18px rounded primaryContainer,
        // right-aligned, full semantics kept.
        expect(find.text('Owner'), findsNothing);
        expect(
          find.bySemanticsLabel('Owner (complete): $ownerText'),
          findsOneWidget,
        );
        final Finder ownerSemantic = find.bySemanticsLabel(
          'Owner (complete): $ownerText',
        );
        final DecoratedBox ownerBox = tester.widget<DecoratedBox>(
          find
              .descendant(
                of: ownerSemantic,
                matching: find.byType(DecoratedBox),
              )
              .first,
        );
        final BoxDecoration ownerDecoration =
            ownerBox.decoration as BoxDecoration;
        expect(ownerDecoration.borderRadius, BorderRadius.circular(18));
        final Finder transcriptList = find.ancestor(
          of: ownerSemantic,
          matching: find.byType(ListView),
        );
        final BuildContext threadContext = tester.element(transcriptList);
        expect(
          ownerDecoration.color,
          Theme.of(threadContext).colorScheme.primaryContainer,
        );
        final Align ownerAlign = tester.widget<Align>(
          find
              .descendant(of: ownerSemantic, matching: find.byType(Align))
              .first,
        );
        expect(ownerAlign.alignment, Alignment.centerRight);

        // Agent reply: borderless full-width flush-left prose beneath 20px
        // AgentAvatarImage + Agent name row, full semantics kept.
        final Finder agentSemantic = find.bySemanticsLabel(
          'Shopping (complete): $agentText',
        );
        expect(agentSemantic, findsOneWidget);
        expect(
          find.descendant(
            of: agentSemantic,
            matching: find.byType(DecoratedBox),
          ),
          // Only AgentAvatarImage's inner DecoratedBox, never a bubble wrapper.
          findsOneWidget,
        );
        final AgentAvatarImage avatar = tester.widget<AgentAvatarImage>(
          find.descendant(
            of: agentSemantic,
            matching: find.byType(AgentAvatarImage),
          ),
        );
        expect(avatar.size, 20);
        expect(avatar.avatar, AgentAvatar.pairLeft);
        expect(avatar.ink, AgentInk.blue);
        expect(
          find.descendant(of: agentSemantic, matching: find.text('Shopping')),
          findsOneWidget,
        );
        final Rect transcriptRect = tester.getRect(transcriptList);
        final Rect agentBodyRect = tester.getRect(find.text(agentText));
        expect(agentBodyRect.left, closeTo(transcriptRect.left + 16, 1));
        expect(agentBodyRect.width, greaterThan(560));
      },
    );

    testWidgets(
      'queued Owner bubble renders as 18px right-aligned hairline bubble with waiting indicator',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        await _pumpWaitingThread(
          tester,
          queued: const <QueuedMessage>[_queuedEnvelopes],
        );

        expect(find.text('Owner'), findsNothing);
        final Finder queuedSemantic = find.bySemanticsLabel(
          'Owner (queued): Also buy envelopes. Waiting for the Approval above',
        );
        expect(queuedSemantic, findsOneWidget);

        final Align align = tester.widget<Align>(
          find
              .descendant(of: queuedSemantic, matching: find.byType(Align))
              .first,
        );
        expect(align.alignment, Alignment.centerRight);

        final DecoratedBox box = tester.widget<DecoratedBox>(
          find
              .descendant(
                of: queuedSemantic,
                matching: find.byType(DecoratedBox),
              )
              .first,
        );
        final BoxDecoration decoration = box.decoration as BoxDecoration;
        final ColorScheme colors = Theme.of(tester.element(queuedSemantic))
            .colorScheme;
        expect(decoration.color, colors.surfaceContainerLow);
        expect(decoration.borderRadius, BorderRadius.circular(18));
        expect(
          decoration.border,
          Border.all(color: colors.outlineVariant, width: 1),
        );
        expect(
          find.descendant(
            of: queuedSemantic,
            matching: find.byIcon(PhosphorIconsLight.clock),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: queuedSemantic,
            matching: find.text('Waiting for the Approval above'),
          ),
          findsOneWidget,
        );
      },
    );

    testWidgets(
      'empty Thread renders centered Agent greeting with avatar, name, and prompt text',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
        await tester.pumpWidget(
          AlfredApp(
            daemonBaseUri: Uri.parse('https://alfred.example.invalid'),
            profileStorage: _MemorySessionStorage()..token = 'session-token',
            httpClient: MockClient((http.Request request) async {
              return switch (request.url.path) {
                '/auth/session' => http.Response(
                  jsonEncode(<String, Object?>{
                    'username': 'owner',
                    'owner': true,
                    'passwordChangeRequired': false,
                  }),
                  200,
                ),
                '/auth/agents/main/appearance' => http.Response(
                  jsonEncode(<String, Object?>{
                    'name': 'Kitchen Agent',
                    'avatarId': 'pair-right',
                    'ink': 'plum',
                  }),
                  200,
                ),
                '/auth/agents' => http.Response(
                  jsonEncode(<String, Object?>{'agents': <Object?>[]}),
                  200,
                ),
                '/auth/shopping-list/drafts' => http.Response(
                  jsonEncode(<String, Object?>{'surfaces': <Object?>[]}),
                  200,
                ),
                _ => http.Response('{}', 200),
              };
            }),
            webSocketChannelFactory: (Uri _) => channel,
          ),
        );
        await tester.pump();
        await channel.nextClientMessage();
        channel.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 0,
            thread: ThreadSnapshot(
              id: kDefaultMainThreadId,
              agentName: 'Alfred',
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[],
            ),
          ),
        );
        await tester.pumpAndSettle();

        const String prompt =
            'Send a message to start a Thread with Kitchen Agent.';
        expect(find.text(prompt), findsOneWidget);
        final Finder greeting = find
            .ancestor(of: find.text(prompt), matching: find.byType(Column))
            .first;
        final AgentAvatarImage avatar = tester.widget<AgentAvatarImage>(
          find.descendant(
            of: greeting,
            matching: find.byType(AgentAvatarImage),
          ),
        );
        expect(avatar.avatar, AgentAvatar.pairRight);
        expect(avatar.ink, AgentInk.plum);
        expect(
          find.descendant(of: greeting, matching: find.text('Kitchen Agent')),
          findsOneWidget,
        );
        final Rect scaffoldRect = tester.getRect(find.byType(Scaffold));
        final Rect promptRect = tester.getRect(find.text(prompt));
        expect(promptRect.center.dx, closeTo(scaffoldRect.center.dx, 2));
      },
    );

    testWidgets(
      'ApprovalCard uses 16px outer corners, 10px arguments block, and capsule action buttons',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(1280, 800));
        final _FakeWebSocketChannel channel = await _pumpSignedInWaitingThread(
          tester,
          approvals: const <Approval>[_pendingNote],
          rules: () => <Map<String, Object?>>[
            _toolRules(
              'alfred_save_note',
              effectiveRisk: 'write',
              standingAllowed: true,
            ),
          ],
        );

        final Finder cardFinder = find.byKey(
          ValueKey<String>('approval-${_pendingNote.id}'),
        );
        final Card card = tester.widget<Card>(cardFinder);
        final RoundedRectangleBorder cardShape =
            card.shape! as RoundedRectangleBorder;
        expect(cardShape.borderRadius, BorderRadius.circular(16));

        final Finder argsFinder = find.ancestor(
          of: find.byType(SelectableText),
          matching: find.byType(Container),
        );
        final BoxDecoration argsDecoration =
            tester.widget<Container>(argsFinder.first).decoration!
                as BoxDecoration;
        expect(argsDecoration.borderRadius, BorderRadius.circular(10));

        for (final Finder button in <Finder>[
          find.widgetWithText(OutlinedButton, 'Reject'),
          find.widgetWithText(OutlinedButton, 'Approve and allow from now on'),
          find.widgetWithText(FilledButton, 'Approve'),
        ]) {
          final ButtonStyleButton widget = tester.widget<ButtonStyleButton>(
            button,
          );
          final OutlinedBorder? shape = widget.style?.shape?.resolve(
            <WidgetState>{},
          );
          expect(
            shape,
            RoundedRectangleBorder(borderRadius: BorderRadius.circular(999)),
          );
        }

        await tester.tap(find.widgetWithText(FilledButton, 'Approve'));
        await tester.pump();
        final ClientApprovalDecisionMessage answer =
            await channel.nextClientMessage() as ClientApprovalDecisionMessage;
        expect(answer.decision, ApprovalDecision.approve);
      },
    );

    testWidgets(
      'HandoffCard uses 16px surfaceContainerHighest card, 1px outlineVariant border, ink pill header, and 10px brief block',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(1280, 800));
        const String brief = 'Pick up green tea and oat milk.';
        final List<_FakeWebSocketChannel> channels = <_FakeWebSocketChannel>[];
        await tester.pumpWidget(
          AlfredApp(
            daemonBaseUri: Uri.parse('https://alfred.example.invalid'),
            profileStorage: _MemorySessionStorage()..token = 'session-token',
            httpClient: MockClient((http.Request request) async {
              return switch (request.url.path) {
                '/auth/session' => http.Response(
                  jsonEncode(<String, Object?>{
                    'username': 'owner',
                    'owner': true,
                    'passwordChangeRequired': false,
                  }),
                  200,
                ),
                '/auth/agents/main/appearance' => http.Response('null', 200),
                '/auth/agents' => http.Response(
                  jsonEncode(<String, Object?>{
                    'agents': <Object?>[
                      <String, Object?>{
                        'id': 'main',
                        'kind': 'main',
                        'description': 'The Main Agent.',
                        'threadId': kDefaultMainThreadId,
                        'appearance': <String, Object?>{
                          'name': 'Alfred',
                          'avatarId': 'solo',
                          'ink': 'black',
                        },
                      },
                      <String, Object?>{
                        'id': 'shopping',
                        'kind': 'sub',
                        'description': 'Keeps the Shopping Lists.',
                        'threadId': 'direct:shopping',
                        'appearance': <String, Object?>{
                          'name': 'Shopping',
                          'avatarId': 'pair-left',
                          'ink': 'blue',
                        },
                      },
                    ],
                  }),
                  200,
                ),
                '/auth/shopping-list/drafts' => http.Response(
                  jsonEncode(<String, Object?>{'surfaces': <Object?>[]}),
                  200,
                ),
                _ => http.Response('{}', 200),
              };
            }),
            webSocketChannelFactory: (Uri _) {
              final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
              channels.add(channel);
              return channel;
            },
          ),
        );
        await tester.pump();
        await channels.last.nextClientMessage();
        channels.last.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 0,
            thread: ThreadSnapshot(
              id: kDefaultMainThreadId,
              agentName: kDefaultMainAgentName,
              agentId: 'main',
              kind: ThreadKind.main,
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[
                ThreadMessage(
                  id: 'h1',
                  role: ThreadMessageRole.agent,
                  text: '',
                  status: ThreadMessageStatus.complete,
                  handoff: HandoffSuggestion(agentId: 'shopping', brief: brief),
                  createdAt: '2026-12-06T12:00:00.000Z',
                ),
              ],
            ),
          ),
        );
        await tester.pumpAndSettle();

        final Finder cardFinder = find.byType(HandoffCard);
        final ColorScheme colors = Theme.of(tester.element(cardFinder))
            .colorScheme;
        final Material cardMaterial = tester.widget<Material>(
          find
              .descendant(of: cardFinder, matching: find.byType(Material))
              .first,
        );
        expect(cardMaterial.color, colors.surfaceContainerHighest);
        final RoundedRectangleBorder cardShape =
            cardMaterial.shape! as RoundedRectangleBorder;
        expect(cardShape.borderRadius, BorderRadius.circular(16));
        expect(cardShape.side, BorderSide(color: colors.outlineVariant));

        final Finder pillBox = find.ancestor(
          of: find.text('Continue with Shopping'),
          matching: find.byType(DecoratedBox),
        );
        final BoxDecoration pillDecoration =
            tester.widget<DecoratedBox>(pillBox.first).decoration
                as BoxDecoration;
        expect(pillDecoration.borderRadius, BorderRadius.circular(999));

        final Finder briefBox = find.ancestor(
          of: find.text(brief),
          matching: find.byType(Container),
        );
        final BoxDecoration briefDecoration =
            tester.widget<Container>(briefBox.first).decoration!
                as BoxDecoration;
        expect(briefDecoration.borderRadius, BorderRadius.circular(10));
      },
    );

    testWidgets(
      'Shopping List draft surface uses 16px card, 10px items field, and capsule buttons',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(1280, 800));
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
        final List<Map<String, Object?>> actions = <Map<String, Object?>>[];
        final Map<String, Object?> reviewDraft = <String, Object?>{
          'id': 'draft-review',
          'listId': 'shared',
          'items': <String>['Tea', 'Rice'],
          'status': 'review',
          'surface': <String, Object?>{
            'version': '1.0',
            'createSurface': <String, Object?>{
              'surfaceId': 'draft-review-review',
              'catalogId': 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
              'components': <Map<String, Object?>>[
                <String, Object?>{
                  'id': 'root',
                  'component': 'Column',
                  'children': <String>[
                    'title',
                    'destination',
                    'items',
                    'submit',
                    'cancel',
                  ],
                },
                <String, Object?>{
                  'id': 'title',
                  'component': 'Text',
                  'text': 'Review Shopping List batch',
                },
                <String, Object?>{
                  'id': 'destination',
                  'component': 'Text',
                  'text': 'Shared Shopping List',
                },
                <String, Object?>{
                  'id': 'items',
                  'component': 'TextField',
                  'value': <String, String>{'@path': '/itemsText'},
                  'usageHint': 'multiline',
                },
                <String, Object?>{
                  'id': 'submit',
                  'component': 'Button',
                  'child': 'submit-label',
                  'action': <String, Object?>{
                    'event': <String, Object?>{
                      'name': 'submit',
                      'context': <String, Object?>{
                        'itemsText': <String, String>{'@path': '/itemsText'},
                      },
                    },
                  },
                },
                <String, Object?>{
                  'id': 'submit-label',
                  'component': 'Text',
                  'text': 'Submit batch',
                },
                <String, Object?>{
                  'id': 'cancel',
                  'component': 'Button',
                  'child': 'cancel-label',
                  'action': <String, Object?>{
                    'event': <String, Object?>{
                      'name': 'cancel',
                      'context': <String, Object?>{},
                    },
                  },
                },
                <String, Object?>{
                  'id': 'cancel-label',
                  'component': 'Text',
                  'text': 'Cancel',
                },
              ],
              'dataModel': <String, Object?>{
                'itemsText': 'Tea\nRice',
                'listId': 'shared',
              },
            },
          },
        };
        await tester.pumpWidget(
          AlfredApp(
            daemonBaseUri: Uri.parse('https://alfred.example.invalid'),
            profileStorage: _MemorySessionStorage()..token = 'session-token',
            httpClient: MockClient((http.Request request) async {
              if (request.url.path == '/auth/session') {
                return http.Response(
                  '{"username":"owner","owner":true,"passwordChangeRequired":false}',
                  200,
                );
              }
              if (request.url.path == '/auth/shopping-list/drafts' &&
                  request.method == 'GET') {
                return http.Response(
                  jsonEncode(<String, Object?>{
                    'surfaces': <Object?>[reviewDraft],
                  }),
                  200,
                );
              }
              if (request.url.path.startsWith('/auth/shopping-list/drafts/') &&
                  request.method == 'POST') {
                final Map<String, Object?> body =
                    jsonDecode(request.body) as Map<String, Object?>;
                actions.add(body['action']! as Map<String, Object?>);
                return http.Response('{}', 200);
              }
              return http.Response('{}', 200);
            }),
            webSocketChannelFactory: (Uri _) => channel,
          ),
        );
        await tester.pump();
        channel.sendFromServer(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 0,
            thread: ThreadSnapshot(
              id: kDefaultMainThreadId,
              agentName: 'Alfred',
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[],
            ),
          ),
        );
        await tester.pumpAndSettle();

        final Finder surface = find.byKey(
          const ValueKey<String>('a2ui-draft-review'),
        );
        final ColorScheme colors = Theme.of(tester.element(surface))
            .colorScheme;
        final Card card = tester.widget<Card>(
          find.descendant(of: surface, matching: find.byType(Card)),
        );
        final RoundedRectangleBorder cardShape =
            card.shape! as RoundedRectangleBorder;
        expect(cardShape.borderRadius, BorderRadius.circular(16));
        expect(cardShape.side, BorderSide(color: colors.outlineVariant));

        final TextField itemsField = tester.widget<TextField>(
          find.descendant(of: surface, matching: find.byType(TextField)),
        );
        final OutlineInputBorder fieldBorder =
            itemsField.decoration!.enabledBorder! as OutlineInputBorder;
        expect(fieldBorder.borderRadius, BorderRadius.circular(10));

        for (final String label in <String>['Submit batch', 'Cancel']) {
          final OutlinedButton button = tester.widget<OutlinedButton>(
            find.descendant(
              of: surface,
              matching: find.widgetWithText(OutlinedButton, label),
            ),
          );
          expect(
            button.style?.shape?.resolve(<WidgetState>{}),
            RoundedRectangleBorder(borderRadius: BorderRadius.circular(999)),
          );
        }

        await tester.tap(find.widgetWithText(OutlinedButton, 'Submit batch'));
        await tester.pumpAndSettle();
        expect(actions.single['name'], 'submit');
      },
    );
  });
  group('iPhone secondary pages with an edge back swipe', () {
    Future<void> pumpPhone(
      WidgetTester tester, {
      String? initialApprovalId,
    }) async {
      _setViewport(tester, const Size(390, 844));
      await _pumpSignedInWaitingThread(
        tester,
        approvals: const <Approval>[_pendingNote],
        rules: () => const <Map<String, Object?>>[],
        username: 'owner',
      );
    }

    final Finder thread = find.byTooltip('Navigation');

    Future<void> openFromSheet(WidgetTester tester, String item) async {
      await tester.tap(thread);
      await tester.pumpAndSettle();
      await tester.tap(find.text(item));
      await tester.pumpAndSettle();
    }

    // Each secondary page, how to open it, and how to recognise it.
    final List<(String, Future<void> Function(WidgetTester), Finder)> pages =
        <(String, Future<void> Function(WidgetTester), Finder)>[
          (
            'Approvals inbox',
            (WidgetTester tester) async {
              await tester.tap(find.byTooltip('Approvals: 1 waiting'));
              await tester.pumpAndSettle();
            },
            find.byType(ApprovalsScreen),
          ),
          (
            'Settings',
            (WidgetTester tester) => openFromSheet(tester, 'Settings'),
            find.byType(HealthCheckScreen),
          ),
          (
            'Permissions',
            (WidgetTester tester) async {
              await openFromSheet(tester, 'Settings');
              await tester.tap(find.text('Permissions'));
              await tester.pumpAndSettle();
            },
            find.byType(PermissionsScreen),
          ),
          (
            'Profile',
            (WidgetTester tester) => openFromSheet(tester, 'Profile'),
            find.text('Back to Alfred'),
          ),
          (
            'Agent editor',
            (WidgetTester tester) async {
              await tester.tap(find.byType(AppBar).hitTestable().first);
              await tester.pumpAndSettle();
            },
            find.byType(AgentEditor),
          ),
        ];
    Future<void> dragFromEdge(
      WidgetTester tester,
      double dx, {
      double from = 5,
    }) async {
      final TestGesture gesture = await tester.startGesture(Offset(from, 400));
      for (int step = 0; step < 10; step++) {
        await gesture.moveBy(Offset(dx / 10, 0));
        await tester.pump(const Duration(milliseconds: 50));
      }
      await tester.pump(const Duration(milliseconds: 300));
      await gesture.up();
      await tester.pumpAndSettle();
    }

    for (final (
          String name,
          Future<void> Function(WidgetTester) open,
          Finder page,
        )
        in pages) {
      testWidgets('$name goes back on a long edge drag, a fling, and Back', (
        WidgetTester tester,
      ) async {
        await pumpPhone(tester);
        await open(tester);
        expect(page, findsOneWidget);
        expect(thread, findsNothing, reason: 'the Thread is beneath the page');

        await dragFromEdge(tester, 60);
        expect(page, findsOneWidget, reason: 'a short drag snaps back');

        await dragFromEdge(tester, 30, from: 100);
        expect(page, findsOneWidget, reason: 'outside the edge strip');

        await dragFromEdge(tester, 300);
        expect(page, findsNothing);
        expect(thread, findsOneWidget);

        await open(tester);
        await tester.flingFrom(const Offset(5, 400), const Offset(80, 0), 2000);
        await tester.pumpAndSettle();
        expect(page, findsNothing);
        expect(thread, findsOneWidget);

        await open(tester);
        final Finder backButton = find.byWidgetPredicate(
          (Widget w) =>
              w is IconButton &&
              (w.tooltip == 'Back' || w.tooltip == 'Back to the Thread'),
        );
        await tester.tap(
          backButton.evaluate().isNotEmpty
              ? backButton
              : find.text('Back to Alfred'),
        );
        await tester.pumpAndSettle();
        expect(thread, findsOneWidget);
      });
    }

    testWidgets('a deep link lands on the Approval with the Thread beneath', (
      WidgetTester tester,
    ) async {
      _setViewport(tester, const Size(390, 844));
      await _pumpWaitingThread(tester, initialApprovalId: 'apv-001');
      expect(find.byType(ApprovalsScreen), findsOneWidget);
      expect(find.byTooltip('Navigation'), findsNothing);
      await dragFromEdge(tester, 300);
      expect(find.byType(ApprovalsScreen), findsNothing);
      expect(find.byTooltip('Navigation'), findsOneWidget);
    });

    testWidgets('the Shopping List is a page with an edge back swipe', (
      WidgetTester tester,
    ) async {
      _setViewport(tester, const Size(390, 844));
      await _pumpSignedInWaitingThread(
        tester,
        approvals: const <Approval>[],
        rules: () => const <Map<String, Object?>>[],
      );
      await tester.dragFrom(const Offset(389, 400), const Offset(-250, 0));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Shopping List').last);
      await tester.pumpAndSettle();
      expect(find.byType(ShoppingListScreen), findsOneWidget);
      await dragFromEdge(tester, 300);
      expect(find.byType(ShoppingListScreen), findsNothing);
    });

    testWidgets(
      'phone header top-right Voice mode button starts Voice mode, respects availability and disconnected state',
      (WidgetTester tester) async {
        _setViewport(tester, const Size(390, 844));
        final _FakeWebSocketChannel thread = _FakeWebSocketChannel();
        bool conversationEnabled = true;

        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: _FakeVoiceAudio(),
              httpClient: MockClient(
                (http.Request request) async => switch (request.url.path) {
                  '/voice/status' => http.Response(
                    jsonEncode(<String, Object?>{
                      'dictation': true,
                      'conversation': conversationEnabled,
                    }),
                    200,
                  ),
                  '/health' => http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  ),
                  _ => http.Response('{}', 404),
                },
              ),
              webSocketChannelFactory: (Uri uri) => uri.path == '/voice'
                  ? _FakeWebSocketChannel(receiveRaw: (_) {})
                  : thread,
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

        // Header has Voice mode in the top-right slot and no Shopping List button.
        expect(find.byTooltip('Shopping List'), findsNothing);
        final Finder headerVoice = find.descendant(
          of: find.byType(AppBar),
          matching: find.byTooltip('Start voice mode'),
        );
        expect(headerVoice, findsOneWidget);
        final Rect navRect = tester.getRect(find.byTooltip('Navigation'));
        final Rect voiceRect = tester.getRect(headerVoice);
        expect(voiceRect.left, greaterThan(navRect.right));
        expect(voiceRect.right, greaterThan(340));

        // Chat composer has no Voice mode button.
        final Finder composer = find.ancestor(
          of: find.byType(TextField),
          matching: find.byType(FloatingSurface),
        );
        expect(
          find.descendant(
            of: composer,
            matching: find.byTooltip('Start voice mode'),
          ),
          findsNothing,
        );

        // Tapping the header button starts Voice mode.
        await tester.tap(headerVoice);
        await tester.pump();
        expect(find.byType(VoiceModeScreen), findsOneWidget);
        await tester.tap(find.byTooltip('End voice mode'));
        await tester.pumpAndSettle();
        expect(find.byType(VoiceModeScreen), findsNothing);

        // Disconnected: Reconnect replaces Voice mode in the header.
        thread.closeFromServer(1006, 'connection_lost');
        await tester.pumpAndSettle();
        expect(find.byTooltip('Reconnect'), findsOneWidget);
        expect(headerVoice, findsNothing);

        // When speech conversation is not configured, header has no Voice mode button.
        conversationEnabled = false;
        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: _FakeVoiceAudio(),
              httpClient: MockClient(
                (http.Request request) async => switch (request.url.path) {
                  '/voice/status' => http.Response(
                    '{"dictation":true,"conversation":false}',
                    200,
                  ),
                  '/health' => http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  ),
                  _ => http.Response('{}', 404),
                },
              ),
              webSocketChannelFactory: (Uri _) => _FakeWebSocketChannel(),
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(headerVoice, findsNothing);
      },
    );

    testWidgets('right-edge swipe does nothing on Thread or secondary pages', (
      WidgetTester tester,
    ) async {
      _setViewport(tester, const Size(390, 844));
      await _pumpSignedInWaitingThread(
        tester,
        approvals: const <Approval>[],
        rules: () => const <Map<String, Object?>>[],
      );

      // Right-edge swipe on the Thread opens the Modules panel, not Navigation.
      await tester.dragFrom(const Offset(389, 400), const Offset(-250, 0));
      await tester.pumpAndSettle();
      expect(find.text('Settings'), findsNothing);
      expect(find.text('Modules'), findsOneWidget);
      await tester.tapAt(const Offset(40, 400));
      await tester.pumpAndSettle();
      expect(find.byTooltip('Navigation'), findsOneWidget);

      // Right-edge swipe on a secondary page (Settings) does not pop it.
      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Settings'));
      await tester.pumpAndSettle();
      expect(find.byType(HealthCheckScreen), findsOneWidget);

      await tester.dragFrom(const Offset(389, 400), const Offset(-250, 0));
      await tester.pumpAndSettle();
      expect(find.byType(HealthCheckScreen), findsOneWidget);
    });
  });

  testWidgets(
    'desktop Chat composer has no language button and Settings Dictation language reaches Dictation and Voice mode at 1280x800',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(1280, 800));
      final _MemorySessionStorage storage = _MemorySessionStorage();
      final _FakeWebSocketChannel thread = _FakeWebSocketChannel();
      final List<Object?> voiceCommands = <Object?>[];

      await tester.pumpWidget(
        MaterialApp(
          home: ThreadScreen(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            sessionToken: 'test-token',
            dictationStorage: (storage: storage, key: 'dictation-test'),
            voiceAudio: _FakeVoiceAudio(),
            httpClient: MockClient(
              (http.Request request) async => switch (request.url.path) {
                '/voice/status' => http.Response(
                  '{"dictation":true,"conversation":true}',
                  200,
                ),
                '/health' => http.Response(
                  '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                  200,
                ),
                _ => http.Response('{}', 404),
              },
            ),
            webSocketChannelFactory: (Uri uri) => uri.path == '/voice'
                ? _FakeWebSocketChannel(receiveRaw: voiceCommands.add)
                : thread,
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

      expect(find.byTooltip('Speech language'), findsNothing);

      await tester.tap(find.bySemanticsLabel('Settings'));
      await tester.pumpAndSettle();
      expect(find.text('Dictation language'), findsOneWidget);
      expect(find.text('Automatic'), findsOneWidget);

      await tester.tap(find.text('Automatic'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Italiano').last);
      await tester.pumpAndSettle();
      expect(storage.values['dictation-test-language'], 'it');

      await tester.tap(find.bySemanticsLabel(kDefaultMainAgentName));
      await tester.pumpAndSettle();

      await tester.tap(find.byTooltip('Dictate'));
      await tester.pump();
      expect(jsonDecode(voiceCommands.last! as String), <String, Object?>{
        'type': 'start',
        'token': 'test-token',
        'language': 'it',
        'mode': 'dictation',
      });
      await tester.tap(find.byTooltip('Cancel dictation'));
      await tester.pumpAndSettle();

      await tester.tap(find.byTooltip('Start voice mode'));
      await tester.pump();
      expect(jsonDecode(voiceCommands.last! as String), <String, Object?>{
        'type': 'start',
        'token': 'test-token',
        'language': 'it',
        'mode': 'voice',
      });
    },
  );

  testWidgets(
    'phone Settings Dictation language persists per Profile, reaches Dictation, and falls back to Automatic at 390x844',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      final _MemorySessionStorage storage = _MemorySessionStorage()
        ..values['dictation-test-language'] = 'unknown-code';
      final List<Object?> voiceCommands = <Object?>[];

      Future<void> pumpPhoneThread() async {
        final _FakeWebSocketChannel thread = _FakeWebSocketChannel();
        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              dictationStorage: (storage: storage, key: 'dictation-test'),
              voiceAudio: _FakeVoiceAudio(),
              httpClient: MockClient(
                (http.Request request) async => switch (request.url.path) {
                  '/voice/status' => http.Response(
                    '{"dictation":true,"conversation":true}',
                    200,
                  ),
                  '/health' => http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  ),
                  _ => http.Response('{}', 404),
                },
              ),
              webSocketChannelFactory: (Uri uri) => uri.path == '/voice'
                  ? _FakeWebSocketChannel(receiveRaw: voiceCommands.add)
                  : thread,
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
      }

      await pumpPhoneThread();
      expect(find.byTooltip('Speech language'), findsNothing);

      // Unknown stored value falls back to Automatic.
      await tester.tap(find.byTooltip('Dictate'));
      await tester.pump();
      expect(jsonDecode(voiceCommands.last! as String), <String, Object?>{
        'type': 'start',
        'token': 'test-token',
        'language': 'auto',
        'mode': 'dictation',
      });
      await tester.tap(find.byTooltip('Cancel dictation'));
      await tester.pumpAndSettle();

      // Open Settings via the Navigation sheet and choose English.
      await tester.tap(find.byTooltip('Navigation'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Settings'));
      await tester.pumpAndSettle();
      expect(find.text('Dictation language'), findsOneWidget);
      expect(find.text('Automatic'), findsOneWidget);

      await tester.tap(find.text('Automatic'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('English').last);
      await tester.pumpAndSettle();
      expect(storage.values['dictation-test-language'], 'en');

      await tester.tap(find.byTooltip('Back'));
      await tester.pumpAndSettle();

      // Re-mount ThreadScreen with the same storage: choice is kept.
      await pumpPhoneThread();
      await tester.tap(find.byTooltip('Dictate'));
      await tester.pump();
      expect(jsonDecode(voiceCommands.last! as String), <String, Object?>{
        'type': 'start',
        'token': 'test-token',
        'language': 'en',
        'mode': 'dictation',
      });
    },
  );

  group('iPhone Modules panel', () {
    Future<_FakeWebSocketChannel> pumpModulesThread(
      WidgetTester tester, {
      required Size size,
      bool shoppingListAvailable = true,
      int shoppingListStatus = 200,
    }) async {
      _setViewport(tester, size);
      final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
      await tester.pumpWidget(
        MaterialApp(
          home: ThreadScreen(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            sessionToken: 'test-token',
            httpClient: MockClient((http.Request request) async {
              if (request.url.path == '/auth/shopping-list') {
                return shoppingListAvailable && shoppingListStatus == 200
                    ? http.Response(
                        jsonEncode(<String, Object?>{
                          'enabled': true,
                          'access': 'edit',
                          'pinned': false,
                          'items': <Object?>[],
                        }),
                        200,
                      )
                    : http.Response(
                        '{"error":"unavailable"}',
                        shoppingListStatus == 200 ? 404 : shoppingListStatus,
                      );
              }
              return switch (request.url.path) {
                '/health' => http.Response(
                  '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                  200,
                ),
                _ => http.Response('{}', 404),
              };
            }),
            webSocketChannelFactory: (Uri _) => channel,
          ),
        ),
      );
      await tester.pump();
      channel.sendFromServer(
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
      return channel;
    }

    testWidgets(
      'right-edge swipe opens Modules panel, Shopping List card opens stacked page, and closing gestures work at 390x844',
      (WidgetTester tester) async {
        await pumpModulesThread(tester, size: const Size(390, 844));

        // Swipe in from right edge to open Modules panel.
        await tester.dragFrom(const Offset(389, 400), const Offset(-250, 0));
        await tester.pumpAndSettle();
        expect(find.text('Modules'), findsOneWidget);
        final Finder shoppingCard = find.text('Shopping List').last;
        expect(shoppingCard, findsOneWidget);
        expect(find.bySemanticsLabel('Shopping List'), findsAtLeastNWidgets(1));

        // Tap outside closes the panel.
        await tester.tapAt(const Offset(30, 400));
        await tester.pumpAndSettle();
        expect(find.text('Modules'), findsNothing);

        // Swipe right closes the panel.
        await tester.dragFrom(const Offset(389, 400), const Offset(-250, 0));
        await tester.pumpAndSettle();
        expect(find.text('Modules'), findsOneWidget);
        await tester.dragFrom(const Offset(250, 400), const Offset(200, 0));
        await tester.pumpAndSettle();
        expect(find.text('Modules'), findsNothing);

        // System back closes the panel.
        await tester.dragFrom(const Offset(389, 400), const Offset(-250, 0));
        await tester.pumpAndSettle();
        expect(find.text('Modules'), findsOneWidget);
        await tester.binding.handlePopRoute();
        await tester.pumpAndSettle();
        expect(find.text('Modules'), findsNothing);

        // Tapping the Shopping List card closes the panel and opens ShoppingListScreen.
        await tester.dragFrom(const Offset(389, 400), const Offset(-250, 0));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Shopping List').last);
        await tester.pumpAndSettle();
        expect(find.byType(ShoppingListScreen), findsOneWidget);

        // Left-edge back swipe returns to the Thread.
        await tester.dragFrom(const Offset(1, 300), const Offset(300, 0));
        await tester.pumpAndSettle();
        expect(find.byType(ShoppingListScreen), findsNothing);
        expect(find.byTooltip('Navigation'), findsOneWidget);
      },
    );

    testWidgets(
      'Navigation drawer Modules entry opens the same panel, and reduced motion shows it cleanly',
      (WidgetTester tester) async {
        tester.platformDispatcher.accessibilityFeaturesTestValue =
            const FakeAccessibilityFeatures(disableAnimations: true);
        addTearDown(
          tester.platformDispatcher.clearAccessibilityFeaturesTestValue,
        );
        await pumpModulesThread(tester, size: const Size(390, 844));

        await tester.tap(find.byTooltip('Navigation'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Modules'));
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 300));
        expect(tester.getTopRight(find.byType(Drawer).last).dx, 390);
        await tester.pumpAndSettle();
        expect(find.text('Modules'), findsOneWidget);
        expect(find.text('Shopping List'), findsAtLeastNWidgets(1));
      },
    );

    testWidgets(
      'Modules panel shows empty state when Profile has no Module access at 390x844',
      (WidgetTester tester) async {
        await pumpModulesThread(
          tester,
          size: const Size(390, 844),
          shoppingListAvailable: false,
          shoppingListStatus: 403,
        );

        await tester.dragFrom(const Offset(389, 400), const Offset(-250, 0));
        await tester.pumpAndSettle();
        expect(find.text('Modules'), findsOneWidget);
        expect(find.text('No Modules available'), findsOneWidget);
      },
    );

    testWidgets('Desktop layout at 1280x800 shows no Modules panel', (
      WidgetTester tester,
    ) async {
      await pumpModulesThread(tester, size: const Size(1280, 800));

      await tester.dragFrom(const Offset(1279, 400), const Offset(-250, 0));
      await tester.pumpAndSettle();
      expect(find.text('No Modules available'), findsNothing);
      expect(find.byType(Drawer), findsNothing);
    });
  });

  testWidgets(
    'phone Chat composer is opaque on Web and delegates iOS Web selection to avoid duplicate ranges at 390x844',
    (WidgetTester tester) async {
      _setViewport(tester, const Size(390, 844));
      final _FakeWebSocketChannel channel = _FakeWebSocketChannel();
      await tester.pumpWidget(
        MaterialApp(
          theme: alfredTheme(Brightness.light)
              .copyWith(platform: TargetPlatform.iOS),
          home: ThreadScreen(
            daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
            webOverrideForTest: true,
            webSocketChannelFactory: (Uri _) => channel,
          ),
        ),
      );
      await tester.pump();
      channel.sendFromServer(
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

      final FloatingSurface composerSurface = tester.widget<FloatingSurface>(
        find.ancestor(
          of: find.byType(TextField),
          matching: find.byType(FloatingSurface),
        ),
      );
      expect(composerSurface.webOpacity, 1.0);

      final TextField field = tester.widget<TextField>(find.byType(TextField));
      expect(field.selectionControls, isNotNull);
      expect(field.contextMenuBuilder, isNotNull);
      final TextSelectionTheme selectionTheme = tester
          .widget<TextSelectionTheme>(
            find
                .ancestor(
                  of: find.byType(TextField),
                  matching: find.byType(TextSelectionTheme),
                )
                .first,
          );
      expect(selectionTheme.data.selectionColor, Colors.transparent);
    },
  );
}
