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
  _FakeWebSocketSink(this._controller, this.sent);

  final StreamController<Object?> _controller;
  final List<Map<String, Object?>> sent;

  @override
  void add(Object? data) {
    if (data is String) {
      final Object? decoded = jsonDecode(data);
      if (decoded is Map<String, Object?>) {
        sent.add(decoded);
      }
    }
  }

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
  final List<Map<String, Object?>> sent = <Map<String, Object?>>[];

  @override
  Stream<Object?> get stream => _incoming.stream;

  @override
  WebSocketSink get sink => _FakeWebSocketSink(_incoming, sent);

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

  const Map<String, Object?> interactiveFormSurface = <String, Object?>{
    'surfaceId': 'surf-form',
    'catalogId':
        'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
    'root': 'form-card',
    'dataModel': <String, Object?>{
      'query': 'apples',
      'urgent': false,
      'notify': true,
      'category': 'groceries',
      'budget': 25.0,
      'dueDate': '2026-12-20',
      'dueTime': '14:30',
    },
    'components': <Object?>[
      <String, Object?>{
        'id': 'form-card',
        'component': 'Card',
        'title': 'Order Filter',
        'child': 'form-col',
      },
      <String, Object?>{
        'id': 'form-col',
        'component': 'Column',
        'children': <String>[
          'query-field',
          'urgent-check',
          'notify-switch',
          'category-select',
          'budget-slider',
          'date-picker',
          'time-picker',
          'apply-btn',
        ],
        'gap': 8,
      },
      <String, Object?>{
        'id': 'query-field',
        'component': 'TextField',
        'path': 'query',
        'label': 'Search Query',
        'placeholder': 'Type query',
      },
      <String, Object?>{
        'id': 'urgent-check',
        'component': 'Checkbox',
        'path': 'urgent',
        'label': 'Urgent only',
      },
      <String, Object?>{
        'id': 'notify-switch',
        'component': 'Switch',
        'path': 'notify',
        'label': 'Email alerts',
      },
      <String, Object?>{
        'id': 'category-select',
        'component': 'Select',
        'path': 'category',
        'label': 'Category',
        'options': <Object?>[
          <String, Object?>{'value': 'groceries', 'label': 'Groceries'},
          <String, Object?>{'value': 'hardware', 'label': 'Hardware'},
        ],
      },
      <String, Object?>{
        'id': 'budget-slider',
        'component': 'Slider',
        'path': 'budget',
        'label': 'Max Budget',
        'min': 0,
        'max': 100,
        'step': 10,
      },
      <String, Object?>{
        'id': 'date-picker',
        'component': 'DatePicker',
        'path': 'dueDate',
        'label': 'Due Date',
      },
      <String, Object?>{
        'id': 'time-picker',
        'component': 'TimePicker',
        'path': 'dueTime',
        'label': 'Due Time',
      },
      <String, Object?>{
        'id': 'apply-btn',
        'component': 'Button',
        'label': 'Apply Filter',
        'primary': true,
        'action': <String, Object?>{'name': 'apply_filter', 'kind': 'read'},
      },
    ],
  };

  for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
    testWidgets(
      'binds all v1 input controls locally without firing actions until Button tap at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        tester.view.physicalSize = size;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

        String? firedAction;
        Map<String, Object?>? firedData;

        await tester.pumpWidget(
          MaterialApp(
            theme: ThemeSpec(
              id: 'custom-test',
              name: 'Custom Test',
              variant: 'dark',
              rawColors: const <String, dynamic>{'accent': '#00aa88'},
            ).toThemeData(),
            home: Scaffold(
              body: SingleChildScrollView(
                child: A2uiSurfaceView(
                  surface: interactiveFormSurface,
                  onAction:
                      (String actionName, Map<String, Object?> dataModel) {
                        firedAction = actionName;
                        firedData = dataModel;
                      },
                ),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.enterText(find.byType(TextField), 'oat milk');
        await tester.pumpAndSettle();
        await tester.tap(find.byType(CheckboxListTile));
        await tester.pumpAndSettle();
        await tester.tap(find.byType(SwitchListTile));
        await tester.pumpAndSettle();
        await tester.tap(find.byType(DropdownButtonFormField<String>));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Hardware').last);
        await tester.pumpAndSettle();

        await tester.ensureVisible(find.byType(Slider));
        await tester.drag(find.byType(Slider), const Offset(120, 0));
        await tester.pumpAndSettle();

        await tester.ensureVisible(find.text('2026-12-20'));
        await tester.tap(find.text('2026-12-20'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('21'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('OK'));
        await tester.pumpAndSettle();

        await tester.ensureVisible(find.text('14:30'));
        await tester.tap(find.text('14:30'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('OK'));
        await tester.pumpAndSettle();

        // Editing inputs must not dispatch any Agent action yet.
        expect(firedAction, isNull);
        expect(find.text('2026-12-21'), findsOneWidget);
        expect(find.text('14:30'), findsOneWidget);

        await tester.ensureVisible(find.text('Apply Filter'));
        await tester.tap(find.text('Apply Filter'));
        await tester.pumpAndSettle();

        expect(firedAction, 'apply_filter');
        expect(firedData?['query'], 'oat milk');
        expect(firedData?['urgent'], isTrue);
        expect(firedData?['notify'], isFalse);
        expect(firedData?['category'], 'hardware');
        expect((firedData?['budget'] as num?)?.toDouble(), greaterThan(25.0));
        expect(firedData?['dueDate'], '2026-12-21');
        expect(firedData?['dueTime'], '14:30');
      },
    );
  }

  for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
    testWidgets(
      'ThreadScreen sends surface_action, applies surface_update in-place, and stays interactive across turns at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        tester.view.physicalSize = size;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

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

        const Map<String, Object?> initialSurface = <String, Object?>{
          'surfaceId': 'surf-live',
          'root': 'card',
          'dataModel': <String, Object?>{
            'query': '',
            'status': 'Idle',
            'mode': 'fast',
          },
          'components': <Object?>[
            <String, Object?>{
              'id': 'card',
              'component': 'Card',
              'title': 'Live Search',
              'child': 'col',
            },
            <String, Object?>{
              'id': 'col',
              'component': 'Column',
              'children': <String>['badge', 'field', 'mode-sel', 'go'],
            },
            <String, Object?>{
              'id': 'badge',
              'component': 'Badge',
              'text': <String, Object?>{'path': 'status'},
            },
            <String, Object?>{
              'id': 'field',
              'component': 'TextField',
              'path': 'query',
              'label': 'Query',
            },
            <String, Object?>{
              'id': 'mode-sel',
              'component': 'Select',
              'path': 'mode',
              'label': 'Mode',
              'options': <Object?>[
                <String, Object?>{'value': 'fast', 'label': 'Fast'},
                <String, Object?>{'value': 'deep', 'label': 'Deep'},
              ],
            },
            <String, Object?>{
              'id': 'go',
              'component': 'Button',
              'label': 'Search',
              'primary': true,
              'action': <String, Object?>{'name': 'search', 'kind': 'read'},
            },
          ],
        };

        channel.pushDaemon(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 1,
          'event': <String, Object?>{
            'kind': 'surface',
            'messageId': 'msg-surf-live',
            'surface': initialSurface,
            'createdAt': '2026-12-16T12:00:00.000Z',
          },
        });
        await tester.pumpAndSettle();

        await tester.enterText(
          find.descendant(
            of: find.byType(A2uiSurfaceView),
            matching: find.byType(TextField),
          ),
          'coffee',
        );
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.text('Search'));
        await tester.tap(find.text('Search'));
        await tester.pumpAndSettle();

        final List<Map<String, Object?>> actions1 = channel.sent
            .where((Map<String, Object?> m) => m['type'] == 'surface_action')
            .toList();
        expect(actions1, hasLength(1));
        expect(actions1.first['surfaceId'], 'surf-live');
        expect(actions1.first['actionName'], 'search');
        expect(
          (actions1.first['dataModel'] as Map<String, Object?>?)?['query'],
          'coffee',
        );

        final Map<String, Object?> updatedSurface = <String, Object?>{
          ...initialSurface,
          'dataModel': <String, Object?>{
            'query': 'coffee',
            'status': '2 matches',
            'mode': 'deep',
          },
        };
        channel.pushDaemon(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 2,
          'event': <String, Object?>{
            'kind': 'surface_update',
            'surface': updatedSurface,
            'updatedAt': '2026-12-16T12:00:05.000Z',
          },
        });
        // Subsequent normal agent turn must keep the Surface intact and interactive.
        channel.pushDaemon(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 3,
          'event': <String, Object?>{
            'kind': 'turn_start',
            'messageId': 'msg-agent-2',
            'role': 'agent',
            'createdAt': '2026-12-16T12:00:06.000Z',
          },
        });
        channel.pushDaemon(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 4,
          'event': <String, Object?>{
            'kind': 'text_delta',
            'messageId': 'msg-agent-2',
            'delta': 'Updated results above.',
          },
        });
        channel.pushDaemon(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 5,
          'event': <String, Object?>{
            'kind': 'turn_finish',
            'messageId': 'msg-agent-2',
            'status': 'complete',
          },
        });
        await tester.pumpAndSettle();

        // Surface updated in-place: still a single card, Badge & Select updated, no owner bubble.
        expect(find.byType(A2uiSurfaceView), findsOneWidget);
        expect(find.text('2 matches'), findsOneWidget);
        expect(find.text('Deep'), findsOneWidget);
        expect(find.text('Updated results above.'), findsOneWidget);

        // Still interactive after the subsequent turn.
        await tester.ensureVisible(
          find.descendant(
            of: find.byType(A2uiSurfaceView),
            matching: find.byType(TextField),
          ),
        );
        await tester.enterText(
          find.descendant(
            of: find.byType(A2uiSurfaceView),
            matching: find.byType(TextField),
          ),
          'espresso',
        );
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.text('Search'));
        await tester.tap(find.text('Search'));
        await tester.pumpAndSettle();

        final List<Map<String, Object?>> actions2 = channel.sent
            .where((Map<String, Object?> m) => m['type'] == 'surface_action')
            .toList();
        expect(actions2, hasLength(2));
        expect(
          (actions2.last['dataModel'] as Map<String, Object?>?)?['query'],
          'espresso',
        );
      },
    );
  }
}
