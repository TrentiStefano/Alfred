import 'dart:async';
import 'dart:convert';

import 'package:alfred_client/a2ui/a2ui_surface_view.dart';
import 'package:alfred_client/a2ui/shopping_draft_surface.dart';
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

  const Map<String, Object?> richCatalogSurface = <String, Object?>{
    'surfaceId': 'surf-rich',
    'root': 'tabs',
    'dataModel': <String, Object?>{'revenue': '\$42k', 'pct': 65},
    'components': <Object?>[
      <String, Object?>{
        'id': 'tabs',
        'component': 'Tabs',
        'initialIndex': 0,
        'tabs': <Object?>[
          <String, Object?>{'label': 'Overview', 'child': 'overview-grid'},
          <String, Object?>{'label': 'Explorer', 'child': 'explorer-col'},
        ],
      },
      <String, Object?>{
        'id': 'overview-grid',
        'component': 'Grid',
        'columns': 2,
        'gap': 10,
        'children': <String>[
          'stat-rev',
          'prog-goal',
          'chart-bar',
          'chart-line',
          'chart-pie',
          'chart-donut',
        ],
      },
      <String, Object?>{
        'id': 'stat-rev',
        'component': 'Stat',
        'label': 'Revenue',
        'value': <String, Object?>{'path': 'revenue'},
        'delta': '+14%',
        'tone': 'success',
      },
      <String, Object?>{
        'id': 'prog-goal',
        'component': 'ProgressBar',
        'label': 'Target',
        'value': <String, Object?>{'path': 'pct'},
        'max': 100,
        'showPercentage': true,
      },
      <String, Object?>{
        'id': 'chart-bar',
        'component': 'Chart',
        'chartType': 'bar',
        'title': 'Weekly',
        'series': <Object?>[
          <String, Object?>{'label': 'Mon', 'value': 12},
          <String, Object?>{'label': 'Tue', 'value': 24},
        ],
      },
      <String, Object?>{
        'id': 'chart-line',
        'component': 'Chart',
        'chartType': 'line',
        'title': 'Trend',
        'series': <Object?>[
          <String, Object?>{'label': 'W1', 'value': 10},
          <String, Object?>{'label': 'W2', 'value': 30},
        ],
      },
      <String, Object?>{
        'id': 'chart-pie',
        'component': 'Chart',
        'chartType': 'pie',
        'title': 'Split',
        'series': <Object?>[
          <String, Object?>{'label': 'A', 'value': 60},
          <String, Object?>{'label': 'B', 'value': 40},
        ],
      },
      <String, Object?>{
        'id': 'chart-donut',
        'component': 'Chart',
        'chartType': 'donut',
        'title': 'Mix',
        'series': <Object?>[
          <String, Object?>{'label': 'Ops', 'value': 70},
          <String, Object?>{'label': 'Eng', 'value': 30},
        ],
      },
      <String, Object?>{
        'id': 'explorer-col',
        'component': 'Column',
        'children': <String>['tbl', 'explorer-div', 'acc', 'code'],
      },
      <String, Object?>{'id': 'explorer-div', 'component': 'Divider'},
      <String, Object?>{
        'id': 'tbl',
        'component': 'Table',
        'filterable': true,
        'filterPlaceholder': 'Filter expenses...',
        'columns': <Object?>[
          <String, Object?>{'key': 'item', 'label': 'Item', 'sortable': true},
          <String, Object?>{'key': 'cost', 'label': 'Cost', 'sortable': true},
        ],
        'rows': <Object?>[
          <String, Object?>{'item': 'Zebra Hosting', 'cost': 40},
          <String, Object?>{'item': 'Alpha Storage', 'cost': 15},
          <String, Object?>{'item': 'Beta CDN', 'cost': 25},
        ],
      },
      <String, Object?>{
        'id': 'acc',
        'component': 'Accordion',
        'items': <Object?>[
          <String, Object?>{
            'title': 'Methodology Notes',
            'child': 'acc-body',
            'initiallyExpanded': false,
          },
        ],
      },
      <String, Object?>{
        'id': 'acc-body',
        'component': 'Text',
        'text': 'Aggregated nightly at 02:00 UTC.',
      },
      <String, Object?>{
        'id': 'code',
        'component': 'CodeBlock',
        'language': 'sql',
        'code': 'SELECT item, cost FROM expenses;',
      },
    ],
  };

  for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
    testWidgets(
      'renders rich catalog (Tabs, Accordion, Grid, Table, Chart, Stat, ProgressBar, CodeBlock) and interactive states at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        tester.view.physicalSize = size;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

        await tester.pumpWidget(
          MaterialApp(
            theme: ThemeSpec(
              id: 'custom-rich',
              name: 'Custom Rich',
              variant: 'dark',
              rawColors: const <String, dynamic>{
                'accent': '#22c55e',
                'info': '#38bdf8',
              },
            ).toThemeData(),
            home: const Scaffold(
              body: SingleChildScrollView(
                child: A2uiSurfaceView(surface: richCatalogSurface),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        // Tab 0 (Overview): Stat, ProgressBar, Grid, and all 4 Chart variants
        expect(find.text('Revenue'), findsOneWidget);
        expect(find.text('\$42k'), findsOneWidget);
        expect(find.text('+14%'), findsOneWidget);
        expect(find.text('65%'), findsOneWidget);
        expect(find.byType(LinearProgressIndicator), findsOneWidget);
        expect(find.text('Weekly'), findsOneWidget);
        expect(find.text('Trend'), findsOneWidget);
        expect(find.text('Split'), findsOneWidget);
        expect(find.text('Mix'), findsOneWidget);

        // Switch to Tab 1 (Explorer): Table, Divider, Accordion, CodeBlock
        await tester.tap(find.text('Explorer'));
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: find.byType(A2uiSurfaceView),
            matching: find.byType(Divider),
          ),
          findsOneWidget,
        );

        expect(find.text('Zebra Hosting'), findsOneWidget);
        expect(find.text('Alpha Storage'), findsOneWidget);
        expect(find.text('Beta CDN'), findsOneWidget);
        expect(find.text('sql'), findsOneWidget);
        expect(
          find.textContaining('SELECT item, cost FROM expenses;'),
          findsOneWidget,
        );

        // Table sort by Cost ascending -> Alpha (15) above Zebra (40)
        await tester.ensureVisible(find.text('Cost'));
        await tester.tap(find.text('Cost'));
        await tester.pumpAndSettle();
        final double alphaY = tester.getTopLeft(find.text('Alpha Storage')).dy;
        final double zebraY = tester.getTopLeft(find.text('Zebra Hosting')).dy;
        expect(alphaY, lessThan(zebraY));

        // Toggle sort descending -> Zebra (40) above Alpha (15)
        await tester.tap(find.text('Cost'));
        await tester.pumpAndSettle();
        expect(
          tester.getTopLeft(find.text('Zebra Hosting')).dy,
          lessThan(tester.getTopLeft(find.text('Alpha Storage')).dy),
        );

        // Table filter narrows rows cleanly
        await tester.enterText(
          find.widgetWithText(TextField, 'Filter expenses...'),
          'beta',
        );
        await tester.pumpAndSettle();
        expect(find.text('Beta CDN'), findsOneWidget);
        expect(find.text('Zebra Hosting'), findsNothing);
        expect(find.text('Alpha Storage'), findsNothing);

        // Accordion toggles expanded content cleanly
        expect(find.text('Aggregated nightly at 02:00 UTC.'), findsNothing);
        await tester.ensureVisible(find.text('Methodology Notes'));
        await tester.tap(find.text('Methodology Notes'));
        await tester.pumpAndSettle();
        expect(find.text('Aggregated nightly at 02:00 UTC.'), findsOneWidget);

        // Copy button inside CodeBlock updates copied indicator and resets after 2s
        await tester.ensureVisible(find.text('Copy'));
        await tester.tap(find.text('Copy'));
        await tester.pump();
        expect(find.text('Copied'), findsOneWidget);
        await tester.pump(const Duration(seconds: 2));
        expect(find.text('Copy'), findsOneWidget);
      },
    );
  }

  const Map<String, Object?> expandableSurface = <String, Object?>{
    'surfaceId': 'surf-expand',
    'root': 'card',
    'dataModel': <String, Object?>{'query': 'initial', 'badge': 'v1'},
    'components': <Object?>[
      <String, Object?>{
        'id': 'card',
        'component': 'Card',
        'title': 'Sales Canvas',
        'child': 'col',
      },
      <String, Object?>{
        'id': 'col',
        'component': 'Column',
        'children': <String>['badge', 'field', 'go'],
      },
      <String, Object?>{
        'id': 'badge',
        'component': 'Badge',
        'text': <String, Object?>{'path': 'badge'},
      },
      <String, Object?>{
        'id': 'field',
        'component': 'TextField',
        'path': 'query',
        'label': 'Search Query',
      },
      <String, Object?>{
        'id': 'go',
        'component': 'Button',
        'label': 'Run',
        'primary': true,
        'action': <String, Object?>{'name': 'run', 'kind': 'read'},
      },
    ],
  };

  testWidgets(
    'Desktop opens side-by-side Canvas panel preserving composer state and syncing dataModel + ui_update at 1280x800',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(1280, 800);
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
          'messages': <Object?>[
            <String, Object?>{
              'id': 'msg-1',
              'role': 'owner',
              'text': 'Open sales dashboard',
              'status': 'complete',
              'createdAt': '2026-12-16T12:00:00.000Z',
            },
            <String, Object?>{
              'id': 'msg-surf-expand',
              'role': 'agent',
              'text': '',
              'status': 'complete',
              'surface': expandableSurface,
              'createdAt': '2026-12-16T12:00:01.000Z',
            },
          ],
        },
      });
      await tester.pumpAndSettle();

      // Type draft in chat composer (outside Surface).
      final Finder composerField = find.byWidgetPredicate(
        (Widget w) =>
            w is TextField && w.decoration?.hintText == 'Message Alfred...',
      );
      await tester.enterText(composerField, 'Keep my draft');
      await tester.pumpAndSettle();

      // Inline Surface shows Expand button.
      expect(find.byType(A2uiSurfaceView), findsOneWidget);
      expect(find.text('Expand'), findsOneWidget);
      await tester.tap(find.text('Expand'));
      await tester.pumpAndSettle();

      // Side-by-side Canvas opens alongside Thread without clearing composer draft.
      expect(find.byType(A2uiSurfaceView), findsNWidgets(2));
      expect(find.text('Keep my draft'), findsOneWidget);
      expect(find.byTooltip('Close'), findsOneWidget);

      // Editing TextField in expanded panel synchronizes immediately to inline view.
      await tester.enterText(
        find.descendant(
          of: find.byType(A2uiSurfaceView).last,
          matching: find.byType(TextField),
        ),
        'synced query',
      );
      await tester.pumpAndSettle();
      final TextField inlineField = tester.widget<TextField>(
        find.descendant(
          of: find.byType(A2uiSurfaceView).first,
          matching: find.byType(TextField),
        ),
      );
      expect(inlineField.controller?.text, 'synced query');

      // Tapping Run inside the expanded panel dispatches surface_action with edited dataModel.
      await tester.tap(
        find.descendant(
          of: find.byType(A2uiSurfaceView).last,
          matching: find.text('Run'),
        ),
      );
      await tester.pumpAndSettle();
      final List<Map<String, Object?>> canvasActions = channel.sent
          .where((Map<String, Object?> m) => m['type'] == 'surface_action')
          .toList();
      expect(canvasActions, hasLength(1));
      expect(
        (canvasActions.first['dataModel'] as Map<String, Object?>?)?['query'],
        'synced query',
      );

      // Live ui_update delta updates both views while preserving synced query edit.
      channel.pushDaemon(<String, Object?>{
        'type': 'delta',
        'protocolVersion': 1,
        'threadId': 'main',
        'seq': 1,
        'event': <String, Object?>{
          'kind': 'surface_update',
          'surface': <String, Object?>{
            ...expandableSurface,
            'dataModel': <String, Object?>{'query': 'initial', 'badge': 'v2'},
          },
          'updatedAt': '2026-12-16T12:00:05.000Z',
        },
      });
      await tester.pumpAndSettle();
      expect(find.text('v2'), findsNWidgets(2));

      // Closing panel returns to single inline view with state preserved.
      await tester.tap(find.byTooltip('Close'));
      await tester.pumpAndSettle();
      expect(find.byType(A2uiSurfaceView), findsOneWidget);
      expect(find.text('v2'), findsOneWidget);
    },
  );

  testWidgets(
    'iPhone opens full-screen Canvas sheet with back/close support and live sync at 390x844',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(390, 844);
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
          'messages': <Object?>[
            <String, Object?>{
              'id': 'msg-surf-expand',
              'role': 'agent',
              'text': '',
              'status': 'complete',
              'surface': expandableSurface,
              'createdAt': '2026-12-16T12:00:01.000Z',
            },
          ],
        },
      });
      await tester.pumpAndSettle();

      await tester.ensureVisible(find.text('Expand'));
      await tester.tap(find.text('Expand'));
      await tester.pumpAndSettle();

      // Pushed full-screen sheet shows expanded Surface and Close control.
      expect(find.byTooltip('Close'), findsOneWidget);
      expect(find.text('Sales Canvas'), findsWidgets);

      await tester.enterText(
        find.descendant(
          of: find.byType(A2uiSurfaceView).last,
          matching: find.byType(TextField),
        ),
        'mobile edit',
      );
      await tester.pumpAndSettle();

      // Live ui_update delta updates open iPhone sheet in real time.
      channel.pushDaemon(<String, Object?>{
        'type': 'delta',
        'protocolVersion': 1,
        'threadId': 'main',
        'seq': 1,
        'event': <String, Object?>{
          'kind': 'surface_update',
          'surface': <String, Object?>{
            ...expandableSurface,
            'dataModel': <String, Object?>{
              'query': 'initial',
              'badge': 'Live v2',
            },
          },
          'updatedAt': '2026-12-16T12:00:05.000Z',
        },
      });
      await tester.pumpAndSettle();
      expect(find.text('Live v2'), findsOneWidget);

      // Closing sheet returns to Thread with inline Surface preserving local edit + v2.
      await tester.tap(find.byTooltip('Close'));
      await tester.pumpAndSettle();
      expect(find.byType(A2uiSurfaceView), findsOneWidget);
      expect(find.text('Live v2'), findsOneWidget);
      final TextField inlineField = tester.widget<TextField>(
        find.descendant(
          of: find.byType(A2uiSurfaceView),
          matching: find.byType(TextField),
        ),
      );
      expect(inlineField.controller?.text, 'mobile edit');
    },
  );

  for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
    testWidgets(
      'displays declared write effect summary, prevents auto-firing, and confirms external links at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        tester.view.physicalSize = size;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

        int actionCount = 0;
        final List<Uri> openedLinks = <Uri>[];

        const Map<String, Object?> writeAndLinkSurface = <String, Object?>{
          'surfaceId': 'surf-security',
          'root': 'col',
          'dataModel': <String, Object?>{'text': 'Remember milk'},
          'components': <Object?>[
            <String, Object?>{
              'id': 'col',
              'component': 'Column',
              'children': <String>['md', 'save-btn'],
            },
            <String, Object?>{
              'id': 'md',
              'component': 'Markdown',
              'text': 'Read [Docs](https://example.com/docs) or [Bad](javascript:alert(1)).',
            },
            <String, Object?>{
              'id': 'save-btn',
              'component': 'Button',
              'label': 'Save Note',
              'primary': true,
              'action': <String, Object?>{
                'name': 'save_draft',
                'kind': 'write',
                'tool': 'alfred_save_note',
                'summary': 'Save draft as a note',
                'target': 'Notes',
              },
            },
          ],
        };

        await tester.pumpWidget(
          MaterialApp(
            theme: ThemeSpec(
              id: 'sec-test',
              name: 'Sec Test',
              variant: 'dark',
              rawColors: const <String, dynamic>{'accent': '#38bdf8'},
            ).toThemeData(),
            home: Scaffold(
              body: SingleChildScrollView(
                child: A2uiSurfaceView(
                  surface: writeAndLinkSurface,
                  onAction: (String _, Map<String, Object?> _) {
                    actionCount += 1;
                  },
                  onOpenLink: (Uri uri) async {
                    openedLinks.add(uri);
                  },
                ),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        // No auto-firing on mount.
        expect(actionCount, 0);

        // Write action summary & target visibly displayed before tapping.
        expect(find.textContaining('Save draft as a note'), findsOneWidget);
        expect(find.textContaining('Notes'), findsOneWidget);

        // Unsafe javascript: scheme never opens or prompts.
        await tester.tapOnText(find.textRange.ofSubstring('Bad'));
        await tester.pumpAndSettle();
        expect(find.text('Open external link?'), findsNothing);
        expect(openedLinks, isEmpty);

        // Valid https:// link prompts before opening; Cancel aborts open.
        await tester.tapOnText(find.textRange.ofSubstring('Docs'));
        await tester.pumpAndSettle();
        expect(find.text('Open external link?'), findsOneWidget);
        expect(find.text('https://example.com/docs'), findsOneWidget);
        await tester.tap(find.text('Cancel'));
        await tester.pumpAndSettle();
        expect(openedLinks, isEmpty);

        // Confirming 'Open link' delegates to onOpenLink.
        await tester.tapOnText(find.textRange.ofSubstring('Docs'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Open link'));
        await tester.pumpAndSettle();
        expect(openedLinks, <Uri>[Uri.parse('https://example.com/docs')]);

        // Only explicit button tap fires onAction.
        await tester.tap(find.text('Save Note'));
        await tester.pumpAndSettle();
        expect(actionCount, 1);
      },
    );
  }

  Map<String, Object?> shoppingDraftFixture({
    required String id,
    required String status,
    String? listId,
  }) {
    final bool picker = status == 'picker';
    final List<Map<String, Object?>> components = <Map<String, Object?>>[
      <String, Object?>{
        'id': 'root',
        'component': 'Column',
        'children': picker
            ? <String>['title', 'list-shared', 'list-personal', 'cancel']
            : <String>['title', 'destination', 'items', 'submit', 'cancel'],
      },
      <String, Object?>{
        'id': 'title',
        'component': 'Text',
        'text': picker
            ? 'Choose a Shopping List'
            : <String, Object?>{'@path': '/heading'},
      },
      if (picker) ...<Map<String, Object?>>[
        <String, Object?>{
          'id': 'list-shared',
          'component': 'Button',
          'child': 'list-label-shared',
          'action': <String, Object?>{
            'event': <String, Object?>{
              'name': 'select',
              'context': <String, Object?>{'listId': 'shared'},
            },
          },
        },
        <String, Object?>{
          'id': 'list-label-shared',
          'component': 'Text',
          'text': 'Shared Shopping List',
        },
        <String, Object?>{
          'id': 'list-personal',
          'component': 'Button',
          'child': 'list-label-personal',
          'action': <String, Object?>{
            'event': <String, Object?>{
              'name': 'select',
              'context': <String, Object?>{'listId': 'personal'},
            },
          },
        },
        <String, Object?>{
          'id': 'list-label-personal',
          'component': 'Text',
          'text': 'Personal',
        },
      ] else ...<Map<String, Object?>>[
        <String, Object?>{
          'id': 'destination',
          'component': 'Text',
          'text': 'Personal',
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
      ],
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
    ];
    return <String, Object?>{
      'id': id,
      'listId': listId,
      'items': <String>['Tea', 'Rice'],
      'status': status,
      'surface': <String, Object?>{
        'version': '1.0',
        'createSurface': <String, Object?>{
          'surfaceId': '$id-$status',
          'catalogId':
              'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
          'components': components,
          'dataModel': <String, Object?>{
            'heading': 'Review Shopping List batch',
            'itemsText': 'Tea\nRice',
            'listId': listId,
          },
        },
      },
    };
  }

  test(
    'adaptShoppingDraftSurface handles empty and malformed drafts safely',
    () {
      for (final Map<String, Object?> bad in <Map<String, Object?>>[
        const <String, Object?>{},
        <String, Object?>{'id': 123, 'surface': 'invalid'},
        <String, Object?>{
          'id': 'draft-empty',
          'surface': <String, Object?>{
            'createSurface': <String, Object?>{
              'surfaceId': 99,
              'components': 'not-a-list',
              'dataModel': 'not-a-map',
            },
          },
        },
      ]) {
        final AdaptedShoppingDraft adapted = adaptShoppingDraftSurface(bad);
        expect(adapted.surface['components'], isEmpty);
        expect(adapted.actions, isEmpty);
      }
    },
  );

  for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
    testWidgets(
      'adapts Shopping List picker & draft payloads onto unified A2uiSurfaceView at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        tester.view.physicalSize = size;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

        AdaptedShoppingDraft current = adaptShoppingDraftSurface(
          shoppingDraftFixture(id: 'draft-pick', status: 'picker'),
        );
        expect(current.originalSurfaceId, 'draft-pick-picker');
        final A2uiSurfaceController controller = A2uiSurfaceController(
          current.surface,
        );
        addTearDown(controller.dispose);
        final List<({String actionName, Map<String, Object?> dataModel})>
        fired = <({String actionName, Map<String, Object?> dataModel})>[];
        late void Function(VoidCallback) refreshHost;

        await tester.pumpWidget(
          MaterialApp(
            theme: ThemeSpec(
              id: 'shop-test',
              name: 'Shop Test',
              variant: 'light',
              rawColors: const <String, dynamic>{'accent': '#2563eb'},
            ).toThemeData(),
            home: Scaffold(
              body: SingleChildScrollView(
                child: StatefulBuilder(
                  builder:
                      (BuildContext _, void Function(VoidCallback) setState) {
                        refreshHost = setState;
                        return A2uiSurfaceView(
                          key: const ValueKey<String>('a2ui-draft-pick'),
                          surface: current.surface,
                          controller: controller,
                          onAction:
                              (String actionName, Map<String, Object?> model) {
                                fired.add((
                                  actionName: actionName,
                                  dataModel: model,
                                ));
                              },
                        );
                      },
                ),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        expect(find.text('Choose a Shopping List'), findsOneWidget);
        await tester.tap(find.text('Personal'));
        await tester.pumpAndSettle();
        expect(fired, hasLength(1));
        final ShoppingDraftActionBinding? selectBinding =
            current.actions[fired.single.actionName];
        expect(selectBinding?.name, 'select');
        expect(selectBinding?.componentId, 'list-personal');
        expect(selectBinding?.listId, 'personal');

        // Transition in-place on the same A2uiSurfaceView from picker -> draft.
        fired.clear();
        current = adaptShoppingDraftSurface(
          shoppingDraftFixture(
            id: 'draft-pick',
            status: 'draft',
            listId: 'personal',
          ),
        );
        controller.updateFromServer(current.surface);
        refreshHost(() {});
        await tester.pumpAndSettle();

        expect(find.text('Review Shopping List batch'), findsOneWidget);
        await tester.enterText(find.byType(TextField), 'Coffee\nOats');

        // Unchanged server reload preserves unsaved local itemsText edit.
        controller.updateFromServer(current.surface);
        refreshHost(() {});
        await tester.pumpAndSettle();

        await tester.tap(find.text('Submit batch'));
        await tester.pumpAndSettle();

        expect(fired, hasLength(1));
        final ShoppingDraftActionBinding? submitBinding =
            current.actions[fired.single.actionName];
        expect(submitBinding?.name, 'submit');
        expect(
          submitBinding?.itemsFrom(fired.single.dataModel),
          'Coffee\nOats',
        );

        // Cancel button also dispatches through the adapted action binding.
        fired.clear();
        await tester.tap(find.text('Cancel'));
        await tester.pumpAndSettle();
        expect(fired, hasLength(1));
        expect(current.actions[fired.single.actionName]?.name, 'cancel');
      },
    );
  }
}
