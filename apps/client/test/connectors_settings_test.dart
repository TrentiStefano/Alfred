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
  final List<String> connectorRequests = <String>[];

  /// Every add, edit, remove and test the app sent.
  final List<Map<String, Object?>> changes = <Map<String, Object?>>[];

  /// How the next test connection ends.
  String testResult = 'ok';

  /// The `{error}` code the next save answers with, if any.
  String? saveError;

  List<Map<String, Object?>> connectors = <Map<String, Object?>>[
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
      'status': 'token_rejected',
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
    if (path == '/auth/connectors' && request.method == 'GET') {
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
    if (path == '/auth/profiles') {
      return http.Response(
        jsonEncode(<Object?>[
          <String, Object?>{
            'username': 'fixture-owner',
            'owner': true,
            'passwordChangeRequired': false,
          },
          <String, Object?>{
            'username': 'example-member',
            'owner': false,
            'passwordChangeRequired': false,
          },
        ]),
        200,
      );
    }
    if (path == '/auth/connectors/test') {
      changes.add(<String, Object?>{
        'method': request.method,
        'path': path,
        'body': jsonDecode(request.body),
      });
      return http.Response(
        jsonEncode(<String, Object?>{
          'result': testResult,
          'tools': testResult == 'ok'
              ? <String>['search_documents', 'delete_document']
              : <String>[],
          'toolCount': testResult == 'ok' ? 2 : 0,
        }),
        200,
      );
    }
    if (path.startsWith('/auth/connectors/') ||
        (path == '/auth/connectors' && request.method == 'POST')) {
      final Object? body = request.body.isEmpty
          ? null
          : jsonDecode(request.body);
      changes.add(<String, Object?>{
        'method': request.method,
        'path': path,
        'body': body,
      });
      if (saveError != null) {
        return http.Response(
          jsonEncode(<String, Object?>{'error': saveError}),
          409,
        );
      }
      final Map<String, Object?> fields =
          (body as Map<String, Object?>?) ?? <String, Object?>{};
      if (request.method == 'DELETE') {
        final String id = path.split('/').last;
        connectors.removeWhere((Map<String, Object?> c) => c['id'] == id);
        return http.Response(jsonEncode(<String, Object?>{'id': id}), 200);
      }
      final Map<String, Object?> entry;
      if (request.method == 'PUT') {
        final String id = path.split('/').last;
        entry = connectors.firstWhere((Map<String, Object?> c) => c['id'] == id)
          ..addAll(<String, Object?>{
            'name': fields['name'],
            'url': fields['url'],
            'profiles': fields['profiles'],
            if (fields.containsKey('token')) 'hasSecret': true,
          });
      } else {
        entry = <String, Object?>{
          'id': 'new-connector',
          'name': fields['name'],
          'url': fields['url'],
          'status': 'connected',
          'builtIn': false,
          'toolCount': 2,
          'unclassifiedCount': 2,
          'hasSecret': fields.containsKey('token'),
          'profiles': fields['profiles'],
        };
        connectors.add(entry);
      }
      return http.Response(jsonEncode(entry), 200);
    }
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
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.connectors[1]['status'] = 'unreachable';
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

    testWidgets('adds a Connector with a token and a Profile on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _openConnectors(tester, daemon, layout);

      await tester.tap(find.byKey(const ValueKey<String>('connector-add')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey<String>('connector-name')),
        'Example docs',
      );
      await tester.enterText(
        find.byKey(const ValueKey<String>('connector-url')),
        'http://docs.example.invalid/mcp',
      );
      await tester.enterText(
        find.byKey(const ValueKey<String>('connector-token')),
        'example-token-value',
      );
      // The token is a password field.
      final TextField token = tester.widget<TextField>(
        find.byKey(const ValueKey<String>('connector-token')),
      );
      expect(token.obscureText, isTrue);
      // Only the Owner uses a new Connector until a Profile is chosen.
      expect(find.text('fixture-owner'), findsNothing);
      await tester.tap(
        find.byKey(const ValueKey<String>('connector-profile-example-member')),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey<String>('connector-save')));
      await tester.pumpAndSettle();

      expect(daemon.changes, hasLength(1));
      expect(daemon.changes.single['method'], 'POST');
      expect(daemon.changes.single['body'], <String, Object?>{
        'name': 'Example docs',
        'url': 'http://docs.example.invalid/mcp',
        'token': 'example-token-value',
        'profiles': <String>['example-member'],
      });
      expect(find.text('Example docs'), findsOneWidget);
      expect(find.text('example-token-value'), findsNothing);
    });

    for (final (String result, String message) in <(String, String)>[
      ('ok', 'Connected. 2 Tools: search_documents, delete_document.'),
      ('unreachable', "Can't reach the server. Check the URL."),
      ('token_rejected', 'The server rejected the token.'),
      ('not_mcp', 'The URL answered, but it is not an MCP server.'),
    ]) {
      testWidgets('Test connection says "$result" plainly on $layout', (
        WidgetTester tester,
      ) async {
        final _FakeDaemon daemon = _FakeDaemon()..testResult = result;
        await _openConnectors(tester, daemon, layout);

        await tester.tap(find.byKey(const ValueKey<String>('connector-add')));
        await tester.pumpAndSettle();
        await tester.enterText(
          find.byKey(const ValueKey<String>('connector-url')),
          'http://docs.example.invalid/mcp',
        );
        await tester.tap(find.byKey(const ValueKey<String>('connector-test')));
        await tester.pumpAndSettle();

        expect(
          tester
              .widget<Text>(
                find.byKey(const ValueKey<String>('connector-test-result')),
              )
              .data,
          message,
        );
        expect(daemon.changes.single['path'], '/auth/connectors/test');
        // Testing saves nothing.
        expect(daemon.connectors, hasLength(2));
      });
    }

    testWidgets('edits a Connector and keeps its token unless replaced on '
        '$layout', (WidgetTester tester) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _openConnectors(tester, daemon, layout);

      await tester.tap(
        find.byKey(const ValueKey<String>('connector-edit-archive')),
      );
      await tester.pumpAndSettle();
      expect(find.text('Example archive'), findsWidgets);
      final TextField token = tester.widget<TextField>(
        find.byKey(const ValueKey<String>('connector-token')),
      );
      expect(token.controller?.text ?? '', isEmpty);
      expect(
        find.text('Leave empty to keep the current token'),
        findsOneWidget,
      );
      await tester.enterText(
        find.byKey(const ValueKey<String>('connector-name')),
        'Renamed archive',
      );
      await tester.tap(find.byKey(const ValueKey<String>('connector-save')));
      await tester.pumpAndSettle();

      expect(daemon.changes.single['method'], 'PUT');
      expect(daemon.changes.single['path'], '/auth/connectors/archive');
      final Map<String, Object?> body =
          daemon.changes.single['body']! as Map<String, Object?>;
      expect(body['name'], 'Renamed archive');
      expect(body.containsKey('token'), isFalse);
      expect(find.text('Renamed archive'), findsOneWidget);

      await tester.tap(
        find.byKey(const ValueKey<String>('connector-edit-archive')),
      );
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey<String>('connector-token')),
        'a-replacement-token',
      );
      await tester.tap(find.byKey(const ValueKey<String>('connector-save')));
      await tester.pumpAndSettle();
      expect(
        (daemon.changes.last['body']! as Map<String, Object?>)['token'],
        'a-replacement-token',
      );
    });

    testWidgets('a refused save is explained and keeps the form on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon()..saveError = 'config_invalid';
      await _openConnectors(tester, daemon, layout);

      await tester.tap(find.byKey(const ValueKey<String>('connector-add')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey<String>('connector-name')),
        'Example docs',
      );
      await tester.enterText(
        find.byKey(const ValueKey<String>('connector-url')),
        'http://docs.example.invalid/mcp',
      );
      await tester.tap(find.byKey(const ValueKey<String>('connector-save')));
      await tester.pumpAndSettle();

      expect(
        find.text('connectors.yaml is not valid. Fix the file first.'),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('connector-save')),
        findsOneWidget,
      );
    });

    testWidgets('explains a name already in use on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon()..saveError = 'name_in_use';
      await _openConnectors(tester, daemon, layout);

      await tester.tap(find.byKey(const ValueKey<String>('connector-add')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey<String>('connector-name')),
        'SearXNG',
      );
      await tester.enterText(
        find.byKey(const ValueKey<String>('connector-url')),
        'http://docs.example.invalid/mcp',
      );
      await tester.tap(find.byKey(const ValueKey<String>('connector-save')));
      await tester.pumpAndSettle();

      expect(
        find.text('Another Connector already has this name.'),
        findsOneWidget,
      );
    });

    testWidgets('removes a Connector only after confirmation on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _openConnectors(tester, daemon, layout);

      await tester.tap(
        find.byKey(const ValueKey<String>('connector-remove-archive')),
      );
      await tester.pumpAndSettle();
      expect(find.text('Remove Example archive?'), findsOneWidget);
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(daemon.changes, isEmpty);
      expect(find.text('Example archive'), findsOneWidget);

      await tester.tap(
        find.byKey(const ValueKey<String>('connector-remove-archive')),
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey<String>('connector-remove-confirm')),
      );
      await tester.pumpAndSettle();

      expect(daemon.changes.single['method'], 'DELETE');
      expect(daemon.changes.single['path'], '/auth/connectors/archive');
      expect(find.text('Example archive'), findsNothing);
    });

    testWidgets('the built-in row has no Edit or Remove on $layout', (
      WidgetTester tester,
    ) async {
      await _openConnectors(tester, _FakeDaemon(), layout);

      expect(
        find.byKey(const ValueKey<String>('connector-edit-searxng')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey<String>('connector-remove-searxng')),
        findsNothing,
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
