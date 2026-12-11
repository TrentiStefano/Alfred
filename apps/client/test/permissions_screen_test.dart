import 'dart:async';
import 'dart:convert';

import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/app.dart';
import 'package:alfred_client/profile_client.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter_test/flutter_test.dart';

import 'rendered_shape.dart';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

/// The daemon's end of one WebSocket: it reads what the app sends and pushes
/// daemon messages.
class _FakeDaemonSocket extends StreamChannelMixin<Object?>
    implements WebSocketChannel {
  _FakeDaemonSocket()
    : _controller = StreamChannelController<Object?>(sync: true);

  final StreamChannelController<Object?> _controller;

  void send(DaemonMessage message) {
    _controller.local.sink.add(jsonEncode(message.toJson()));
  }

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

class _MemorySessionStorage implements ProfileSessionStorage {
  _MemorySessionStorage(this.token);

  String? token;

  @override
  Future<String?> read(String key) async => token;

  @override
  Future<void> write(String key, String? token) async {
    this.token = token;
  }
}

/// A fake daemon's Approval rules, served over `/auth/permissions`.
class _FakeRules {
  _FakeRules({required this.owner});

  final bool owner;
  final List<Map<String, Object?>> changes = <Map<String, Object?>>[];
  String? saveNoteBaseline;
  bool saveNoteOwnerExplicit = false;
  bool saveNoteStandingAllowed = false;
  bool saveNoteStanding = false;
  bool saveNoteStandingUnattended = false;

  /// Other Profiles with a Standing Approval for saving notes, as the Owner
  /// sees them.
  final List<String> saveNoteStandingProfiles = <String>[];

  /// The rule-change history this viewer may read, oldest first.
  final List<Map<String, Object?>> history = <Map<String, Object?>>[];

  /// Whether the viewer has yet to dismiss its one-time notice to grant its
  /// Shopping List Standing Approval again.
  bool regrantNotice = false;

  /// The requests that dismissed that notice, by path.
  final List<String> regrantDismissals = <String>[];

  /// Whether the daemon has a remote Connector, "Example archive", whose Tools
  /// the Owner has yet to classify.
  bool archive = false;

  /// The archive Tools' baselines by name, once accepted or set.
  final Map<String, String> archiveBaselines = <String, String>{};

  /// The connectors named in accept-suggestions requests.
  final List<String> acceptedConnectors = <String>[];

  /// Whether the archive's Tool "Merge documents" has left its server.
  bool mergeGone = false;

  /// Whether the archive's server is down, so its Tools can't be used now.
  bool archiveDown = false;

  Map<String, Object?> _archiveTool(
    String name,
    String label, {
    String? suggested,
    bool available = true,
    String? unavailableReason,
  }) {
    final String? baseline = archiveBaselines[name];
    return <String, Object?>{
      'tool': name,
      'label': label,
      'available': available,
      'unavailableReason': ?unavailableReason,
      'governed': true,
      'builtInRisk': 'destructive',
      'source': <String, Object?>{
        'kind': 'connector',
        'name': 'Example archive',
      },
      'unclassified': baseline == null,
      if (baseline == null && suggested != null) 'suggestedRisk': suggested,
      'baseline': baseline,
      'ownerExplicit': false,
      'effectiveRisk': baseline ?? 'destructive',
      'ownRisk': null,
      'profileRisks': <Object?>[],
      'standingAllowed': false,
      'standingApproval': false,
      if (owner) 'standingApprovals': <String>[],
      'agents': <Object?>[],
    };
  }

  List<Map<String, Object?>> get _archiveTools => <Map<String, Object?>>[
    _archiveTool(
      'archive_search_documents',
      'Search documents',
      suggested: 'read',
      available: !archiveDown,
      unavailableReason: archiveDown
          ? "Example archive can't be reached right now."
          : null,
    ),
    _archiveTool('archive_tag_document', 'Tag document', suggested: 'write'),
    _archiveTool('archive_mystery_action', 'Mystery action'),
    if (mergeGone)
      _archiveTool(
        'archive_merge_documents',
        'Merge documents',
        available: false,
      ),
  ];

  Map<String, Object?> get _deleteNote => <String, Object?>{
    'tool': 'alfred_delete_note',
    'label': 'Delete a note',
    'available': true,
    'governed': true,
    'builtInRisk': 'destructive',
    'source': <String, Object?>{'kind': 'module', 'name': 'Notes demo'},
    'baseline': null,
    'ownerExplicit': false,
    'effectiveRisk': 'destructive',
    'ownRisk': null,
    'profileRisks': <Object?>[],
    'standingAllowed': true,
    'standingApproval': false,
    if (owner) 'standingApprovals': <String>[],
    'agents': <Object?>[
      <String, Object?>{'id': 'main', 'name': 'Alfred'},
    ],
  };

  /// The signed-in Profile's own stricter level for "Save a note".
  String? saveNoteOwnRisk;

  /// Another Profile's stricter level for "Save a note", seen by the Owner.
  String? memberSaveNoteRisk;

  static const List<String> _order = <String>['read', 'write', 'destructive'];

  Map<String, Object?> get _saveNote {
    final String base = saveNoteBaseline ?? 'write';
    final String? own = saveNoteOwnRisk;
    return <String, Object?>{
      'tool': 'alfred_save_note',
      'label': 'Save a note',
      'available': true,
      'governed': true,
      'builtInRisk': 'write',
      'source': <String, Object?>{'kind': 'module', 'name': 'Notes demo'},
      'baseline': saveNoteBaseline,
      'ownerExplicit': saveNoteOwnerExplicit,
      'effectiveRisk': own != null && _order.indexOf(own) > _order.indexOf(base)
          ? own
          : base,
      'ownRisk': own,
      'profileRisks': <Object?>[
        if (owner && memberSaveNoteRisk != null)
          <String, Object?>{
            'profile': 'example-member',
            'risk': memberSaveNoteRisk,
          },
      ],
      'standingAllowed': saveNoteStandingAllowed,
      'standingApproval': saveNoteStanding,
      'standingUnattended': saveNoteStandingUnattended,
      if (owner) 'standingApprovals': saveNoteStandingProfiles,
      'agents': <Object?>[
        <String, Object?>{'id': 'main', 'name': 'Alfred'},
      ],
    };
  }

  Map<String, Object?> get _search => <String, Object?>{
    'tool': 'searxng_web_search',
    'label': 'Search the web',
    'available': true,
    'governed': true,
    'builtInRisk': 'read',
    'source': <String, Object?>{'kind': 'connector', 'name': 'SearXNG'},
    'agents': <Object?>[
      <String, Object?>{'id': 'main', 'name': 'Alfred'},
      <String, Object?>{'id': 'research', 'name': 'Research'},
    ],
    'baseline': null,
    'ownerExplicit': false,
    'effectiveRisk': 'read',
    'standingAllowed': false,
    'standingApproval': false,
    if (owner) 'standingApprovals': <String>[],
    'ownRisk': null,
    'profileRisks': <Object?>[],
  };

  /// A Shopping List Tool the rules never route: its batch asks when added.
  Map<String, Object?> get _findLists => <String, Object?>{
    'tool': 'shopping_list_find',
    'label': 'Find Shopping Lists',
    'available': true,
    'governed': false,
    'builtInRisk': 'read',
    'source': <String, Object?>{'kind': 'module', 'name': 'Shopping List'},
    'agents': <Object?>[],
    'baseline': null,
    'ownerExplicit': false,
    'effectiveRisk': 'read',
    'standingAllowed': false,
    'standingApproval': false,
    if (owner) 'standingApprovals': <String>[],
    'ownRisk': null,
    'profileRisks': <Object?>[],
  };

  Map<String, Object?> get _retired => <String, Object?>{
    'tool': 'example_retired_tool',
    'label': 'example_retired_tool',
    'available': false,
    'agents': <Object?>[],
    'governed': true,
    'baseline': null,
    'ownerExplicit': true,
    'effectiveRisk': 'destructive',
    'standingAllowed': false,
    'standingApproval': false,
    if (owner) 'standingApprovals': <String>[],
    'ownRisk': null,
    'profileRisks': <Object?>[],
  };

  http.Response handle(http.Request request) {
    switch (request.url.path) {
      case '/auth/session':
        return http.Response(
          jsonEncode(<String, Object?>{
            'username': owner ? 'fixture-owner' : 'example-member',
            'owner': owner,
            'passwordChangeRequired': false,
          }),
          200,
        );
      case '/auth/permissions':
        return http.Response(
          jsonEncode(<String, Object?>{
            'tools': <Object?>[
              _saveNote,
              _deleteNote,
              _findLists,
              _search,
              if (archive) ..._archiveTools,
              _retired,
            ],
            'regrantNotice': regrantNotice,
          }),
          200,
        );
      case '/auth/permissions/regrant-notice':
        regrantNotice = false;
        regrantDismissals.add(request.url.path);
        return http.Response('{"regrantNotice":false}', 200);
      case '/auth/shopping-list':
        if (request.method == 'POST') {
          return http.Response('{"error":"invalid_item_change"}', 400);
        }
        return http.Response(
          jsonEncode(<String, Object?>{
            'enabled': true,
            'access': 'edit',
            'pinned': false,
            'pinSuggested': false,
            'regrantNotice': regrantNotice,
            'lists': <Object?>[
              <String, Object?>{
                'id': 'shared',
                'name': 'Shared list',
                'kind': 'shared',
              },
            ],
            'activeListId': 'shared',
            'items': <Object?>[],
          }),
          200,
        );
      case '/auth/shopping-list/operations':
        return http.Response('{"operations":[]}', 200);
      case '/auth/shopping-list/settings':
        return http.Response('{"enabled":true,"profiles":[]}', 200);
      case '/auth/profiles':
        return http.Response('[]', 200);
      case '/auth/permissions/rules':
        final Map<String, Object?> change =
            jsonDecode(request.body) as Map<String, Object?>;
        changes.add(change);
        if (change['kind'] == 'standing_approval') {
          final bool granted = change['granted']! as bool;
          if (!granted) saveNoteStandingUnattended = false;
          if (change['profile'] != null) {
            if (!owner) {
              return http.Response('{"error":"rule_owner_only"}', 403);
            }
            if (granted) {
              return http.Response('{"error":"rule_not_allowed"}', 403);
            }
            saveNoteStandingProfiles.remove(change['profile']);
          } else if (granted && !saveNoteStandingAllowed) {
            return http.Response('{"error":"rule_not_allowed"}', 403);
          } else {
            saveNoteStanding = granted;
          }
          return http.Response(
            jsonEncode(<String, Object?>{'tool': _saveNote}),
            200,
          );
        }
        if (change['kind'] == 'profile_risk_level') {
          final String? risk = change['risk'] as String?;
          final String floor = saveNoteBaseline ?? 'write';
          if (risk != null && _order.indexOf(risk) < _order.indexOf(floor)) {
            return http.Response('{"error":"rule_below_baseline"}', 409);
          }
          saveNoteOwnRisk = risk;
        } else if (change['kind'] == 'standing_unattended') {
          saveNoteStandingUnattended = change['allowed']! as bool;
        } else if (!owner) {
          return http.Response('{"error":"rule_owner_only"}', 403);
        } else if (change['kind'] == 'standing_allowed') {
          saveNoteStandingAllowed = change['allowed']! as bool;
        } else if (change['kind'] == 'risk_level') {
          saveNoteBaseline = change['risk'] as String?;
        } else {
          saveNoteOwnerExplicit = change['required']! as bool;
        }
        return http.Response(
          jsonEncode(<String, Object?>{'tool': _saveNote}),
          200,
        );
      case '/auth/permissions/accept-suggestions':
        final Map<String, Object?> body =
            jsonDecode(request.body) as Map<String, Object?>;
        if (!owner) {
          return http.Response('{"error":"rule_owner_only"}', 403);
        }
        acceptedConnectors.add(body['connector']! as String);
        final List<String> accepted = <String>[
          for (final Map<String, Object?> tool in _archiveTools)
            if (tool['suggestedRisk'] case final String risk)
              () {
                archiveBaselines[tool['tool']! as String] = risk;
                return tool['tool']! as String;
              }(),
        ];
        return http.Response(
          jsonEncode(<String, Object?>{
            'tools': <Object?>[
              for (final Map<String, Object?> tool in _archiveTools)
                if (accepted.contains(tool['tool'])) tool,
            ],
          }),
          200,
        );
      case '/auth/permissions/history':
        return http.Response(
          jsonEncode(<String, Object?>{'changes': history}),
          200,
        );
      case '/auth/agents/main/appearance':
        return http.Response('null', 200);
      case '/auth/shopping-list/drafts':
        return http.Response('{"surfaces":[]}', 200);
      default:
        return http.Response('{}', 200);
    }
  }
}

const Map<String, Size> _viewports = <String, Size>{
  'desktop': Size(1280, 800),
  'iPhone': Size(390, 844),
};

/// Pumps Alfred signed in to [rules]' daemon, connected, on the Thread.
Future<_FakeDaemonSocket> _pumpSignedIn(
  WidgetTester tester,
  _FakeRules rules,
  Size viewport,
) async {
  tester.view.physicalSize = viewport;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final _FakeDaemonSocket socket = _FakeDaemonSocket();
  await tester.pumpWidget(
    AlfredApp(
      daemonBaseUri: Uri.parse('https://alfred.example'),
      profileStorage: _MemorySessionStorage('session-token'),
      httpClient: MockClient((http.Request request) async {
        return rules.handle(request);
      }),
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
  return socket;
}

/// Opens Settings the way each layout offers it, then the Permissions page.
Future<void> _openPermissions(WidgetTester tester, String layout) async {
  if (layout == 'desktop') {
    await tester.tap(find.text('Settings'));
  } else {
    await tester.tap(find.byTooltip('Navigation'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Settings'));
  }
  await tester.pumpAndSettle();
  await tester.tap(find.text('Permissions'));
  await tester.pumpAndSettle();
}

/// Scrolls the Permissions page until [label] is on screen.
Future<void> _scrollTo(WidgetTester tester, String label) async {
  await tester.scrollUntilVisible(
    find.text(label),
    200,
    scrollable: find.byType(Scrollable).last,
  );
  await tester.pumpAndSettle();
}

Finder _toolCard(String label) =>
    find.ancestor(of: find.text(label), matching: find.byType(Card));

void main() {
  for (final MapEntry<String, Size> viewport in _viewports.entries) {
    testWidgets(
      'a Connector that is down shows its Tools as Unavailable with the reason on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: true)
          ..archive = true
          ..archiveDown = true;
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);
        await _scrollTo(tester, 'Search documents');

        final Finder card = _toolCard('Search documents');
        expect(
          find.descendant(of: card, matching: find.text('Unavailable')),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: card,
            matching: find.text("Example archive can't be reached right now."),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(of: card, matching: find.text('Not available')),
          findsNothing,
        );
      },
    );

    testWidgets(
      'the Owner sees unclassified Connector Tools with suggestions and accepts them on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: true)
          ..archive = true
          ..mergeGone = true
          ..archiveBaselines['archive_merge_documents'] = 'write';
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);
        await _scrollTo(tester, 'Search documents');

        expect(
          find.descendant(
            of: _toolCard('Search documents'),
            matching: find.text('Unclassified'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: _toolCard('Search documents'),
            matching: find.text('Suggested: read'),
          ),
          findsOneWidget,
        );
        await _scrollTo(tester, 'Mystery action');
        expect(
          find.descendant(
            of: _toolCard('Mystery action'),
            matching: find.text('Unclassified'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: _toolCard('Mystery action'),
            matching: find.textContaining('Suggested:'),
          ),
          findsNothing,
        );
        await _scrollTo(tester, 'Merge documents');
        expect(
          find.descendant(
            of: _toolCard('Merge documents'),
            matching: find.text('Not available'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: _toolCard('Merge documents'),
            matching: find.text('Unclassified'),
          ),
          findsNothing,
        );

        final Finder accept = find.byKey(
          const ValueKey<String>('accept-suggestions-Example archive'),
        );
        await tester.scrollUntilVisible(
          accept,
          -200,
          scrollable: find.byType(Scrollable).last,
        );
        await tester.pumpAndSettle();
        await tester.tap(accept);
        await tester.pumpAndSettle();

        expect(rules.acceptedConnectors, <String>['Example archive']);
        await _scrollTo(tester, 'Search documents');
        expect(
          find.descendant(
            of: _toolCard('Search documents'),
            matching: find.text('Unclassified'),
          ),
          findsNothing,
        );
        await _scrollTo(tester, 'Mystery action');
        expect(
          find.descendant(
            of: _toolCard('Mystery action'),
            matching: find.text('Unclassified'),
          ),
          findsOneWidget,
        );
        expect(accept, findsNothing);
      },
    );
  }

  testWidgets('a Profile does not get Accept suggested levels', (
    WidgetTester tester,
  ) async {
    final _FakeRules rules = _FakeRules(owner: false)..archive = true;
    await _pumpSignedIn(tester, rules, _viewports['desktop']!);
    await _openPermissions(tester, 'desktop');
    await _scrollTo(tester, 'Search documents');

    expect(
      find.byKey(const ValueKey<String>('accept-suggestions-Example archive')),
      findsNothing,
    );
    expect(
      find.descendant(
        of: _toolCard('Search documents'),
        matching: find.text('Unclassified'),
      ),
      findsOneWidget,
    );
  });

  for (final MapEntry<String, Size> viewport in _viewports.entries) {
    testWidgets(
      'the Owner sees every Tool by source and changes its rules on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: true)
          ..memberSaveNoteRisk = 'destructive';
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);

        expect(find.text('Notes demo'), findsOneWidget);
        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text('Stricter for example-member: destructive'),
          ),
          findsOneWidget,
        );
        expect(find.byKey(const ValueKey<String>('own-risk')), findsNothing);
        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text('Built-in Risk level: write'),
          ),
          findsOneWidget,
        );
        await tester.tap(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.byType(DropdownButton<String>),
          ),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('read').last);
        await tester.pumpAndSettle();
        expect(rules.changes.last, <String, Object?>{
          'kind': 'risk_level',
          'tool': 'alfred_save_note',
          'risk': 'read',
        });
        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text('Applies now: read'),
          ),
          findsOneWidget,
        );

        await tester.tap(find.text('Reset to built-in'));
        await tester.pumpAndSettle();
        expect(rules.changes.last, <String, Object?>{
          'kind': 'risk_level',
          'tool': 'alfred_save_note',
          'risk': null,
        });

        await tester.tap(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.byKey(
              const ValueKey<String>('owner-explicit-alfred_save_note'),
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(rules.changes.last, <String, Object?>{
          'kind': 'owner_explicit',
          'tool': 'alfred_save_note',
          'required': true,
        });

        await _scrollTo(tester, 'SearXNG');
        expect(find.text('SearXNG'), findsOneWidget);
        await _scrollTo(tester, 'example_retired_tool');
        expect(
          find.descendant(
            of: _toolCard('example_retired_tool'),
            matching: find.text('Not available'),
          ),
          findsOneWidget,
        );
      },
    );

    testWidgets('a Profile sees the rules read-only on ${viewport.key}', (
      WidgetTester tester,
    ) async {
      final _FakeRules rules = _FakeRules(owner: false);
      await _pumpSignedIn(tester, rules, viewport.value);
      await _openPermissions(tester, viewport.key);

      expect(
        find.textContaining(
          'Only the Owner can change the rules for every Profile.',
        ),
        findsOne,
      );
      expect(
        find.descendant(
          of: _toolCard('Save a note'),
          matching: find.text('Applies to your calls: write'),
        ),
        findsOneWidget,
      );
      final Switch ownerExplicit = tester.widget<Switch>(
        find.descendant(
          of: _toolCard('Save a note'),
          matching: find.byKey(
            const ValueKey<String>('owner-explicit-alfred_save_note'),
          ),
        ),
      );
      expect(ownerExplicit.onChanged, isNull);
      final DropdownButton<String> level = tester
          .widget<DropdownButton<String>>(
            find
                .descendant(
                  of: _toolCard('Save a note'),
                  matching: find.byType(DropdownButton<String>),
                )
                .first,
          );
      expect(level.onChanged, isNull);
      expect(find.text('Reset to built-in'), findsNothing);
      await _scrollTo(tester, 'example_retired_tool');
      expect(
        find.descendant(
          of: _toolCard('example_retired_tool'),
          matching: find.text('Not available'),
        ),
        findsOneWidget,
      );
    });

    testWidgets(
      'a Profile makes a Tool stricter for its own calls and resets it on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: false);
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);

        final Finder ownLevel = find.descendant(
          of: _toolCard('Save a note'),
          matching: find.byKey(const ValueKey<String>('own-risk')),
        );
        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text(
              "Lower levels aren't available: the level for every Profile is write.",
            ),
          ),
          findsOneWidget,
        );
        expect(find.text('Use the level for every Profile'), findsNothing);

        await tester.ensureVisible(ownLevel);
        await tester.tap(ownLevel);
        await tester.pumpAndSettle();
        final DropdownMenuItem<String> read = tester
            .widget<DropdownMenuItem<String>>(
              find
                  .byWidgetPredicate(
                    (Widget widget) =>
                        widget is DropdownMenuItem<String> &&
                        widget.value == 'read',
                  )
                  .last,
            );
        expect(read.enabled, isFalse);
        await tester.tap(find.text('destructive').last);
        await tester.pumpAndSettle();

        expect(rules.changes.last, <String, Object?>{
          'kind': 'profile_risk_level',
          'tool': 'alfred_save_note',
          'risk': 'destructive',
        });
        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text('Applies to your calls: destructive'),
          ),
          findsOneWidget,
        );

        await tester.ensureVisible(
          find.text('Use the level for every Profile'),
        );
        await tester.tap(find.text('Use the level for every Profile'));
        await tester.pumpAndSettle();
        expect(rules.changes.last, <String, Object?>{
          'kind': 'profile_risk_level',
          'tool': 'alfred_save_note',
          'risk': null,
        });
        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text('Applies to your calls: write'),
          ),
          findsOneWidget,
        );
      },
    );
  }

  testWidgets('each Tool names the Agents that have it', (
    WidgetTester tester,
  ) async {
    await _pumpSignedIn(
      tester,
      _FakeRules(owner: false),
      _viewports['desktop']!,
    );
    await _openPermissions(tester, 'desktop');

    expect(
      find.descendant(
        of: _toolCard('Save a note'),
        matching: find.text('Available to Alfred'),
      ),
      findsOneWidget,
    );
    await _scrollTo(tester, 'Find Shopping Lists');
    expect(
      find.descendant(
        of: _toolCard('Find Shopping Lists'),
        matching: find.text('None of your Agents has this Tool.'),
      ),
      findsOneWidget,
    );
    await _scrollTo(tester, 'Search the web');
    expect(
      find.descendant(
        of: _toolCard('Search the web'),
        matching: find.text('Available to Alfred and Research'),
      ),
      findsOneWidget,
    );
    // A Tool the daemon doesn't install names no Agent.
    await _scrollTo(tester, 'example_retired_tool');
    expect(
      find.descendant(
        of: _toolCard('example_retired_tool'),
        matching: find.textContaining('Agent'),
      ),
      findsNothing,
    );
  });

  testWidgets('the page shows a rule another device changed, live', (
    WidgetTester tester,
  ) async {
    final _FakeRules rules = _FakeRules(owner: false);
    final _FakeDaemonSocket socket = await _pumpSignedIn(
      tester,
      rules,
      _viewports['iPhone']!,
    );
    await _openPermissions(tester, 'iPhone');
    expect(
      find.descendant(
        of: _toolCard('Save a note'),
        matching: find.text('Applies to your calls: write'),
      ),
      findsOneWidget,
    );

    rules.saveNoteBaseline = 'destructive';
    socket.send(
      const DaemonRulesChangedMessage(
        protocolVersion: 1,
        change: RuleChange(
          id: 1,
          at: '2026-12-08T09:00:00.000Z',
          actor: 'fixture-owner',
          tool: 'alfred_save_note',
          kind: 'risk_level',
          profile: null,
          from: null,
          to: 'destructive',
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(
      find.descendant(
        of: _toolCard('Save a note'),
        matching: find.text('Applies to your calls: destructive'),
      ),
      findsOneWidget,
    );
  });

  for (final MapEntry<String, Size> viewport in _viewports.entries) {
    testWidgets(
      'the Owner reads every rule change, newest first, on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: true);
        rules.history.addAll(<Map<String, Object?>>[
          _historyEntry(
            1,
            actor: null,
            tool: 'alfred_delete_note',
            kind: 'owner_explicit',
            from: false,
            to: true,
          ),
          _historyEntry(
            2,
            actor: 'fixture-owner',
            tool: 'alfred_save_note',
            kind: 'risk_level',
            from: null,
            to: 'destructive',
          ),
          _historyEntry(
            3,
            actor: 'example-member',
            tool: 'alfred_save_note',
            kind: 'risk_level',
            profile: 'example-member',
            from: 'read',
            to: null,
          ),
        ]);
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);
        await _scrollToEntry(tester, 1);

        expect(find.text('Change history'), findsOneWidget);
        // A migration changed this rule, so Alfred is its actor.
        final Finder migration = _historyEntryFinder(1);
        expect(_entryText(migration, 'Alfred'), findsOneWidget);
        expect(_entryText(migration, 'Owner explicit Approval'), findsOne);
        expect(_entryText(migration, 'off → on'), findsOneWidget);
        expect(
          _entryText(_historyEntryFinder(2), 'default → destructive'),
          findsOneWidget,
        );
        expect(
          _entryText(_historyEntryFinder(2), 'For every Profile'),
          findsOne,
        );
        expect(
          _entryText(_historyEntryFinder(3), 'For example-member'),
          findsOneWidget,
        );
        expect(
          tester.getTopLeft(_historyEntryFinder(3)).dy,
          lessThan(tester.getTopLeft(_historyEntryFinder(2)).dy),
        );
        expect(
          tester.getTopLeft(_historyEntryFinder(2)).dy,
          lessThan(tester.getTopLeft(migration).dy),
        );
      },
    );

    testWidgets(
      'a Profile reads the changes that affect it on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: false);
        rules.history.add(
          _historyEntry(
            1,
            actor: 'fixture-owner',
            tool: 'alfred_save_note',
            kind: 'risk_level',
            from: 'write',
            to: 'destructive',
          ),
        );
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);
        await _scrollToEntry(tester, 1);

        final Finder entry = _historyEntryFinder(1);
        expect(_entryText(entry, 'Save a note'), findsOneWidget);
        expect(_entryText(entry, 'fixture-owner'), findsOneWidget);
        expect(_entryText(entry, 'write → destructive'), findsOneWidget);
      },
    );
  }

  for (final MapEntry<String, Size> viewport in _viewports.entries) {
    testWidgets(
      "the Owner allows Standing Approval and revokes a Profile's on ${viewport.key}",
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: true);
        rules.saveNoteStandingProfiles.add('example-member');
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);

        await _tapVisible(tester, _standingAllowedSwitch);
        expect(rules.changes.last, <String, Object?>{
          'kind': 'standing_allowed',
          'tool': 'alfred_save_note',
          'allowed': true,
        });
        expect(tester.widget<Switch>(_standingAllowedSwitch).value, isTrue);

        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text('example-member'),
          ),
          findsOneWidget,
        );
        await _tapVisible(
          tester,
          find.byKey(
            const ValueKey<String>(
              'revoke-standing-alfred_save_note-example-member',
            ),
          ),
        );
        expect(rules.changes.last, <String, Object?>{
          'kind': 'standing_approval',
          'tool': 'alfred_save_note',
          'profile': 'example-member',
          'granted': false,
        });
        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text('example-member'),
          ),
          findsNothing,
        );
      },
    );

    testWidgets(
      'a Profile grants and revokes its own Standing Approval on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: false);
        rules.saveNoteStandingAllowed = true;
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);
        expect(_standingAllowedSwitch, findsNothing);

        await _tapVisible(tester, _ownStandingSwitch);
        expect(rules.changes.last, <String, Object?>{
          'kind': 'standing_approval',
          'tool': 'alfred_save_note',
          'granted': true,
        });
        expect(tester.widget<Switch>(_ownStandingSwitch).value, isTrue);

        await _tapVisible(tester, _ownStandingSwitch);
        expect(rules.changes.last, <String, Object?>{
          'kind': 'standing_approval',
          'tool': 'alfred_save_note',
          'granted': false,
        });
        expect(tester.widget<Switch>(_ownStandingSwitch).value, isFalse);
      },
    );

    testWidgets(
      'the page explains why Standing Approval is unavailable on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: false);
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);

        await tester.ensureVisible(_ownStandingSwitch);
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text(
              "The Owner hasn't allowed Standing Approval for this Tool.",
            ),
          ),
          findsOneWidget,
        );
        expect(tester.widget<Switch>(_ownStandingSwitch).onChanged, isNull);

        final Finder deleteSwitch = find.byKey(
          const ValueKey<String>('standing-approval-alfred_delete_note'),
        );
        await _scrollTo(tester, 'Delete a note');
        await tester.ensureVisible(deleteSwitch);
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: _toolCard('Delete a note'),
            matching: find.text('Destructive calls always ask.'),
          ),
          findsOneWidget,
        );
        expect(tester.widget<Switch>(deleteSwitch).onChanged, isNull);

        final Finder searchSwitch = find.byKey(
          const ValueKey<String>('standing-approval-searxng_web_search'),
        );
        debugPrint(
          'found: ${find.text('Search the web').evaluate().length} ${find.text('SearXNG').evaluate().length} ${find.textContaining('Available').evaluate().map((e) => (e.widget as Text).data).toList()}',
        );
        await _scrollTo(tester, 'Search the web');
        await tester.ensureVisible(searchSwitch);
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: _toolCard('Search the web'),
            matching: find.text('Read Tools never ask.'),
          ),
          findsOneWidget,
        );
        expect(tester.widget<Switch>(searchSwitch).onChanged, isNull);
      },
    );

    testWidgets(
      "a Profile's Standing Approval shows as not applied while the Owner "
      'has turned Standing Approval off on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: false)
          ..saveNoteStanding = true;
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);

        await tester.ensureVisible(_ownStandingSwitch);
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: _toolCard('Save a note'),
            matching: find.text(
              'Not applied: the Owner turned off Standing Approval for this Tool.',
            ),
          ),
          findsOneWidget,
        );
        // It can still be revoked.
        await _tapVisible(tester, _ownStandingSwitch);
        expect(rules.changes.last, <String, Object?>{
          'kind': 'standing_approval',
          'tool': 'alfred_save_note',
          'granted': false,
        });
      },
    );

    testWidgets('the Owner cannot set rules that never apply to a read Tool on '
        '${viewport.key}', (WidgetTester tester) async {
      final _FakeRules rules = _FakeRules(owner: true);
      await _pumpSignedIn(tester, rules, viewport.value);
      await _openPermissions(tester, viewport.key);

      debugPrint(
        'found: ${find.text('Search the web').evaluate().length} ${find.text('SearXNG').evaluate().length} ${find.textContaining('Available').evaluate().map((e) => (e.widget as Text).data).toList()}',
      );
      await _scrollTo(tester, 'Search the web');
      for (final String key in <String>[
        'owner-explicit-searxng_web_search',
        'standing-allowed-searxng_web_search',
      ]) {
        final Finder control = find.byKey(ValueKey<String>(key));
        await tester.ensureVisible(control);
        await tester.pumpAndSettle();
        expect(tester.widget<Switch>(control).onChanged, isNull);
      }
      expect(
        find.descendant(
          of: _toolCard('Search the web'),
          matching: find.text('Read Tools never ask.'),
        ),
        findsWidgets,
      );
    });

    testWidgets(
      'a Shopping List Tool the rules never route offers no rule controls on '
      '${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: true);
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);

        await _scrollTo(tester, 'Find Shopping Lists');
        final Finder card = _toolCard('Find Shopping Lists');
        expect(
          find.descendant(
            of: card,
            matching: find.text(
              'The Shopping List asks when a batch is added, so these rules '
              "don't apply to this Tool.",
            ),
          ),
          findsOneWidget,
        );
        for (final Switch control in tester.widgetList<Switch>(
          find.descendant(of: card, matching: find.byType(Switch)),
        )) {
          expect(control.onChanged, isNull);
        }
        expect(
          tester
              .widget<DropdownButton<String>>(
                find.descendant(
                  of: card,
                  matching: find.byType(DropdownButton<String>),
                ),
              )
              .onChanged,
          isNull,
        );
      },
    );
  }

  testWidgets('a change to a Tool Alfred no longer registers shows its name', (
    WidgetTester tester,
  ) async {
    final _FakeRules rules = _FakeRules(owner: true);
    rules.history.add(
      _historyEntry(
        1,
        actor: 'fixture-owner',
        tool: 'example_retired_tool',
        kind: 'risk_level',
        from: null,
        to: 'write',
      ),
    );
    await _pumpSignedIn(tester, rules, _viewports['desktop']!);
    await _openPermissions(tester, 'desktop');
    await _scrollToEntry(tester, 1);

    expect(
      _entryText(_historyEntryFinder(1), 'example_retired_tool'),
      findsOneWidget,
    );
  });

  testWidgets('a new rule change reaches the open history live', (
    WidgetTester tester,
  ) async {
    final _FakeRules rules = _FakeRules(owner: false);
    final _FakeDaemonSocket socket = await _pumpSignedIn(
      tester,
      rules,
      _viewports['iPhone']!,
    );
    await _openPermissions(tester, 'iPhone');
    await _scrollTo(tester, 'No rule changes yet.');

    final Map<String, Object?> change = _historyEntry(
      1,
      actor: 'fixture-owner',
      tool: 'alfred_save_note',
      kind: 'owner_explicit',
      from: false,
      to: true,
    );
    rules.history.add(change);
    socket.send(
      DaemonRulesChangedMessage(
        protocolVersion: 1,
        change: RuleChange.fromJsonObject(change),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('No rule changes yet.'), findsNothing);
    expect(_entryText(_historyEntryFinder(1), 'off → on'), findsOneWidget);
  });

  for (final MapEntry<String, Size> viewport in _viewports.entries) {
    testWidgets(
      'a Profile whose per-list Standing Approval was removed is told once on Permissions on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: false)..regrantNotice = true;
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);

        expect(_regrantNotice, findsOneWidget);
        await tester.tap(
          find.descendant(of: _regrantNotice, matching: find.text('Dismiss')),
        );
        await tester.pumpAndSettle();
        expect(rules.regrantDismissals, <String>[
          '/auth/permissions/regrant-notice',
        ]);
        expect(_regrantNotice, findsNothing);

        // A later visit reads the rules again and the notice stays gone.
        await tester.tap(find.byTooltip('Back'));
        await tester.pumpAndSettle();
        if (viewport.key == 'desktop') {
          await tester.tap(find.text('Permissions'));
        } else {
          await _openPermissions(tester, viewport.key);
        }
        await tester.pumpAndSettle();
        expect(
          find.byKey(const ValueKey<String>('permissions-page')),
          findsOne,
        );
        expect(_regrantNotice, findsNothing);
      },
    );

    testWidgets(
      'the Shopping List tells the Profile to grant again and links to Permissions on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: false)..regrantNotice = true;
        await _pumpSignedIn(tester, rules, viewport.value);
        if (viewport.value.width < 720) {
          await tester.dragFrom(
            Offset(viewport.value.width - 1, 400),
            const Offset(-250, 0),
          );
          await tester.pumpAndSettle();
          await tester.tap(find.text('Shopping List').last);
        } else {
          await tester.tap(find.byTooltip('Shopping List'));
        }
        await tester.pumpAndSettle();

        expect(_regrantNotice, findsOneWidget);
        expect(
          find.text('Standing Approval for Agent additions'),
          findsNothing,
        );
        await tester.tap(
          find.descendant(
            of: _regrantNotice,
            matching: find.text('Open Permissions'),
          ),
        );
        await tester.pumpAndSettle();
        expect(
          find.byKey(const ValueKey<String>('permissions-page')),
          findsOne,
        );

        await tester.tap(
          find.descendant(of: _regrantNotice, matching: find.text('Dismiss')),
        );
        await tester.pumpAndSettle();
        expect(rules.regrantDismissals, <String>[
          '/auth/permissions/regrant-notice',
        ]);
        expect(_regrantNotice, findsNothing);
      },
    );

    testWidgets(
      "the Owner's Shopping List settings link to Permissions on ${viewport.key}",
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: true);
        await _pumpSignedIn(tester, rules, viewport.value);
        if (viewport.key == 'iPhone') {
          await tester.tap(find.byTooltip('Navigation'));
          await tester.pumpAndSettle();
          await tester.tap(find.text('Profile'));
        } else {
          await tester.tap(find.text('Profile'));
        }
        await tester.pumpAndSettle();

        expect(find.text('Agent Shopping List Approval'), findsNothing);
        expect(
          find.text('Require Owner Approval for other Profiles'),
          findsNothing,
        );
        await _tapVisible(tester, find.text('Shopping List Approvals'));
        expect(
          find.byKey(const ValueKey<String>('permissions-page')),
          findsOne,
        );
        expect(find.text('Save a note'), findsOneWidget);
      },
    );

    testWidgets(
      'Permissions uses centered 720px layout, 16px cards, and 10px nested blocks on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: true)
          ..saveNoteStandingProfiles.add('alice')
          ..history.add(
            _historyEntry(
              1,
              actor: 'owner',
              tool: 'alfred_save_note',
              kind: 'standing_allowed',
              from: false,
              to: true,
            ),
          );
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);

        final Finder saveNoteCard = find.byKey(
          const ValueKey<String>('tool-rules-alfred_save_note'),
        );
        expect(saveNoteCard, findsOneWidget);
        expect(
          renderedShape(
            tester,
            find.descendant(of: saveNoteCard, matching: find.byType(Card)),
          ),
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder s) => s.borderRadius,
            'borderRadius',
            BorderRadius.circular(AlfredRadii.card),
          ),
        );

        final Rect cardRect = tester.getRect(saveNoteCard);
        expect(cardRect.width, lessThanOrEqualTo(720));

        // Nested 10px inner blocks inside the Tool card (rules + standing calls).
        final Finder innerBlocks = find.descendant(
          of: saveNoteCard,
          matching: find.byWidgetPredicate(
            (Widget w) =>
                w is Container &&
                w.decoration is BoxDecoration &&
                (w.decoration! as BoxDecoration).borderRadius ==
                    BorderRadius.circular(AlfredRadii.innerBlock),
          ),
        );
        expect(innerBlocks, findsAtLeastNWidgets(2));

        // Rule history sits in a 16px Card with 10px item blocks.
        await _scrollToEntry(tester, 1);
        final Finder historyEntry = _historyEntryFinder(1);
        expect(historyEntry, findsOneWidget);
        expect(
          find.ancestor(of: historyEntry, matching: find.byType(Card)),
          findsOneWidget,
        );
        final Container historyContainer = tester.widget<Container>(
          historyEntry,
        );
        expect(
          (historyContainer.decoration as BoxDecoration?)?.borderRadius,
          BorderRadius.circular(AlfredRadii.innerBlock),
        );
      },
    );

    testWidgets(
      'Standing Approval has an Also in unattended runs switch, on ${viewport.key}',
      (WidgetTester tester) async {
        final _FakeRules rules = _FakeRules(owner: false)
          ..saveNoteStandingAllowed = true
          ..saveNoteStanding = true;
        await _pumpSignedIn(tester, rules, viewport.value);
        await _openPermissions(tester, viewport.key);

        final Finder unattendedSwitch = find.byKey(
          const ValueKey<String>('standing-unattended-alfred_save_note'),
        );
        await tester.scrollUntilVisible(
          unattendedSwitch,
          200,
          scrollable: find.byType(Scrollable).last,
        );
        expect(unattendedSwitch, findsOneWidget);
        expect(tester.widget<Switch>(unattendedSwitch).value, isFalse);

        await _tapVisible(tester, unattendedSwitch);
        expect(rules.changes, <Map<String, Object?>>[
          <String, Object?>{
            'kind': 'standing_unattended',
            'tool': 'alfred_save_note',
            'allowed': true,
          },
        ]);
        expect(tester.widget<Switch>(unattendedSwitch).value, isTrue);
      },
    );
  }
}

final Finder _regrantNotice = find.byKey(
  const ValueKey<String>('regrant-notice'),
);

Map<String, Object?> _historyEntry(
  int id, {
  required String? actor,
  required String tool,
  required String kind,
  String? profile,
  required Object? from,
  required Object? to,
}) => <String, Object?>{
  'id': id,
  'at': '2026-12-0${id}T09:30:00.000Z',
  'actor': actor,
  'tool': tool,
  'kind': kind,
  'profile': profile,
  'from': from,
  'to': to,
};

final Finder _standingAllowedSwitch = find.byKey(
  const ValueKey<String>('standing-allowed-alfred_save_note'),
);

final Finder _ownStandingSwitch = find.byKey(
  const ValueKey<String>('standing-approval-alfred_save_note'),
);

Future<void> _tapVisible(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

Finder _historyEntryFinder(int id) =>
    find.byKey(ValueKey<String>('rule-change-$id'));

Finder _entryText(Finder entry, String text) =>
    find.descendant(of: entry, matching: find.textContaining(text));

Future<void> _scrollToEntry(WidgetTester tester, int id) async {
  await tester.scrollUntilVisible(
    _historyEntryFinder(id),
    200,
    scrollable: find.byType(Scrollable).last,
  );
  await tester.pumpAndSettle();
}
