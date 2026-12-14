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

Map<String, Object?> _event({int minutes = 15, int interval = 5}) =>
    <String, Object?>{
      'connectorId': 'calendar',
      'connectorName': 'Calendar',
      'key': 'event-starts',
      'minutes': minutes,
      'intervalMinutes': interval,
      'label': 'Event starts in $minutes minutes',
    };

const Map<String, Object?> _catalog = <String, Object?>{
  'connectors': <Object?>[
    <String, Object?>{
      'connectorId': 'calendar',
      'connectorName': 'Calendar',
      'events': <Object?>[
        <String, Object?>{
          'key': 'event-starts',
          'name': 'Event starts in N minutes',
          'minutes': <String, Object?>{'default': 15, 'min': 1, 'max': 1440},
        },
        <String, Object?>{'key': 'todo-due', 'name': 'To-do due'},
      ],
    },
  ],
};

/// A fake daemon serving the Profile's Triggers and the events it may pick.
class _FakeDaemon {
  _FakeDaemon({this.catalog = _catalog});

  final Map<String, Object?> catalog;
  List<Map<String, Object?>> triggers = <Map<String, Object?>>[];
  final List<Map<String, Object?>> created = <Map<String, Object?>>[];

  Map<String, Object?> eventTrigger() => <String, Object?>{
    'id': 'trigger-1',
    'name': 'Meeting prep',
    'agentId': 'main',
    'agentName': 'Alfred',
    'instructions': 'Prepare me.',
    'event': _event(),
    'threadId': 'trigger:trigger-1',
    'nextRunAt': null,
    'lastRun': null,
    'createdAt': '2026-12-01T08:00:00.000Z',
    'updatedAt': '2026-12-01T08:00:00.000Z',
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
    if (path == '/auth/trigger-events') return json(catalog);
    if (path == '/auth/triggers' && request.method == 'GET') {
      return json(<String, Object?>{'triggers': triggers});
    }
    if (path == '/auth/triggers' && request.method == 'POST') {
      final Map<String, Object?> body =
          jsonDecode(request.body) as Map<String, Object?>;
      created.add(body);
      final Map<String, Object?> made = eventTrigger()..['name'] = body['name'];
      triggers.add(made);
      return json(made, 201);
    }
    if (path == '/auth/triggers/trigger-1/runs') {
      return json(<String, Object?>{
        'runs': <Object?>[
          <String, Object?>{
            'id': 'run-1',
            'triggerId': 'trigger-1',
            'reason': 'event',
            'startedAt': '2026-12-10T09:45:00.000Z',
            'status': 'done',
          },
        ],
      });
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
    'Meeting prep',
  );
  await tester.tap(find.byKey(const ValueKey<String>('trigger-agent')));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Alfred').last);
  await tester.pumpAndSettle();
  await tester.enterText(
    find.byKey(const ValueKey<String>('trigger-instructions')),
    'Prepare me.',
  );
  await tester.tap(find.text('Connector event'));
  await tester.pumpAndSettle();
}

Future<void> _pick(WidgetTester tester, String key, String text) async {
  await tester.ensureVisible(find.byKey(ValueKey<String>(key)));
  await tester.tap(find.byKey(ValueKey<String>(key)));
  await tester.pumpAndSettle();
  await tester.tap(find.text(text).last);
  await tester.pumpAndSettle();
}

void main() {
  for (final String layout in _viewports.keys) {
    testWidgets('the list shows the event a Trigger waits for, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.eventTrigger()];
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);

      expect(
        find.textContaining('Calendar: Event starts in 15 minutes'),
        findsOneWidget,
      );
      expect(find.textContaining('checked every 5 min'), findsOneWidget);
      expect(
        find.textContaining('Next: when the event happens'),
        findsOneWidget,
      );
    });

    testWidgets('the form adds a Connector event Trigger, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _fillBasics(tester);

      expect(find.byKey(const ValueKey<String>('trigger-time')), findsNothing);
      await _pick(tester, 'trigger-connector', 'Calendar');
      await _pick(
        tester,
        'trigger-event-calendar',
        'Event starts in N minutes',
      );
      expect(
        tester
            .widget<TextField>(
              find.byKey(const ValueKey<String>('trigger-event-minutes')),
            )
            .controller!
            .text,
        '15',
      );
      await tester.enterText(
        find.byKey(const ValueKey<String>('trigger-poll-interval')),
        '10',
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      expect(daemon.created.single, <String, Object?>{
        'name': 'Meeting prep',
        'agentId': 'main',
        'instructions': 'Prepare me.',
        'event': <String, Object?>{
          'connectorId': 'calendar',
          'key': 'event-starts',
          'intervalMinutes': 10,
          'minutes': 15,
        },
        'notify': 'always',
        'showContent': false,
      });
      expect(find.text('Add Trigger'), findsNothing);
    });

    testWidgets('an event without minutes asks for none, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _fillBasics(tester);
      await _pick(tester, 'trigger-connector', 'Calendar');
      await _pick(tester, 'trigger-event-calendar', 'To-do due');
      expect(
        find.byKey(const ValueKey<String>('trigger-event-minutes')),
        findsNothing,
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      expect(daemon.created.single['event'], <String, Object?>{
        'connectorId': 'calendar',
        'key': 'todo-due',
        'intervalMinutes': 15,
      });
    });

    testWidgets(
      'a check interval under 5 minutes is not accepted, on $layout',
      (WidgetTester tester) async {
        final _FakeDaemon daemon = _FakeDaemon();
        await _open(tester, daemon, layout);
        await _openTriggers(tester, layout);
        await _fillBasics(tester);
        await _pick(tester, 'trigger-connector', 'Calendar');
        await _pick(tester, 'trigger-event-calendar', 'To-do due');
        await tester.enterText(
          find.byKey(const ValueKey<String>('trigger-poll-interval')),
          '4',
        );
        await tester.pumpAndSettle();

        expect(
          find.textContaining('more often than every 5 minutes'),
          findsOneWidget,
        );
        await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
        await tester.pumpAndSettle();
        expect(daemon.created, isEmpty);
      },
    );

    testWidgets('only Connectors the Profile may use are offered, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon(
        catalog: <String, Object?>{'connectors': <Object?>[]},
      );
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _fillBasics(tester);

      expect(
        find.byKey(const ValueKey<String>('trigger-no-events')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('trigger-connector')),
        findsNothing,
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();
      expect(daemon.created, isEmpty);
    });

    testWidgets('the run card shows the event and its items, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.eventTrigger()];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await tester.tap(find.text('Meeting prep'));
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
            messages: <ThreadMessage>[
              ThreadMessage(
                id: 'card-run-1',
                role: ThreadMessageRole.agent,
                text: '',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-12-10T09:45:00.000Z',
                triggerRun: TriggerRunCard(
                  triggerId: 'trigger-1',
                  runId: 'run-1',
                  triggerName: 'Meeting prep',
                  reason: 'event',
                  event: TriggerRunEvent(
                    name: 'Event starts in 15 minutes',
                    connectorName: 'Calendar',
                    items: <TriggerEventItem>[
                      TriggerEventItem(
                        id: 'a',
                        title: 'Team sync',
                        at: '2026-12-10T10:00:00.000Z',
                      ),
                      TriggerEventItem(id: 'b', title: 'Design review'),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.descendant(
          of: find.byKey(const ValueKey<String>('run-card-run-1')),
          matching: find.textContaining('Event starts in 15 minutes, '),
        ),
        findsOneWidget,
      );
      expect(find.textContaining('Team sync, '), findsOneWidget);
      expect(find.text('Design review'), findsOneWidget);
      expect(find.text('Done'), findsOneWidget);
    });
  }

  test('a run card with an event round-trips and a bad item is refused', () {
    final Map<String, Object?> json = <String, Object?>{
      'triggerId': 't',
      'runId': 'r',
      'triggerName': 'N',
      'reason': 'event',
      'event': <String, Object?>{
        'name': 'To-do due',
        'items': <Object?>[
          <String, Object?>{'id': 'x', 'title': 'Pay'},
        ],
      },
    };
    final TriggerRunCard card = TriggerRunCard.fromJsonObject(json, 'card');
    expect(card.event!.items.single.title, 'Pay');
    expect(card.toJson(), json);
    expect(
      () => TriggerRunCard.fromJsonObject(<String, Object?>{
        ...json,
        'event': <String, Object?>{'name': 'x', 'items': 3},
      }, 'card'),
      throwsFormatException,
    );
  });
}
