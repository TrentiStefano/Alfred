import 'dart:async';
import 'dart:convert';

import 'package:alfred_client/a2ui/a2ui_surface_view.dart';
import 'package:alfred_client/theme/theme_spec.dart';
import 'package:alfred_client/thread_screen.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

class _FakeWebSocketSink implements WebSocketSink {
  _FakeWebSocketSink(this._controller);

  final StreamController<Object?> _controller;

  @override
  void add(Object? data) {}

  @override
  void addError(Object error, [StackTrace? stackTrace]) {}

  @override
  Future<void> addStream(Stream<Object?> stream) => stream.drain<void>();

  @override
  Future<void> close([int? closeCode, String? closeReason]) =>
      _controller.close();

  @override
  Future<void> get done => _controller.done;
}

class _FakeWebSocketChannel extends StreamChannelMixin<Object?>
    implements WebSocketChannel {
  final StreamController<Object?> _incoming = StreamController<Object?>();

  @override
  Stream<Object?> get stream => _incoming.stream;

  @override
  WebSocketSink get sink => _FakeWebSocketSink(_incoming);

  @override
  int? get closeCode => null;

  @override
  String? get closeReason => null;

  @override
  String? get protocol => null;

  @override
  Future<void> get ready => Future<void>.value();

  void pushDaemon(Map<String, Object?> frame) {
    _incoming.add(jsonEncode(frame));
  }
}

void main() {
  const Map<String, Object?> sampleSurface = <String, Object?>{
    'surfaceId': 'surf-1',
    'catalogId':
        'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
    'root': 'root-card',
    'dataModel': <String, Object?>{
      'meta': <String, Object?>{'badgeText': 'Live'},
      'heading': 'Daily Plan',
    },
    'components': <Object?>[
      <String, Object?>{
        'id': 'root-card',
        'component': 'Card',
        'title': 'Daily Plan',
        'child': 'col',
      },
      <String, Object?>{
        'id': 'col',
        'component': 'Column',
        'children': <String>['row', 'md'],
        'gap': 8,
      },
      <String, Object?>{
        'id': 'row',
        'component': 'Row',
        'children': <String>['badge', 'btn'],
        'gap': 8,
      },
      <String, Object?>{
        'id': 'badge',
        'component': 'Badge',
        'text': <String, Object?>{'path': 'meta.badgeText'},
        'tone': 'accent',
      },
      <String, Object?>{
        'id': 'btn',
        'component': 'Button',
        'label': 'Refresh',
        'primary': true,
        'action': <String, Object?>{'name': 'refresh'},
      },
      <String, Object?>{
        'id': 'md',
        'component': 'Markdown',
        'text': '**Everything** is ready.',
      },
    ],
  };

  for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
    testWidgets(
      'renders general A2UI Surface inline with AlfredTokens at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        tester.view.physicalSize = size;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetPhysicalSize);

        final msg = ThreadMessage.fromJsonObject(<String, Object?>{
          'id': 'msg-1',
          'role': 'agent',
          'text': '',
          'status': 'complete',
          'surface': sampleSurface,
          'createdAt': '2026-12-16T12:00:00.000Z',
        });
        expect(msg.surface, isNotNull);

        final customTheme = ThemeSpec(
          id: 'custom-test',
          name: 'Custom Test',
          variant: 'dark',
          rawColors: const <String, dynamic>{'accent': '#ff6600'},
        ).toThemeData();

        await tester.pumpWidget(
          MaterialApp(
            theme: customTheme,
            home: Scaffold(
              body: SingleChildScrollView(
                child: A2uiSurfaceView(surface: msg.surface!),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        expect(find.text('Daily Plan'), findsOneWidget);
        expect(find.text('Live'), findsOneWidget);
        expect(find.text('Refresh'), findsOneWidget);
        expect(find.textContaining('Everything is ready.'), findsOneWidget);
      },
    );
  }

  testWidgets('ThreadScreen receives DeltaSurfaceEvent and renders inline', (
    WidgetTester tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);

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

    channel.pushDaemon(<String, Object?>{
      'type': 'snapshot',
      'protocolVersion': 1,
      'seq': 0,
      'thread': <String, Object?>{
        'id': 'main',
        'agentName': 'Alfred',
        'status': 'idle',
        'messages': <Object?>[],
      },
    });
    await tester.pumpAndSettle();

    channel.pushDaemon(<String, Object?>{
      'type': 'delta',
      'protocolVersion': 1,
      'threadId': 'main',
      'seq': 1,
      'event': <String, Object?>{
        'kind': 'surface',
        'messageId': 'msg-surface-1',
        'surface': sampleSurface,
        'createdAt': '2026-12-16T12:00:00.000Z',
      },
    });
    await tester.pumpAndSettle();

    expect(find.byType(A2uiSurfaceView), findsOneWidget);
    expect(find.text('Daily Plan'), findsOneWidget);
    expect(find.text('Live'), findsOneWidget);
  });
}
