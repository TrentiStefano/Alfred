import 'dart:async';
import 'dart:convert';

import 'package:alfred_client/app.dart';
import 'package:alfred_client/profile_client.dart';
import 'package:alfred_client/triggers.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter/services.dart';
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
  void addError(Object error, [StackTrace? stackTrace]) =>
      _inner.addError(error, stackTrace);

  @override
  Future<void> addStream(Stream<Object?> stream) => _inner.addStream(stream);

  @override
  Future<void> close([int? closeCode, String? closeReason]) => _inner.close();

  @override
  Future<void> get done => _inner.done;
}

class _Socket extends StreamChannelMixin<Object?> implements WebSocketChannel {
  _Socket() : _controller = StreamChannelController<Object?>(sync: true);

  final StreamChannelController<Object?> _controller;

  void send(DaemonMessage message) =>
      _controller.local.sink.add(jsonEncode(message.toJson()));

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
}

class _Storage implements ProfileSessionStorage {
  @override
  Future<String?> read(String key) async => 'session-token';

  @override
  Future<void> write(String key, String? token) async {}
}

const String _firstToken = 'f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1';
const String _secondToken = 'a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2';
const String _address = 'https://alfred.example/hooks/triggers/trigger-1';

const Map<String, Object?> _catalog = <String, Object?>{
  'connectors': <Object?>[
    <String, Object?>{
      'connectorId': 'paperless',
      'connectorName': 'Paperless',
      'events': <Object?>[
        <String, Object?>{'key': 'new-document', 'name': 'New document'},
        <String, Object?>{
          'key': 'document-tagged',
          'name': 'Document tagged X',
          'parameter': <String, Object?>{'label': 'Tag name'},
        },
      ],
    },
  ],
};

/// A fake daemon that serves webhook Triggers and shows each token once.
class _FakeDaemon {
  List<Map<String, Object?>> triggers = <Map<String, Object?>>[];
  final List<Map<String, Object?>> created = <Map<String, Object?>>[];
  int regenerated = 0;

  Map<String, Object?> webhookTrigger({String? token}) => <String, Object?>{
    'id': 'trigger-1',
    'name': 'Inbox watch',
    'agentId': 'main',
    'agentName': 'Alfred',
    'instructions': 'File it.',
    'webhook': <String, Object?>{'path': '/hooks/triggers/trigger-1'},
    'threadId': 'trigger:trigger-1',
    'nextRunAt': null,
    'lastRun': null,
    'createdAt': '2026-12-01T08:00:00.000Z',
    'updatedAt': '2026-12-01T08:00:00.000Z',
    'webhookToken': ?token,
  };

  http.Response handle(http.Request request) {
    final String path = request.url.path;
    http.Response json(Object? body, [int status = 200]) =>
        http.Response(jsonEncode(body), status);
    if (path == '/auth/session') {
      return json(<String, Object?>{
        'username': 'fixture-member',
        'owner': false,
        'passwordChangeRequired': false,
      });
    }
    if (path == '/auth/agents') {
      return json(<String, Object?>{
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
        ],
      });
    }
    if (path == '/auth/trigger-events') return json(_catalog);
    if (path == '/auth/triggers' && request.method == 'GET') {
      return json(<String, Object?>{'triggers': triggers});
    }
    if (path == '/auth/triggers' && request.method == 'POST') {
      final Map<String, Object?> body =
          jsonDecode(request.body) as Map<String, Object?>;
      created.add(body);
      triggers = <Map<String, Object?>>[webhookTrigger()];
      return json(webhookTrigger(token: _firstToken), 201);
    }
    if (path == '/auth/triggers/trigger-1/webhook-token') {
      regenerated += 1;
      return json(webhookTrigger(token: _secondToken));
    }
    if (path == '/auth/triggers/trigger-1/runs') {
      return json(<String, Object?>{'runs': <Object?>[]});
    }
    return http.Response('{}', 404);
  }
}

const Map<String, Size> _viewports = <String, Size>{
  'desktop': Size(1280, 800),
  'iPhone': Size(390, 844),
};

const ThreadSnapshot _mainThread = ThreadSnapshot(
  id: kDefaultMainThreadId,
  agentName: kDefaultMainAgentName,
  status: ThreadStatus.idle,
  messages: <ThreadMessage>[],
);

class _Harness {
  final List<_Socket> sockets = <_Socket>[];
  _Socket get socket => sockets.last;
}

Future<_Harness> _open(
  WidgetTester tester,
  _FakeDaemon daemon,
  String layout,
) async {
  tester.view.physicalSize = _viewports[layout]!;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final _Harness harness = _Harness();
  await tester.pumpWidget(
    AlfredApp(
      daemonBaseUri: Uri.parse('https://alfred.example'),
      profileStorage: _Storage(),
      httpClient: MockClient((http.Request r) async => daemon.handle(r)),
      webSocketChannelFactory: (Uri _) {
        final _Socket socket = _Socket();
        harness.sockets.add(socket);
        return socket;
      },
    ),
  );
  await tester.pump();
  harness.socket.send(
    const DaemonSnapshotMessage(
      protocolVersion: 1,
      seq: 0,
      thread: _mainThread,
    ),
  );
  await tester.pumpAndSettle();
  return harness;
}

Future<void> _openTriggers(WidgetTester tester, String layout) async {
  if (layout != 'desktop') {
    await tester.tap(find.byTooltip('Navigation'));
    await tester.pumpAndSettle();
  }
  await tester.tap(find.text('Triggers'));
  await tester.pumpAndSettle();
}

Future<void> _fillBasics(WidgetTester tester) async {
  await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
  await tester.pumpAndSettle();
  await tester.enterText(
    find.byKey(const ValueKey<String>('trigger-name')),
    'Inbox watch',
  );
  await tester.tap(find.byKey(const ValueKey<String>('trigger-agent')));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Alfred').last);
  await tester.pumpAndSettle();
  await tester.enterText(
    find.byKey(const ValueKey<String>('trigger-instructions')),
    'File it.',
  );
}

void main() {
  for (final String layout in _viewports.keys) {
    testWidgets('the form adds a webhook Trigger and shows its token once, '
        'on $layout', (WidgetTester tester) async {
      final List<String> copied = <String>[];
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (MethodCall call) async {
          if (call.method == 'Clipboard.setData') {
            copied.add(
              (call.arguments as Map<Object?, Object?>)['text']! as String,
            );
          }
          return null;
        },
      );
      addTearDown(
        () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          SystemChannels.platform,
          null,
        ),
      );
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _fillBasics(tester);
      await tester.tap(find.text('Webhook'));
      await tester.pumpAndSettle();

      expect(find.byKey(const ValueKey<String>('trigger-time')), findsNothing);
      expect(
        find.byKey(const ValueKey<String>('trigger-webhook-note')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      expect(daemon.created.single, <String, Object?>{
        'name': 'Inbox watch',
        'agentId': 'main',
        'instructions': 'File it.',
        'webhook': <String, Object?>{},
        'notify': 'always',
        'showContent': false,
      });
      expect(
        find.byKey(const ValueKey<String>('webhook-token-dialog')),
        findsOneWidget,
      );
      expect(
        tester
            .widget<SelectableText>(
              find.byKey(const ValueKey<String>('webhook-url')),
            )
            .data,
        _address,
      );
      expect(find.text(_firstToken), findsOneWidget);
      await tester.tap(
        find.byKey(const ValueKey<String>('webhook-copy-token')),
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey<String>('webhook-copy-url')));
      await tester.pump();
      expect(copied, <String>[_firstToken, _address]);

      await tester.tap(
        find.byKey(const ValueKey<String>('webhook-token-done')),
      );
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey<String>('webhook-token-dialog')),
        findsNothing,
      );
      expect(find.text('Add Trigger'), findsNothing);
      // The list shows the Trigger by its source, and never the token.
      expect(find.textContaining('when its webhook is called'), findsOneWidget);
      expect(
        find.textContaining('Next: when the webhook is called'),
        findsOneWidget,
      );
      expect(find.text(_firstToken), findsNothing);
    });

    testWidgets('an event that asks for a tag name needs one, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _fillBasics(tester);
      await tester.tap(find.text('Connector event'));
      await tester.pumpAndSettle();
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-connector')),
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-connector')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Paperless').last);
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey<String>('trigger-event-paperless')),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Document tagged X').last);
      await tester.pumpAndSettle();

      // Without a tag name the event is not complete: nothing is sent.
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();
      expect(daemon.created, isEmpty);

      await tester.enterText(
        find.byKey(const ValueKey<String>('trigger-event-parameter')),
        'to-review',
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();
      expect(daemon.created.single['event'], <String, Object?>{
        'connectorId': 'paperless',
        'key': 'document-tagged',
        'intervalMinutes': 15,
        'parameter': 'to-review',
      });
    });

    testWidgets('a new token is made from the Thread header, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.webhookTrigger()];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await tester.tap(find.text('Inbox watch'));
      await tester.pump();
      harness.socket.send(
        const DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 1,
          thread: ThreadSnapshot(
            id: 'trigger:trigger-1',
            agentName: 'Alfred',
            agentId: 'main',
            kind: ThreadKind.trigger,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[],
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(
        find.byKey(const ValueKey<String>('trigger-regenerate-token')),
      );
      await tester.pumpAndSettle();
      expect(daemon.regenerated, 0);
      await tester.tap(
        find.byKey(const ValueKey<String>('trigger-regenerate-confirm')),
      );
      await tester.pumpAndSettle();

      expect(daemon.regenerated, 1);
      expect(find.text('New webhook token'), findsOneWidget);
      expect(find.text(_secondToken), findsOneWidget);
      await tester.tap(
        find.byKey(const ValueKey<String>('webhook-token-done')),
      );
      await tester.pumpAndSettle();
      expect(find.text(_secondToken), findsNothing);
    });
  }

  test('a webhook Trigger reads without a token, and a source is needed', () {
    final Map<String, Object?> base = <String, Object?>{
      'id': 't',
      'name': 'N',
      'agentId': 'main',
      'agentName': 'Alfred',
      'instructions': 'x',
      'threadId': 'trigger:t',
      'createdAt': '2026-12-01T08:00:00.000Z',
      'updatedAt': '2026-12-01T08:00:00.000Z',
    };
    final Trigger trigger = Trigger.fromJson(<String, Object?>{
      ...base,
      'webhook': <String, Object?>{'path': '/hooks/triggers/t'},
    });
    expect(trigger.isWebhook, isTrue);
    expect(trigger.webhookToken, isNull);
    expect(() => Trigger.fromJson(base), throwsFormatException);
  });
}
