import 'dart:async';
import 'dart:convert';

import 'package:alfred_client/app.dart';
import 'package:alfred_client/profile_client.dart';
import 'package:alfred_client/triggers.dart';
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

String _iso(DateTime moment) => moment.toUtc().toIso8601String();

Map<String, Object?> _run(
  String id,
  String status, {
  String reason = 'scheduled',
  String? error,
}) => <String, Object?>{
  'id': id,
  'triggerId': 'trigger-1',
  'reason': reason,
  'startedAt': '2026-12-10T07:30:00.000Z',
  'status': status,
  'error': ?error,
};

/// A fake daemon serving the Profile's Triggers.
class _FakeDaemon {
  List<Map<String, Object?>> triggers = <Map<String, Object?>>[];
  List<Map<String, Object?>> runs = <Map<String, Object?>>[];
  final List<String> calls = <String>[];
  final List<Map<String, Object?>> created = <Map<String, Object?>>[];

  /// The `{error}` code the next create answers 400 with.
  String? createError;

  Map<String, Object?> trigger({Map<String, Object?>? lastRun}) =>
      <String, Object?>{
        'id': 'trigger-1',
        'name': 'Morning digest',
        'agentId': 'main',
        'agentName': 'Alfred',
        'instructions': 'Summarise my day.',
        'schedule': <String, Object?>{'kind': 'daily', 'time': '07:30'},
        'threadId': 'trigger:trigger-1',
        'notify': 'always',
        'showContent': false,
        'nextRunAt': _iso(DateTime.now().add(const Duration(hours: 30))),
        'lastRun': lastRun,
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
    if (path == '/auth/triggers' && request.method == 'GET') {
      return json(<String, Object?>{'triggers': triggers});
    }
    if (path == '/auth/triggers' && request.method == 'POST') {
      final Map<String, Object?> body =
          jsonDecode(request.body) as Map<String, Object?>;
      created.add(body);
      if (createError != null) {
        return json(<String, Object?>{'error': createError}, 400);
      }
      final Map<String, Object?> made = trigger()
        ..['name'] = body['name']
        ..['notify'] = body['notify']
        ..['showContent'] = body['showContent'];
      triggers.add(made);
      return json(made, 201);
    }
    if (path == '/auth/triggers/trigger-1/runs') {
      return json(<String, Object?>{'runs': runs});
    }
    if (path == '/auth/triggers/trigger-1/run') {
      calls.add('run');
      final Map<String, Object?> started = _run(
        'run-new',
        'running',
        reason: 'manual',
      );
      runs = <Map<String, Object?>>[started, ...runs];
      return json(started, 202);
    }
    if (path == '/auth/triggers/trigger-1' && request.method == 'DELETE') {
      calls.add('delete');
      triggers = <Map<String, Object?>>[];
      return json(<String, Object?>{'id': 'trigger-1'});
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

ThreadMessage _card(String runId, String reason, String createdAt) =>
    ThreadMessage(
      id: 'card-$runId',
      role: ThreadMessageRole.agent,
      text: '',
      status: ThreadMessageStatus.complete,
      createdAt: createdAt,
      triggerRun: TriggerRunCard(
        triggerId: 'trigger-1',
        runId: runId,
        triggerName: 'Morning digest',
        reason: reason,
        scheduledFor: reason == 'scheduled' ? '2026-12-10T07:30:00.000Z' : null,
      ),
    );

class _Harness {
  final List<_Socket> sockets = <_Socket>[];
  _Socket get socket => sockets.last;
}

Future<_Harness> _open(
  WidgetTester tester,
  _FakeDaemon daemon,
  String layout, {
  String? initialTriggerId,
}) async {
  tester.view.physicalSize = _viewports[layout]!;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final _Harness harness = _Harness();
  await tester.pumpWidget(
    AlfredApp(
      daemonBaseUri: Uri.parse('https://alfred.example'),
      profileStorage: _Storage(),
      initialTriggerId: initialTriggerId,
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

Future<void> _openTriggerThread(
  WidgetTester tester,
  _Harness harness,
  List<ThreadMessage> messages,
) async {
  await tester.tap(find.text('Morning digest'));
  await tester.pump();
  harness.socket.send(
    DaemonSnapshotMessage(
      protocolVersion: 1,
      seq: 1,
      thread: ThreadSnapshot(
        id: 'trigger:trigger-1',
        agentName: 'Alfred',
        agentId: 'main',
        kind: ThreadKind.trigger,
        status: ThreadStatus.idle,
        messages: messages,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  test('describeMoment words a time relative to now', () {
    final DateTime now = DateTime(2026, 12, 10, 12);
    expect(
      describeMoment(DateTime(2026, 12, 10, 7, 30), now: now),
      'today 07:30',
    );
    expect(
      describeMoment(DateTime(2026, 12, 11, 7, 30), now: now),
      'tomorrow 07:30',
    );
    expect(
      describeMoment(DateTime(2026, 12, 12, 7, 30), now: now),
      'Sat 12 Dec 07:30',
    );
  });

  for (final String layout in _viewports.keys) {
    testWidgets('an empty Triggers list says so, on $layout', (
      WidgetTester tester,
    ) async {
      await _open(
        tester,
        _FakeDaemon(),
        layout,
      ).then((_) => _openTriggers(tester, layout));

      expect(find.text('No Triggers yet'), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('trigger-add')), findsOneWidget);
    });

    testWidgets('the list shows name, next run and last result, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[
        daemon.trigger(lastRun: _run('run-1', 'failed', error: 'No network.')),
      ];
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);

      expect(find.text('Morning digest'), findsOneWidget);
      expect(find.textContaining('Next: '), findsOneWidget);
      expect(find.textContaining('daily 07:30'), findsOneWidget);
      expect(find.text('Last run failed'), findsOneWidget);
    });

    testWidgets('a Trigger that never ran says so, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);

      expect(find.text('Never run'), findsOneWidget);
    });

    testWidgets('the form adds a Trigger, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);

      await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey<String>('trigger-name')),
        'Evening recap',
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-agent')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Alfred').last);
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey<String>('trigger-instructions')),
        'Recap the day.\nKeep it short.',
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      expect(daemon.created, hasLength(1));
      expect(daemon.created.single, <String, Object?>{
        'name': 'Evening recap',
        'agentId': 'main',
        'instructions': 'Recap the day.\nKeep it short.',
        'schedule': <String, Object?>{'kind': 'daily', 'time': '08:00'},
        'notify': 'always',
        'showContent': false,
      });
      expect(find.text('Add Trigger'), findsNothing);
      expect(find.text('Evening recap'), findsOneWidget);
    });

    testWidgets(
      'the form has its own Notify me section and sends the choices, on $layout',
      (WidgetTester tester) async {
        final _FakeDaemon daemon = _FakeDaemon();
        await _open(tester, daemon, layout);
        await _openTriggers(tester, layout);

        await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
        await tester.pumpAndSettle();
        expect(find.text('Every time it runs'), findsOneWidget);
        expect(
          find.text('Show the content in the notification'),
          findsOneWidget,
        );
        expect(
          tester
              .widget<SwitchListTile>(
                find.byKey(const ValueKey<String>('trigger-show-content')),
              )
              .value,
          isFalse,
        );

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
          'Check my inbox.',
        );
        await tester.ensureVisible(
          find.byKey(const ValueKey<String>('trigger-notify')),
        );
        await tester.tap(find.byKey(const ValueKey<String>('trigger-notify')));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Only when the Agent decides').last);
        await tester.pumpAndSettle();
        await tester.ensureVisible(
          find.byKey(const ValueKey<String>('trigger-show-content')),
        );
        await tester.tap(
          find.byKey(const ValueKey<String>('trigger-show-content')),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
        await tester.pumpAndSettle();

        expect(daemon.created.single['notify'], 'agent');
        expect(daemon.created.single['showContent'], true);
      },
    );

    testWidgets('a notification'
        's link opens the Trigger Thread, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      final _Harness harness = await _open(
        tester,
        daemon,
        layout,
        initialTriggerId: 'trigger-1',
      );
      harness.socket.send(
        DaemonSnapshotMessage(
          protocolVersion: 1,
          seq: 1,
          thread: ThreadSnapshot(
            id: 'trigger:trigger-1',
            agentName: 'Alfred',
            agentId: 'main',
            kind: ThreadKind.trigger,
            status: ThreadStatus.idle,
            messages: <ThreadMessage>[
              _card('run-1', 'scheduled', '2026-12-08T07:30:00.000Z'),
              const ThreadMessage(
                id: 'reply-1',
                role: ThreadMessageRole.agent,
                text: 'Here is your digest.',
                status: ThreadMessageStatus.complete,
                createdAt: '2026-12-08T07:30:05.000Z',
              ),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Here is your digest.'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
    });

    testWidgets('the form says plainly what is missing, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);

      await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      expect(find.text('Give the Trigger a name.'), findsOneWidget);
      expect(find.text('Choose an Agent.'), findsOneWidget);
      expect(find.text('Write what the Agent should do.'), findsOneWidget);
      expect(daemon.created, isEmpty);
    });

    testWidgets('the form shows the daemon refusing a Trigger, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon()..createError = 'unknown_agent';
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);

      await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey<String>('trigger-name')),
        'Evening recap',
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-agent')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Alfred').last);
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey<String>('trigger-instructions')),
        'Recap the day.',
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      expect(
        find.text('That Agent is not one of yours any more.'),
        findsOneWidget,
      );
      expect(find.text('Add Trigger'), findsOneWidget);
    });

    testWidgets('the Thread shows run cards and has no composer, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      daemon.runs = <Map<String, Object?>>[
        _run('run-3', 'running', reason: 'manual'),
        _run('run-2', 'failed', error: 'The model could not be reached.'),
        _run('run-1', 'done'),
      ];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[
        _card('run-1', 'scheduled', '2026-12-08T07:30:00.000Z'),
        const ThreadMessage(
          id: 'reply-1',
          role: ThreadMessageRole.agent,
          text: 'Here is your digest.',
          status: ThreadMessageStatus.complete,
          createdAt: '2026-12-08T07:30:05.000Z',
        ),
        _card('run-2', 'scheduled', '2026-12-09T07:30:00.000Z'),
        _card('run-3', 'manual', '2026-12-10T09:00:00.000Z'),
      ]);

      expect(find.byType(TextField), findsNothing);
      expect(find.text('Here is your digest.'), findsOneWidget);
      expect(find.textContaining('Scheduled 0'), findsNWidgets(2));
      expect(find.textContaining('Run now,'), findsOneWidget);
      expect(find.text('Done'), findsOneWidget);
      expect(find.text('Failed'), findsOneWidget);
      expect(find.text('The model could not be reached.'), findsOneWidget);
      expect(find.text('Running'), findsOneWidget);
    });

    testWidgets('a run card starting live gets its status, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[]);
      expect(find.text('No runs yet. Run now starts one.'), findsOneWidget);

      daemon.runs = <Map<String, Object?>>[_run('run-9', 'running')];
      harness.socket.send(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: 'trigger:trigger-1',
          seq: 2,
          event: DeltaTurnStartEvent(
            messageId: 'card-run-9',
            role: ThreadMessageRole.agent,
            createdAt: '2026-12-10T07:30:00.000Z',
            triggerRun: TriggerRunCard(
              triggerId: 'trigger-1',
              runId: 'run-9',
              triggerName: 'Morning digest',
              reason: 'scheduled',
              scheduledFor: '2026-12-10T07:30:00.000Z',
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey<String>('run-card-run-9')),
        findsOneWidget,
      );
      expect(find.text('Running'), findsOneWidget);
    });

    testWidgets('Run now starts a run, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[]);

      await tester.tap(find.byKey(const ValueKey<String>('trigger-run-now')));
      await tester.pumpAndSettle();

      expect(daemon.calls, <String>['run']);
    });

    testWidgets('Delete asks first and says the Thread is kept, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[]);

      await tester.tap(find.byKey(const ValueKey<String>('trigger-delete')));
      await tester.pumpAndSettle();
      expect(find.text('Delete Morning digest?'), findsOneWidget);
      expect(find.textContaining('Its Thread is kept'), findsOneWidget);

      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(daemon.calls, isEmpty);

      await tester.tap(find.byKey(const ValueKey<String>('trigger-delete')));
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey<String>('trigger-delete-confirm')),
      );
      await tester.pumpAndSettle();

      expect(daemon.calls, <String>['delete']);
      expect(
        find.byKey(const ValueKey<String>('trigger-run-now')),
        findsNothing,
      );
    });
  }
}
