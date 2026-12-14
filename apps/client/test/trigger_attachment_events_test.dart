import 'dart:async';
import 'dart:convert';

import 'package:alfred_client/app.dart';
import 'package:alfred_client/profile_client.dart';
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

Map<String, Object?> _attachmentTrigger({
  String filter = 'photos',
  bool paused = false,
  String? pausedReason,
}) => <String, Object?>{
  'id': 'trigger-1',
  'name': 'File my bills',
  'agentId': 'main',
  'agentName': 'Alfred',
  'instructions': 'File it.',
  'alfredEvent': <String, Object?>{
    'key': 'new_attachment',
    'filter': filter,
    'label': 'New Attachment ($filter)',
  },
  'paused': paused,
  'pausedReason': ?pausedReason,
  'threadId': 'trigger:trigger-1',
  'nextRunAt': null,
  'lastRun': null,
  'createdAt': '2026-12-01T08:00:00.000Z',
  'updatedAt': '2026-12-01T08:00:00.000Z',
};

class _FakeDaemon {
  List<Map<String, Object?>> triggers = <Map<String, Object?>>[];
  final List<Map<String, Object?>> created = <Map<String, Object?>>[];
  bool atLimit = false;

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
    if (path == '/auth/triggers' && request.method == 'GET') {
      return json(<String, Object?>{'triggers': triggers});
    }
    if (path == '/auth/triggers' && request.method == 'POST') {
      if (atLimit) {
        return json(<String, Object?>{
          'error': 'trigger_limit',
          'message': 'You can have at most 50 Triggers.',
        }, 409);
      }
      final Map<String, Object?> body =
          jsonDecode(request.body) as Map<String, Object?>;
      created.add(body);
      final Map<String, Object?> alfred =
          body['alfredEvent']! as Map<String, Object?>;
      final Map<String, Object?> made = _attachmentTrigger(
        filter: alfred['filter']! as String,
      );
      triggers.add(made);
      return json(made, 201);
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

Future<List<_Socket>> _open(
  WidgetTester tester,
  _FakeDaemon daemon,
  String layout,
) async {
  tester.view.physicalSize = _viewports[layout]!;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final List<_Socket> sockets = <_Socket>[];
  await tester.pumpWidget(
    AlfredApp(
      daemonBaseUri: Uri.parse('https://alfred.example'),
      profileStorage: _Storage(),
      httpClient: MockClient((http.Request r) async => daemon.handle(r)),
      webSocketChannelFactory: (Uri _) {
        final _Socket socket = _Socket();
        sockets.add(socket);
        return socket;
      },
    ),
  );
  await tester.pump();
  sockets.last.send(
    const DaemonSnapshotMessage(
      protocolVersion: 1,
      seq: 0,
      thread: _mainThread,
    ),
  );
  await tester.pumpAndSettle();
  if (layout != 'desktop') {
    await tester.tap(find.byTooltip('Navigation'));
    await tester.pumpAndSettle();
  }
  await tester.tap(find.text('Triggers'));
  await tester.pumpAndSettle();
  return sockets;
}

Future<void> _fillBasics(WidgetTester tester) async {
  await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
  await tester.pumpAndSettle();
  await tester.enterText(
    find.byKey(const ValueKey<String>('trigger-name')),
    'File my bills',
  );
  await tester.tap(find.byKey(const ValueKey<String>('trigger-agent')));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Alfred').last);
  await tester.pumpAndSettle();
  await tester.enterText(
    find.byKey(const ValueKey<String>('trigger-instructions')),
    'File it.',
  );
  await tester.tap(find.text('New Attachment'));
  await tester.pumpAndSettle();
}

void main() {
  for (final String layout in _viewports.keys) {
    testWidgets(
      'the form adds a New Attachment Trigger for photos, on $layout',
      (WidgetTester tester) async {
        final _FakeDaemon daemon = _FakeDaemon();
        await _open(tester, daemon, layout);
        await _fillBasics(tester);

        expect(
          find.byKey(const ValueKey<String>('trigger-time')),
          findsNothing,
        );
        await tester.ensureVisible(
          find.byKey(const ValueKey<String>('trigger-attachment-type')),
        );
        await tester.pumpAndSettle();
        await tester.tap(
          find.byKey(const ValueKey<String>('trigger-attachment-type')),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('Photos').last);
        await tester.pumpAndSettle();
        await tester.ensureVisible(
          find.byKey(const ValueKey<String>('trigger-save')),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
        await tester.pumpAndSettle();

        expect(daemon.created.single, <String, Object?>{
          'name': 'File my bills',
          'agentId': 'main',
          'instructions': 'File it.',
          'alfredEvent': <String, Object?>{
            'key': 'new_attachment',
            'filter': 'photos',
          },
          'notify': 'always',
          'showContent': false,
        });
        expect(find.text('Add Trigger'), findsNothing);
        expect(find.textContaining('New Attachment (photos)'), findsOneWidget);
      },
    );

    testWidgets('the type filter defaults to any, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _fillBasics(tester);
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      final Map<String, Object?> alfred =
          daemon.created.single['alfredEvent']! as Map<String, Object?>;
      expect(alfred['filter'], 'any');
    });

    testWidgets('a full Profile is told so in plain words, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon()..atLimit = true;
      await _open(tester, daemon, layout);
      await _fillBasics(tester);
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      expect(find.textContaining('limit of 50 Triggers'), findsOneWidget);
    });

    testWidgets('the list shows why a Trigger paused itself, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[
        _attachmentTrigger(
          paused: true,
          pausedReason:
              'It ran more than 12 times in one hour, so it was paused.',
        ),
      ];
      final List<_Socket> sockets = await _open(tester, daemon, layout);

      expect(find.textContaining('New Attachment (photos)'), findsOneWidget);
      expect(find.textContaining('Next: paused'), findsOneWidget);
      expect(
        find.textContaining('more than 12 times in one hour'),
        findsOneWidget,
      );

      await tester.tap(find.text('File my bills'));
      await tester.pump();
      sockets.last.send(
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
      expect(
        find.textContaining('(paused: It ran more than 12 times'),
        findsOneWidget,
      );
    });
  }
}
