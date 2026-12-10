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

/// A fake daemon keeping two Attachments.
class _FakeDaemon {
  final List<Map<String, Object?>> attachments = <Map<String, Object?>>[
    <String, Object?>{
      'id': 'att_receipt0001',
      'name': 'receipt.jpg',
      'kind': 'photo',
      'mediaType': 'image/jpeg',
      'size': 2048,
      'createdAt': '2026-03-04T10:00:00.000Z',
      'source': 'person',
      'threadId': 'main',
    },
    <String, Object?>{
      'id': 'att_menu00000002',
      'name': 'menu.png',
      'kind': 'photo',
      'mediaType': 'image/png',
      'size': 3 * 1024 * 1024,
      'createdAt': '2026-03-03T09:00:00.000Z',
      'source': 'person',
    },
  ];
  final List<String> deleted = <String>[];

  http.Response handle(http.Request request) {
    final String path = request.url.path;
    if (path == '/auth/session') {
      return http.Response(
        jsonEncode(<String, Object?>{
          'username': 'fixture-owner',
          'owner': true,
          'passwordChangeRequired': false,
        }),
        200,
      );
    }
    if (path == '/auth/attachments' && request.method == 'GET') {
      return http.Response(
        jsonEncode(<String, Object?>{'attachments': attachments}),
        200,
      );
    }
    if (path.startsWith('/auth/attachments/') && request.method == 'DELETE') {
      final String id = path.split('/').last;
      deleted.add(id);
      attachments.removeWhere((Map<String, Object?> a) => a['id'] == id);
      return http.Response('', 204);
    }
    if (path == '/auth/profiles') return http.Response('[]', 200);
    return http.Response('{}', 404);
  }
}

const Map<String, Size> _viewports = <String, Size>{
  'desktop': Size(1280, 800),
  'iPhone': Size(390, 844),
};

Future<void> _openAttachments(
  WidgetTester tester,
  _FakeDaemon daemon,
  String layout,
) async {
  final Size viewport = _viewports[layout]!;
  tester.view.physicalSize = viewport;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final _Socket socket = _Socket();
  await tester.pumpWidget(
    AlfredApp(
      daemonBaseUri: Uri.parse('https://alfred.example'),
      profileStorage: _Storage(),
      httpClient: MockClient((http.Request r) async => daemon.handle(r)),
      webSocketChannelFactory: (Uri _) => socket,
    ),
  );
  await tester.pump();
  socket.send(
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
  if (layout == 'desktop') {
    await tester.tap(find.text('Settings'));
  } else {
    await tester.tap(find.byTooltip('Navigation'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Settings'));
  }
  await tester.pumpAndSettle();
  await tester.scrollUntilVisible(
    find.text('Attachments'),
    200,
    scrollable: find.byType(Scrollable).last,
  );
  await tester.pumpAndSettle();
  await tester.tap(find.text('Attachments'));
  await tester.pumpAndSettle();
}

void main() {
  for (final String layout in _viewports.keys) {
    testWidgets('Settings lists the Attachments on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _openAttachments(tester, daemon, layout);

      expect(find.text('receipt.jpg'), findsOneWidget);
      expect(find.textContaining('2 KB'), findsOneWidget);
      expect(find.textContaining('4 Mar 2026'), findsOneWidget);
      expect(find.textContaining('Main Thread'), findsOneWidget);
      expect(find.text('menu.png'), findsOneWidget);
      expect(find.textContaining('3.0 MB'), findsOneWidget);
    });

    testWidgets('removing an Attachment asks first, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _openAttachments(tester, daemon, layout);

      await tester.tap(find.byTooltip('Remove receipt.jpg'));
      await tester.pumpAndSettle();
      expect(find.text('Remove receipt.jpg?'), findsOneWidget);

      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(daemon.deleted, isEmpty);
      expect(find.text('receipt.jpg'), findsOneWidget);

      await tester.tap(find.byTooltip('Remove receipt.jpg'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(FilledButton, 'Remove'));
      await tester.pumpAndSettle();
      expect(daemon.deleted, <String>['att_receipt0001']);
      expect(find.text('receipt.jpg'), findsNothing);
      expect(find.text('menu.png'), findsOneWidget);
    });

    testWidgets('an empty store says so on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon()..attachments.clear();
      await _openAttachments(tester, daemon, layout);
      expect(find.text('No attachments yet.'), findsOneWidget);
    });
  }
}
