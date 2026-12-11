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

/// A fake daemon serving the Owner's (or a member's) Connectors page.
class _FakeDaemon {
  _FakeDaemon({this.owner = true});

  final bool owner;
  String? configError;
  String status = 'token_rejected';
  final List<String> connectorRequests = <String>[];

  List<Map<String, Object?>> get connectors => <Map<String, Object?>>[
    <String, Object?>{
      'id': 'searxng',
      'name': 'SearXNG',
      'status': 'connected',
      'builtIn': true,
      'toolCount': 1,
      'unclassifiedCount': 0,
      'hasSecret': false,
      'profiles': <String>[],
    },
    <String, Object?>{
      'id': 'archive',
      'name': 'Example archive',
      'url': 'http://archive.example.invalid/mcp',
      'status': status,
      'builtIn': false,
      'toolCount': 12,
      'unclassifiedCount': 5,
      'hasSecret': true,
      'profiles': <String>[],
    },
  ];

  http.Response handle(http.Request request) {
    final String path = request.url.path;
    if (path == '/auth/session') {
      return http.Response(
        jsonEncode(<String, Object?>{
          'username': owner ? 'fixture-owner' : 'fixture-member',
          'owner': owner,
          'passwordChangeRequired': false,
        }),
        200,
      );
    }
    if (path == '/auth/connectors') {
      connectorRequests.add(path);
      return http.Response(
        jsonEncode(<String, Object?>{
          'connectors': connectors,
          'configError': configError,
        }),
        200,
      );
    }
    if (path == '/auth/permissions') {
      return http.Response(
        jsonEncode(<String, Object?>{
          'tools': <Object?>[],
          'regrantNotice': false,
        }),
        200,
      );
    }
    if (path == '/auth/profiles') return http.Response('[]', 200);
    return http.Response('{}', 404);
  }
}

const Map<String, Size> _viewports = <String, Size>{
  'desktop': Size(1280, 800),
  'iPhone': Size(390, 844),
};

Future<void> _openSettings(
  WidgetTester tester,
  _FakeDaemon daemon,
  String layout,
) async {
  tester.view.physicalSize = _viewports[layout]!;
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
}

Future<void> _openConnectors(
  WidgetTester tester,
  _FakeDaemon daemon,
  String layout,
) async {
  await _openSettings(tester, daemon, layout);
  await tester.scrollUntilVisible(
    find.text('Connectors'),
    200,
    scrollable: find.byType(Scrollable).last,
  );
  await tester.pumpAndSettle();
  await tester.tap(find.text('Connectors'));
  await tester.pumpAndSettle();
}

void main() {
  for (final String layout in _viewports.keys) {
    testWidgets(
      'Settings lists the Connectors with status and counts on $layout',
      (WidgetTester tester) async {
        await _openConnectors(tester, _FakeDaemon(), layout);

        expect(find.text('SearXNG'), findsOneWidget);
        expect(find.text('Built in'), findsOneWidget);
        expect(find.text('Connected'), findsOneWidget);
        expect(find.text('Example archive'), findsOneWidget);
        expect(find.text('Token rejected'), findsOneWidget);
        expect(find.text('http://archive.example.invalid/mcp'), findsOneWidget);
        expect(find.text('12 Tools, 5 unclassified'), findsOneWidget);
        expect(
          find.byKey(const ValueKey<String>('connectors-config-error')),
          findsNothing,
        );
        // The built-in row can't be edited or sent to Permissions.
        expect(find.text('Open Permissions'), findsOneWidget);
      },
    );

    testWidgets('a Connector that is down shows as Unavailable on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon()..status = 'unreachable';
      await _openConnectors(tester, daemon, layout);

      expect(find.text('Unavailable'), findsOneWidget);
      expect(find.text('Token rejected'), findsNothing);
    });

    testWidgets('an invalid connectors.yaml is reported on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon()
        ..configError = 'connectors.0.id: Use lowercase letters.';
      await _openConnectors(tester, daemon, layout);

      expect(find.text('connectors.yaml was not applied'), findsOneWidget);
      expect(find.textContaining('Use lowercase letters.'), findsOneWidget);
      expect(find.text('Example archive'), findsOneWidget);
    });

    testWidgets('the link opens the Permissions page on $layout', (
      WidgetTester tester,
    ) async {
      await _openConnectors(tester, _FakeDaemon(), layout);

      await tester.tap(find.text('Open Permissions'));
      await tester.pumpAndSettle();
      expect(find.text('Connectors'), findsNothing);
      expect(
        find.byKey(const ValueKey<String>('permissions-session-token')),
        findsOneWidget,
      );
    });

    testWidgets('a member does not see Connectors in Settings on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon(owner: false);
      await _openSettings(tester, daemon, layout);

      expect(find.text('Permissions'), findsOneWidget);
      expect(find.text('Connectors'), findsNothing);
      expect(daemon.connectorRequests, isEmpty);
    });
  }
}
