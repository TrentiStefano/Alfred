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
  final List<Map<String, Object?>> patched = <Map<String, Object?>>[];

  /// The `{error}` code the next create answers 400 with.
  String? createError;

  Map<String, Object?> trigger({
    Map<String, Object?>? lastRun,
    Map<String, Object?>? schedule,
    bool paused = false,
  }) => <String, Object?>{
    'id': 'trigger-1',
    'name': 'Morning digest',
    'agentId': 'main',
    'agentName': 'Alfred',
    'instructions': 'Summarise my day.',
    'schedule': schedule ?? <String, Object?>{'kind': 'daily', 'time': '07:30'},
    'paused': paused,
    'finished': false,
    'threadId': 'trigger:trigger-1',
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
    if (path == '/auth/triggers/trigger-1' && request.method == 'PATCH') {
      final Map<String, Object?> body =
          jsonDecode(request.body) as Map<String, Object?>;
      patched.add(body);
      final Map<String, Object?> changed = triggers.isEmpty
          ? trigger()
          : triggers.single;
      changed.addAll(body);
      triggers = <Map<String, Object?>>[changed];
      return json(changed);
    }
    final RegExpMatch? answer = RegExp(
      r'^/auth/triggers/trigger-1/runs/([^/]+)/(run|skip)$',
    ).firstMatch(path);
    if (answer != null) {
      final String runId = answer.group(1)!;
      final bool skip = answer.group(2) == 'skip';
      calls.add('${skip ? 'skip' : 'run-missed'}:$runId');
      final Map<String, Object?> answered = _run(
        runId,
        skip ? 'skipped' : 'running',
        reason: skip ? 'scheduled' : 'manual',
      );
      runs = <Map<String, Object?>>[
        for (final Map<String, Object?> run in runs)
          run['id'] == runId ? answered : run,
      ];
      return json(answered, skip ? 200 : 202);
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
    if (path.startsWith('/auth/follow-ups/') && request.method == 'DELETE') {
      final String id = path.substring('/auth/follow-ups/'.length);
      calls.add('cancel-follow-up:$id');
      return json(<String, Object?>{'id': id});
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

/// The card of a due time missed while Alfred was off, for run `run-m`.
ThreadMessage _missed() => const ThreadMessage(
  id: 'note-run-m',
  role: ThreadMessageRole.agent,
  text: "Morning digest didn't run at 07:30 (Alfred was off).",
  status: ThreadMessageStatus.complete,
  createdAt: '2026-12-10T07:30:00.000Z',
  triggerNote: TriggerNoteCard(
    kind: 'missed',
    triggerId: 'trigger-1',
    runId: 'run-m',
    triggerName: 'Morning digest',
    scheduledFor: '2026-12-10T07:30:00.000Z',
    text: "Morning digest didn't run at 07:30 (Alfred was off).",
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

Map<String, Object?> _briefingSurface({
  required String agendaText,
  required bool sent,
}) => <String, Object?>{
  'surfaceId': 'surf-brief',
  'root': 'root-card',
  'components': <Object?>[
    <String, Object?>{
      'id': 'root-card',
      'component': 'Card',
      'title': 'Morning Briefing',
      'child': 'tabs',
    },
    <String, Object?>{
      'id': 'tabs',
      'component': 'Tabs',
      'tabs': <Object?>[
        <String, Object?>{
          'id': 'agenda',
          'label': 'Agenda',
          'child': 'agenda-col',
        },
        <String, Object?>{
          'id': 'tasks',
          'label': 'Tasks',
          'child': 'tasks-col',
        },
      ],
    },
    <String, Object?>{
      'id': 'agenda-col',
      'component': 'Column',
      'children': <String>['agenda-txt', 'action-btn'],
    },
    <String, Object?>{
      'id': 'agenda-txt',
      'component': 'Text',
      'text': agendaText,
    },
    <String, Object?>{
      'id': 'action-btn',
      'component': 'Button',
      'label': 'Refresh agenda',
      'action': <String, Object?>{'name': 'refresh_agenda', 'kind': 'read'},
    },
    <String, Object?>{
      'id': 'tasks-col',
      'component': 'Column',
      'children': <String>['task-check'],
    },
    <String, Object?>{
      'id': 'task-check',
      'component': 'Checkbox',
      'label': 'Send weekly summary',
      'path': 'sent',
    },
  ],
  'dataModel': <String, Object?>{'sent': sent},
};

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

    testWidgets('Run card and list show Waiting for Approval, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[
        daemon.trigger(lastRun: _run('run-10', 'waiting_approval')),
      ];
      daemon.runs = <Map<String, Object?>>[_run('run-10', 'waiting_approval')];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      expect(find.text('Waiting for Approval'), findsOneWidget);

      await _openTriggerThread(tester, harness, <ThreadMessage>[
        ThreadMessage(
          id: 'msg-run-10',
          role: ThreadMessageRole.owner,
          text: 'Summarise my day.',
          createdAt: '2026-12-10T07:30:00.000Z',
          status: ThreadMessageStatus.complete,
          triggerRun: TriggerRunCard(
            triggerId: 'trigger-1',
            runId: 'run-10',
            triggerName: 'Morning digest',
            reason: 'scheduled',
            scheduledFor: '2026-12-10T07:30:00.000Z',
          ),
        ),
      ]);
      expect(
        find.byKey(const ValueKey<String>('run-card-run-10')),
        findsOneWidget,
      );
      expect(find.text('Waiting for Approval'), findsOneWidget);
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

    testWidgets('a missed card offers Run now and Skip, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      daemon.runs = <Map<String, Object?>>[_run('run-m', 'missed')];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[_missed()]);

      expect(
        find.text("Morning digest didn't run at 07:30 (Alfred was off)."),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('note-run-run-m')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('note-skip-run-m')),
        findsOneWidget,
      );

      await tester.tap(find.byKey(const ValueKey<String>('note-run-run-m')));
      await tester.pumpAndSettle();

      expect(daemon.calls, <String>['run-missed:run-m']);
      expect(
        find.byKey(const ValueKey<String>('note-run-run-m')),
        findsNothing,
      );
      expect(find.text('Run now'), findsNWidgets(2));
    });

    testWidgets('Skip on a missed card records it skipped, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      daemon.runs = <Map<String, Object?>>[_run('run-m', 'missed')];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[_missed()]);

      await tester.tap(find.byKey(const ValueKey<String>('note-skip-run-m')));
      await tester.pumpAndSettle();

      expect(daemon.calls, <String>['skip:run-m']);
      expect(
        find.byKey(const ValueKey<String>('note-skip-run-m')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey<String>('note-answer-run-m')),
        findsOneWidget,
      );
      expect(find.text('Skipped'), findsOneWidget);
    });

    testWidgets('an answered missed card has no buttons, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      daemon.runs = <Map<String, Object?>>[_run('run-m', 'skipped')];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[_missed()]);

      expect(
        find.byKey(const ValueKey<String>('note-run-run-m')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey<String>('note-skip-run-m')),
        findsNothing,
      );
      expect(find.text('Skipped'), findsOneWidget);
    });

    testWidgets('a skipped run card says the previous run was going, on '
        '$layout', (WidgetTester tester) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[
        daemon.trigger(lastRun: _run('run-s', 'skipped')),
      ];
      daemon.runs = <Map<String, Object?>>[_run('run-s', 'skipped')];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      expect(find.text('Last run skipped'), findsOneWidget);
      await _openTriggerThread(tester, harness, <ThreadMessage>[
        const ThreadMessage(
          id: 'note-run-s',
          role: ThreadMessageRole.agent,
          text: 'Morning digest skipped its 07:30 run.',
          status: ThreadMessageStatus.complete,
          createdAt: '2026-12-10T07:30:00.000Z',
          triggerNote: TriggerNoteCard(
            kind: 'skipped',
            triggerId: 'trigger-1',
            runId: 'run-s',
            triggerName: 'Morning digest',
            scheduledFor: '2026-12-10T07:30:00.000Z',
            text:
                'Morning digest skipped its 07:30 run: the previous run was '
                'still going.',
          ),
        ),
      ]);

      expect(
        find.text(
          'Morning digest skipped its 07:30 run: the previous run was still '
          'going.',
        ),
        findsOneWidget,
      );
      expect(find.text('Skipped'), findsOneWidget);
      expect(find.byType(FilledButton), findsNothing);
    });

    testWidgets('a missed card arriving live joins the Thread, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[]);

      daemon.runs = <Map<String, Object?>>[_run('run-m', 'missed')];
      harness.socket.send(
        const DaemonDeltaMessage(
          protocolVersion: 1,
          threadId: 'trigger:trigger-1',
          seq: 2,
          event: DeltaTriggerNoteEvent(
            messageId: 'note-run-m',
            createdAt: '2026-12-10T07:30:00.000Z',
            triggerNote: TriggerNoteCard(
              kind: 'missed',
              triggerId: 'trigger-1',
              runId: 'run-m',
              triggerName: 'Morning digest',
              scheduledFor: '2026-12-10T07:30:00.000Z',
              text: "Morning digest didn't run at 07:30 (Alfred was off).",
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey<String>('note-card-run-m')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey<String>('note-run-run-m')),
        findsOneWidget,
      );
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

    Future<void> fillBasics(WidgetTester tester) async {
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
    }

    Future<void> chooseKind(WidgetTester tester, String label) async {
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-kind')),
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-kind')));
      await tester.pumpAndSettle();
      await tester.tap(find.text(label).last);
      await tester.pumpAndSettle();
    }

    Future<void> save(WidgetTester tester) async {
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-save')),
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();
    }

    Future<void> tapKey(WidgetTester tester, String key) async {
      await tester.ensureVisible(find.byKey(ValueKey<String>(key)));
      await tester.tap(find.byKey(ValueKey<String>(key)));
      await tester.pumpAndSettle();
    }

    Future<void> openAddForm(WidgetTester tester, _FakeDaemon daemon) async {
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
      await tester.pumpAndSettle();
    }

    Future<void> pickAlfred(WidgetTester tester) async {
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-agent')),
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-agent')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Alfred').last);
      await tester.pumpAndSettle();
    }

    testWidgets('the Morning Briefing template fills the form, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await openAddForm(tester, daemon);
      expect(find.text('Start from a template'), findsOneWidget);

      await tester.tap(
        find.byKey(const ValueKey<String>('trigger-template-morning-briefing')),
      );
      await tester.pumpAndSettle();
      expect(find.text('Every day at 07:30'), findsOneWidget);
      expect(find.text('Every time it runs'), findsOneWidget);
      expect(
        tester
            .widget<SwitchListTile>(
              find.byKey(const ValueKey<String>('trigger-show-content')),
            )
            .value,
        isFalse,
      );

      // Every field stays editable.
      await tester.enterText(
        find.byKey(const ValueKey<String>('trigger-name')),
        'Start of day',
      );
      await pickAlfred(tester);
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-save')),
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      expect(daemon.created, hasLength(1));
      final Map<String, Object?> request = daemon.created.single;
      expect(request['name'], 'Start of day');
      expect(request['agentId'], 'main');
      expect(request['schedule'], <String, Object?>{
        'kind': 'daily',
        'time': '07:30',
      });
      expect(request['notify'], 'always');
      expect(request['showContent'], false);
      final String instructions = request['instructions']! as String;
      expect(instructions, contains('calendar'));
      expect(instructions, contains('to-dos'));
      expect(instructions, contains('documents'));
      expect(instructions, contains('Surface'));
    });

    testWidgets('the check-in template fills the form, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await openAddForm(tester, daemon);

      await tester.tap(
        find.byKey(const ValueKey<String>('trigger-template-check-in')),
      );
      await tester.pumpAndSettle();
      expect(find.text('Every few hours'), findsOneWidget);
      expect(find.text('4 hours'), findsOneWidget);
      expect(find.text('Only when the Agent decides'), findsOneWidget);
      expect(find.byKey(const ValueKey<String>('trigger-time')), findsNothing);

      // The hours are editable.
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-every')),
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-every')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('6 hours').last);
      await tester.pumpAndSettle();
      await pickAlfred(tester);
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-save')),
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      final Map<String, Object?> request = daemon.created.single;
      expect(request['name'], 'Check-in');
      expect(request['schedule'], <String, Object?>{
        'kind': 'hourly',
        'every': 6,
      });
      expect(request['notify'], 'agent');
      expect(request['showContent'], false);
      expect(request['instructions'], contains('notify'));
    });

    testWidgets('the form schedules chosen weekdays, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
      await tester.pumpAndSettle();
      await fillBasics(tester);

      await chooseKind(tester, 'On chosen weekdays');
      // Monday to Friday start chosen; drop Tuesday and add Saturday.
      await tapKey(tester, 'trigger-weekday-2');
      await tapKey(tester, 'trigger-weekday-6');
      await save(tester);

      expect(daemon.created.single['schedule'], <String, Object?>{
        'kind': 'weekdays',
        'days': <int>[1, 3, 4, 5, 6],
        'time': '08:00',
      });
    });

    testWidgets('the form asks for at least one weekday, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
      await tester.pumpAndSettle();
      await fillBasics(tester);
      await chooseKind(tester, 'On chosen weekdays');
      for (int day = 1; day <= 5; day++) {
        await tapKey(tester, 'trigger-weekday-$day');
      }
      await save(tester);

      expect(find.text('Choose at least one weekday.'), findsOneWidget);
      expect(daemon.created, isEmpty);
    });

    testWidgets('the form schedules chosen months on the last day, on '
        '$layout', (WidgetTester tester) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
      await tester.pumpAndSettle();
      await fillBasics(tester);

      await chooseKind(tester, 'On a day of chosen months');
      final int thisMonth = DateTime.now().month;
      // The current month starts chosen; drop it, then choose January and April.
      await tapKey(tester, 'trigger-month-$thisMonth');
      await tapKey(tester, 'trigger-month-1');
      await tapKey(tester, 'trigger-month-4');
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-day')),
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-day')));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(
        find.text('Last day'),
        100,
        scrollable: find.byType(Scrollable).last,
      );
      // Bring it clear of the screen edge.
      await tester.drag(find.byType(Scrollable).last, const Offset(0, -80));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Last day').last);
      await tester.pumpAndSettle();
      await save(tester);

      expect(daemon.created.single['schedule'], <String, Object?>{
        'kind': 'monthly',
        'months': <int>[1, 4],
        'day': 'last',
        'time': '08:00',
      });
    });

    testWidgets('the form schedules a yearly date, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
      await tester.pumpAndSettle();
      await fillBasics(tester);

      await chooseKind(tester, 'Every year on a date');
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-year-month')),
      );
      await tester.tap(
        find.byKey(const ValueKey<String>('trigger-year-month')),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Jul').last);
      await tester.pumpAndSettle();
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-year-day')),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey<String>('trigger-year-day')));
      await tester.pumpAndSettle();
      // The menu opens on the day chosen so far; on a phone the 4th may be scrolled away.
      await tester.scrollUntilVisible(
        find.text('4'),
        -100,
        scrollable: find.byType(Scrollable).last,
      );
      await tester.ensureVisible(find.text('4').last);
      await tester.pumpAndSettle();
      await tester.tap(find.text('4').last);
      await tester.pumpAndSettle();
      await save(tester);

      expect(daemon.created.single['schedule'], <String, Object?>{
        'kind': 'yearly',
        'month': 7,
        'day': 4,
        'time': '08:00',
      });
    });

    testWidgets('the form schedules a one-time date and time, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
      await tester.pumpAndSettle();
      await fillBasics(tester);

      await chooseKind(tester, 'Once');
      await tapKey(tester, 'trigger-date');
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
      await save(tester);

      final DateTime tomorrow = DateTime.now().add(const Duration(days: 1));
      final String date =
          '${tomorrow.year.toString().padLeft(4, '0')}-'
          '${tomorrow.month.toString().padLeft(2, '0')}-'
          '${tomorrow.day.toString().padLeft(2, '0')}';
      expect(daemon.created.single['schedule'], <String, Object?>{
        'kind': 'once',
        'date': date,
        'time': '08:00',
      });
    });

    testWidgets('the list says Paused and the schedule kind, on $layout', (
      WidgetTester tester,
    ) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[
        daemon.trigger(
          paused: true,
          schedule: <String, Object?>{
            'kind': 'weekdays',
            'days': <int>[1, 3],
            'time': '07:30',
          },
        ),
      ];
      await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);

      expect(find.text('Paused'), findsOneWidget);
      expect(find.textContaining('Mon, Wed 07:30'), findsOneWidget);
      expect(find.textContaining('Next: paused'), findsOneWidget);
    });

    testWidgets('Pause and Resume sit next to Run now in the Thread, on '
        '$layout', (WidgetTester tester) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[]);

      await tester.tap(find.byKey(const ValueKey<String>('trigger-pause')));
      await tester.pumpAndSettle();
      expect(daemon.patched, <Map<String, Object?>>[
        <String, Object?>{'paused': true},
      ]);
      expect(find.text('Resume'), findsOneWidget);
      expect(find.textContaining('(paused)'), findsOneWidget);
      final OutlinedButton runNow = tester.widget<OutlinedButton>(
        find.byKey(const ValueKey<String>('trigger-run-now')),
      );
      expect(runNow.onPressed, isNull);

      await tester.tap(find.byKey(const ValueKey<String>('trigger-pause')));
      await tester.pumpAndSettle();
      expect(daemon.patched.last, <String, Object?>{'paused': false});
      expect(find.text('Pause'), findsOneWidget);
    });

    testWidgets('Edit reuses the form with the Trigger filled in, on '
        '$layout', (WidgetTester tester) async {
      final _FakeDaemon daemon = _FakeDaemon();
      daemon.triggers = <Map<String, Object?>>[
        daemon.trigger(
          schedule: <String, Object?>{
            'kind': 'monthly',
            'months': <int>[2, 4],
            'day': 'last',
            'time': '09:15',
          },
        ),
      ];
      final _Harness harness = await _open(tester, daemon, layout);
      await _openTriggers(tester, layout);
      await _openTriggerThread(tester, harness, <ThreadMessage>[]);

      await tester.tap(find.byKey(const ValueKey<String>('trigger-edit')));
      await tester.pumpAndSettle();
      expect(find.text('Edit Trigger'), findsOneWidget);
      expect(find.text('Summarise my day.'), findsOneWidget);
      expect(find.text('Last day'), findsWidgets);
      expect(find.text('At 09:15'), findsOneWidget);

      await tester.enterText(
        find.byKey(const ValueKey<String>('trigger-name')),
        'Month end',
      );
      await tapKey(tester, 'trigger-month-3');
      await tester.ensureVisible(
        find.byKey(const ValueKey<String>('trigger-save')),
      );
      await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
      await tester.pumpAndSettle();

      expect(daemon.patched.single, <String, Object?>{
        'name': 'Month end',
        'agentId': 'main',
        'instructions': 'Summarise my day.',
        'schedule': <String, Object?>{
          'kind': 'monthly',
          'months': <int>[2, 3, 4],
          'day': 'last',
          'time': '09:15',
        },
        'notify': 'always',
        'showContent': false,
        'postInMainChat': false,
      });
      expect(find.text('Edit Trigger'), findsNothing);
      expect(find.textContaining('Month end'), findsOneWidget);
    });
    testWidgets(
      'Also post in the main chat switch and Trigger card in main chat, on $layout',
      (WidgetTester tester) async {
        final _FakeDaemon daemon = _FakeDaemon();
        daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
        final _Harness harness = await _open(tester, daemon, layout);

        // 1. Trigger card in the main chat renders and links to the Trigger's Thread.
        harness.socket.send(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: 'main',
            seq: 1,
            event: DeltaTriggerCardEvent(
              messageId: 'entry-42',
              triggerCard: TriggerResultCard(
                triggerId: 'trigger-1',
                runId: 'run-42',
                triggerName: 'Morning Briefing',
                threadId: 'trigger:trigger-1',
                finishedAt: '2026-12-10T07:30:00.000Z',
                status: 'done',
                text: 'Two meetings today.',
              ),
              createdAt: '2026-12-10T07:30:00.000Z',
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(
          find.byKey(const ValueKey<String>('trigger-result-card-run-42')),
          findsOneWidget,
        );
        expect(find.textContaining('Morning Briefing'), findsOneWidget);
        expect(find.text('Two meetings today.'), findsOneWidget);

        await tester.tap(
          find.byKey(const ValueKey<String>('trigger-card-open-run-42')),
        );
        await tester.pumpAndSettle();
        harness.socket.send(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 2,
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
          find.byKey(const ValueKey<String>('trigger-run-now')),
          findsOneWidget,
        );

        // 2. Form switch "Also post in the main chat" sends postInMainChat: true.
        await _openTriggers(tester, layout);
        await tester.tap(find.byKey(const ValueKey<String>('trigger-add')));
        await tester.pumpAndSettle();

        await tester.enterText(
          find.byKey(const ValueKey<String>('trigger-name')),
          'Evening check',
        );
        await tester.tap(find.byKey(const ValueKey<String>('trigger-agent')));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Alfred').last);
        await tester.pumpAndSettle();
        await tester.enterText(
          find.byKey(const ValueKey<String>('trigger-instructions')),
          'Check tasks.',
        );
        final Finder mainChatSwitch = find.byKey(
          const ValueKey<String>('trigger-post-main-chat'),
        );
        await tester.ensureVisible(mainChatSwitch);
        await tester.tap(mainChatSwitch);
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const ValueKey<String>('trigger-save')));
        await tester.pumpAndSettle();

        expect(daemon.created.last['postInMainChat'], isTrue);
      },
    );

    testWidgets(
      'Pending Follow-ups show in the Thread with Cancel, on $layout',
      (WidgetTester tester) async {
        final _FakeDaemon daemon = _FakeDaemon();
        final _Harness harness = await _open(tester, daemon, layout);

        harness.socket.send(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: 'main',
            seq: 1,
            event: DeltaFollowUpsEvent(
              followUps: <FollowUp>[
                FollowUp(
                  id: 'fu-1',
                  threadId: 'main',
                  agentId: 'main',
                  dueAt: '2026-12-12T09:00:00.000Z',
                  note: 'Check parcel delivery.',
                  createdAt: '2026-12-11T16:00:00.000Z',
                ),
              ],
            ),
          ),
        );
        await tester.pumpAndSettle();

        expect(
          find.byKey(const ValueKey<String>('follow-up-fu-1')),
          findsOneWidget,
        );
        expect(find.text('Check parcel delivery.'), findsOneWidget);

        await tester.tap(
          find.byKey(const ValueKey<String>('follow-up-cancel-fu-1')),
        );
        await tester.pumpAndSettle();
        expect(daemon.calls, <String>['cancel-follow-up:fu-1']);

        harness.socket.send(
          const DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: 'main',
            seq: 2,
            event: DeltaFollowUpsEvent(followUps: <FollowUp>[]),
          ),
        );
        await tester.pumpAndSettle();
        expect(
          find.byKey(const ValueKey<String>('follow-up-fu-1')),
          findsNothing,
        );
      },
    );

    testWidgets(
      'Surfaces in a Trigger Thread render interactively, expand cleanly, and keep server actions read-only, on $layout',
      (WidgetTester tester) async {
        final _FakeDaemon daemon = _FakeDaemon();
        daemon.triggers = <Map<String, Object?>>[daemon.trigger()];
        daemon.runs = <Map<String, Object?>>[_run('run-1', 'done')];
        final _Harness harness = await _open(tester, daemon, layout);
        await _openTriggers(tester, layout);
        await _openTriggerThread(tester, harness, <ThreadMessage>[
          _card('run-1', 'scheduled', '2026-12-10T07:30:00.000Z'),
          ThreadMessage(
            id: 'surface-msg-1',
            role: ThreadMessageRole.agent,
            text: '',
            status: ThreadMessageStatus.complete,
            createdAt: '2026-12-10T07:30:02.000Z',
            surface: _briefingSurface(agendaText: '09:00 Standup', sent: false),
          ),
        ]);

        // Composer remains absent while Trigger run card and Surface render.
        expect(find.byType(TextField), findsNothing);
        expect(find.text('Morning Briefing'), findsOneWidget);
        expect(find.text('09:00 Standup'), findsOneWidget);

        // Action Buttons are disabled in read-only Trigger Threads.
        final Finder actionBtnFinder = find.widgetWithText(
          OutlinedButton,
          'Refresh agenda',
        );
        expect(actionBtnFinder, findsOneWidget);
        expect(
          tester.widget<OutlinedButton>(actionBtnFinder).onPressed,
          isNull,
        );

        // Tabs and Checklist items remain interactive locally.
        await tester.tap(find.text('Tasks'));
        await tester.pumpAndSettle();
        expect(find.text('Send weekly summary'), findsOneWidget);

        await tester.tap(find.text('Send weekly summary'));
        await tester.pumpAndSettle();
        expect(tester.widget<Checkbox>(find.byType(Checkbox)).value, isTrue);

        // Live ui_update delta merges cleanly into the Trigger Thread Surface.
        harness.socket.send(
          DaemonDeltaMessage(
            protocolVersion: 1,
            threadId: 'trigger:trigger-1',
            seq: 2,
            event: DeltaSurfaceUpdateEvent(
              updatedAt: '2026-12-10T07:30:03.000Z',
              surface: _briefingSurface(
                agendaText: '10:30 Design sync',
                sent: true,
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('Agenda'));
        await tester.pumpAndSettle();
        expect(find.text('10:30 Design sync'), findsOneWidget);

        // Expanded Surface opens on both desktop and iPhone, keeping action Buttons disabled.
        await tester.ensureVisible(find.text('Expand'));
        await tester.tap(find.text('Expand'));
        await tester.pumpAndSettle();
        expect(find.byTooltip('Close'), findsOneWidget);
        expect(
          find.text('10:30 Design sync'),
          findsNWidgets(layout == 'desktop' ? 2 : 1),
        );
        expect(
          tester
              .widget<OutlinedButton>(
                find.widgetWithText(OutlinedButton, 'Refresh agenda').last,
              )
              .onPressed,
          isNull,
        );
        await tester.tap(find.byTooltip('Close'));
        await tester.pumpAndSettle();
        expect(find.byTooltip('Close'), findsNothing);
      },
    );
  }

  test('TriggerSchedule words and encodes every kind', () {
    for (final (Map<String, Object?> json, String words)
        in <(Map<String, Object?>, String)>[
          (<String, Object?>{'kind': 'daily', 'time': '07:30'}, 'daily 07:30'),
          (
            <String, Object?>{
              'kind': 'weekdays',
              'days': <int>[1, 5],
              'time': '07:30',
            },
            'Mon, Fri 07:30',
          ),
          (
            <String, Object?>{
              'kind': 'monthly',
              'months': <int>[1, 7],
              'day': 31,
              'time': '09:00',
            },
            'day 31 of Jan, Jul 09:00',
          ),
          (
            <String, Object?>{
              'kind': 'monthly',
              'months': <int>[2],
              'day': 'last',
              'time': '09:00',
            },
            'last day of Feb 09:00',
          ),
          (
            <String, Object?>{
              'kind': 'yearly',
              'month': 7,
              'day': 4,
              'time': '08:00',
            },
            'every year on 4 Jul 08:00',
          ),
          (<String, Object?>{'kind': 'hourly', 'every': 4}, 'every 4 hours'),
          (
            <String, Object?>{
              'kind': 'once',
              'date': '2027-05-01',
              'time': '18:00',
            },
            'once on 2027-05-01 18:00',
          ),
        ]) {
      final TriggerSchedule schedule = TriggerSchedule.fromJson(json);
      expect(schedule.describe(), words);
      expect(schedule.toJson(), json);
    }
  });
}
