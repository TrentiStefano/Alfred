import 'dart:async';
import 'dart:convert';

import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/approvals_screen.dart';
import 'package:alfred_client/permissions_screen.dart';
import 'package:alfred_client/profile_client.dart';
import 'package:alfred_client/ws_client.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

void _setViewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

class _FakeWebSocketChannel extends StreamChannelMixin<Object?>
    implements WebSocketChannel {
  _FakeWebSocketChannel()
    : _controller = StreamChannelController<Object?>(sync: true);

  final StreamChannelController<Object?> _controller;
  final List<ClientMessage> sent = <ClientMessage>[];

  StreamSubscription<Object?>? _sub;

  void listenOutgoing() {
    _sub = _controller.local.stream.listen((Object? raw) {
      if (raw is String) {
        sent.add(ClientMessage.fromJsonObject(jsonDecode(raw)));
      }
    });
  }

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

  void dispose() {
    unawaited(_sub?.cancel());
  }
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

const String _digest =
    '3f1c9a2be4d07a6655c1d0b8e9f2a7c4d3b1e0f9a8c7b6d5e4f3a2b1c0d9e8f7';

const ApprovalPolicy _writePolicy = ApprovalPolicy(
  effectiveRule: EffectiveRuleSummary(
    effect: EffectiveRuleEffect.ask,
    risk: 'write',
    source: EffectiveRuleSource.ownerBaseline,
    passwordRequired: false,
  ),
  defaultRule: EffectiveRuleSummary(
    effect: EffectiveRuleEffect.ask,
    risk: 'write',
    source: EffectiveRuleSource.ownerBaseline,
    passwordRequired: false,
  ),
  preference: null,
  scope: ActionPreferenceScope(
    agentId: 'main',
    agentName: 'Alfred',
    source: ActionToolSource(kind: 'connector', name: 'Home'),
    tool: 'home_turn_on',
    toolLabel: 'Home · Turn on device',
    target: ActionTarget(key: 'entity_id', value: 'light.kitchen'),
    conditions: <String, Object?>{'brightness': 80},
  ),
  canRemember: true,
  canAlwaysAsk: true,
);

const ApprovalPolicy _alwaysAskPolicy = ApprovalPolicy(
  effectiveRule: EffectiveRuleSummary(
    effect: EffectiveRuleEffect.ask,
    risk: 'write',
    source: EffectiveRuleSource.alwaysAsk,
    passwordRequired: false,
  ),
  defaultRule: EffectiveRuleSummary(
    effect: EffectiveRuleEffect.allow,
    risk: 'write',
    source: EffectiveRuleSource.broaderStanding,
    passwordRequired: false,
  ),
  preference: ActionPreferenceMode.alwaysAsk,
  preferenceId: 'apref-1',
  scope: ActionPreferenceScope(
    agentId: 'main',
    agentName: 'Alfred',
    source: ActionToolSource(kind: 'connector', name: 'Home'),
    tool: 'home_turn_on',
    toolLabel: 'Home · Turn on device',
    target: ActionTarget(key: 'entity_id', value: 'light.desk'),
    conditions: <String, Object?>{'brightness': 70},
  ),
  canRemember: true,
  canAlwaysAsk: true,
);

const ApprovalPolicy _destructivePolicy = ApprovalPolicy(
  effectiveRule: EffectiveRuleSummary(
    effect: EffectiveRuleEffect.ask,
    risk: 'destructive',
    source: EffectiveRuleSource.profileRisk,
    passwordRequired: true,
  ),
  defaultRule: EffectiveRuleSummary(
    effect: EffectiveRuleEffect.ask,
    risk: 'destructive',
    source: EffectiveRuleSource.profileRisk,
    passwordRequired: true,
  ),
  preference: null,
  scope: ActionPreferenceScope(
    agentId: 'main',
    agentName: 'Alfred',
    source: ActionToolSource(kind: 'module', name: 'Notes demo'),
    tool: 'alfred_delete_note',
    toolLabel: 'Delete a note',
    target: null,
    conditions: <String, Object?>{'text': 'Old note'},
  ),
  canRemember: false,
  rememberUnavailableReason:
      'Destructive calls always ask and cannot be remembered.',
  canAlwaysAsk: true,
);

const Approval _writeApproval = Approval(
  id: 'apv-pref-1',
  agentName: 'Alfred',
  agentId: 'main',
  threadId: 'main',
  tool: 'home_turn_on',
  toolLabel: 'Home · Turn on device',
  risk: ApprovalRisk.write,
  arguments: <String, Object?>{'entity_id': 'light.kitchen', 'brightness': 80},
  digest: _digest,
  status: ApprovalStatus.pending,
  createdAt: '2026-12-06T12:00:00.000Z',
  expiresAt: '2026-12-13T12:00:00.000Z',
  policy: _writePolicy,
);

const Approval _alwaysAskApproval = Approval(
  id: 'apv-pref-2',
  agentName: 'Alfred',
  agentId: 'main',
  threadId: 'main',
  tool: 'home_turn_on',
  toolLabel: 'Home · Turn on device',
  risk: ApprovalRisk.write,
  arguments: <String, Object?>{'entity_id': 'light.desk', 'brightness': 70},
  digest: _digest,
  status: ApprovalStatus.pending,
  createdAt: '2026-12-06T12:00:00.000Z',
  expiresAt: '2026-12-13T12:00:00.000Z',
  policy: _alwaysAskPolicy,
);

const Approval _destructiveApproval = Approval(
  id: 'apv-pref-3',
  agentName: 'Alfred',
  agentId: 'main',
  threadId: 'main',
  tool: 'alfred_delete_note',
  toolLabel: 'Delete a note',
  risk: ApprovalRisk.destructive,
  arguments: <String, Object?>{'text': 'Old note'},
  digest: _digest,
  status: ApprovalStatus.pending,
  createdAt: '2026-12-06T12:00:00.000Z',
  expiresAt: '2026-12-13T12:00:00.000Z',
  policy: _destructivePolicy,
);

void main() {
  for (final Size viewport in const <Size>[Size(1280, 800), Size(390, 844)]) {
    final String sizeLabel =
        '${viewport.width.toInt()}x${viewport.height.toInt()}';

    testWidgets(
      'Approvals inbox shows effective rule, tight scope, Approve and remember, Always ask, Use default preview and destructive guard at $sizeLabel',
      (WidgetTester tester) async {
        _setViewport(tester, viewport);
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel()
          ..listenOutgoing();
        addTearDown(channel.dispose);

        final AlfredWsClient client = AlfredWsClient(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          channelFactory: (Uri _) => channel,
          sessionToken: 'token',
        );
        addTearDown(client.dispose);
        client.connect();
        await tester.pump();
        channel.send(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 1,
            thread: ThreadSnapshot(
              id: 'main',
              agentName: 'Alfred',
              status: ThreadStatus.streaming,
              messages: <ThreadMessage>[],
              approvals: <Approval>[
                _writeApproval,
                _alwaysAskApproval,
                _destructiveApproval,
              ],
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.pumpWidget(
          MaterialApp(
            theme: alfredTheme(Brightness.light),
            home: ApprovalsScreen(
              client: client,
              onBack: () {},
              onShowAll: () {},
            ),
          ),
        );
        await tester.pumpAndSettle();

        // Card 1: effective rule + tight scope + Approve and remember
        final Finder card1 = find.byKey(
          const ValueKey<String>('approval-apv-pref-1'),
        );
        expect(card1, findsOneWidget);
        expect(
          find.descendant(
            of: card1,
            matching: find.textContaining('Owner baseline'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: card1,
            matching: find.textContaining('entity_id = light.kitchen'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: card1,
            matching: find.textContaining('brightness=80'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: card1,
            matching: find.textContaining(
              'Excludes Triggers and Follow-ups by default',
            ),
          ),
          findsOneWidget,
        );

        await tester.tap(
          find.byKey(const ValueKey<String>('approve-remember-apv-pref-1')),
        );
        await tester.pump();
        final ClientApprovalDecisionMessage remMsg =
            channel.sent.last as ClientApprovalDecisionMessage;
        expect(remMsg.approvalId, 'apv-pref-1');
        expect(remMsg.decision, ApprovalDecision.approve);
        expect(remMsg.preference?.choice, ActionPreferenceChoice.remember);
        expect(remMsg.preference?.unattended, isFalse);

        // Card 2: Always ask active + Use default preview of Broader Standing Approval
        final Finder card2 = find.byKey(
          const ValueKey<String>('approval-apv-pref-2'),
        );
        await tester.scrollUntilVisible(
          card2,
          200,
          scrollable: find.byType(Scrollable).last,
        );
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: card2,
            matching: find.textContaining('Broader Standing Approval'),
          ),
          findsOneWidget,
        );
        final Finder useDefaultChip = find.byKey(
          const ValueKey<String>('pref-use-default-apv-pref-2'),
        );
        await tester.ensureVisible(useDefaultChip);
        await tester.tap(useDefaultChip);
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: card2,
            matching: find.textContaining('Next rule after Use default:'),
          ),
          findsOneWidget,
        );
        final Finder approveOnce2 = find.descendant(
          of: card2,
          matching: find.widgetWithText(FilledButton, 'Approve once'),
        );
        await tester.ensureVisible(approveOnce2);
        await tester.tap(approveOnce2);
        await tester.pump();
        final ClientApprovalDecisionMessage resetMsg =
            channel.sent.last as ClientApprovalDecisionMessage;
        expect(resetMsg.approvalId, 'apv-pref-2');
        expect(resetMsg.decision, ApprovalDecision.approve);
        expect(resetMsg.preference?.choice, ActionPreferenceChoice.useDefault);

        // Card 3: Destructive call never offers Approve and remember
        final Finder card3 = find.byKey(
          const ValueKey<String>('approval-apv-pref-3'),
        );
        await tester.scrollUntilVisible(
          card3,
          200,
          scrollable: find.byType(Scrollable).last,
        );
        await tester.pumpAndSettle();
        expect(
          find.byKey(const ValueKey<String>('approve-remember-apv-pref-3')),
          findsNothing,
        );
        expect(
          find.descendant(
            of: card3,
            matching: find.textContaining(
              'Destructive calls always ask and cannot be remembered.',
            ),
          ),
          findsOneWidget,
        );
        expect(tester.takeException(), isNull);
      },
    );

    testWidgets(
      'PermissionsScreen manages individual action preferences, unattended opt-in, Always ask, Use default, and live updates at $sizeLabel',
      (WidgetTester tester) async {
        _setViewport(tester, viewport);
        final _FakeWebSocketChannel channel = _FakeWebSocketChannel()
          ..listenOutgoing();
        addTearDown(channel.dispose);

        final AlfredWsClient wsClient = AlfredWsClient(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
          channelFactory: (Uri _) => channel,
          sessionToken: 'token',
        );
        addTearDown(wsClient.dispose);
        wsClient.connect();
        await tester.pump();
        channel.send(
          const DaemonSnapshotMessage(
            protocolVersion: 1,
            seq: 1,
            thread: ThreadSnapshot(
              id: 'main',
              agentName: 'Alfred',
              status: ThreadStatus.idle,
              messages: <ThreadMessage>[],
            ),
          ),
        );

        bool unattended = false;
        String mode = 'remember';
        bool deleted = false;
        final List<Map<String, Object?>> postedChanges =
            <Map<String, Object?>>[];

        List<Map<String, Object?>> currentPreferences() =>
            <Map<String, Object?>>[
              if (!deleted)
                <String, Object?>{
                  'id': 'apref-10',
                  'profile': 'owner',
                  'own': true,
                  'scopeKey': _digest,
                  'scope': <String, Object?>{
                    'agentId': 'main',
                    'agentName': 'Alfred',
                    'source': <String, Object?>{
                      'kind': 'connector',
                      'name': 'Home',
                    },
                    'tool': 'home_turn_on',
                    'toolLabel': 'Home · Turn on device',
                    'target': <String, Object?>{
                      'key': 'entity_id',
                      'value': 'light.kitchen',
                    },
                    'conditions': <String, Object?>{'brightness': 80},
                  },
                  'mode': mode,
                  'unattended': unattended,
                  'expiresAt': null,
                  'expired': false,
                  'createdAt': '2026-12-06T12:00:00.000Z',
                  'updatedAt': '2026-12-06T12:05:00.000Z',
                  'effectiveRule': mode == 'always_ask'
                      ? <String, Object?>{
                          'effect': 'ask',
                          'risk': 'write',
                          'source': 'always_ask',
                          'passwordRequired': false,
                        }
                      : <String, Object?>{
                          'effect': 'allow',
                          'risk': 'write',
                          'source': 'scoped_standing',
                          'passwordRequired': false,
                        },
                  'defaultRule': <String, Object?>{
                    'effect': 'ask',
                    'risk': 'write',
                    'source': 'owner_baseline',
                    'passwordRequired': false,
                  },
                },
            ];

        final Map<String, Object?> toolJson = <String, Object?>{
          'tool': 'home_turn_on',
          'label': 'Home · Turn on device',
          'available': true,
          'governed': true,
          'builtInRisk': 'destructive',
          'source': <String, Object?>{'kind': 'connector', 'name': 'Home'},
          'unclassified': false,
          'baseline': 'write',
          'ownerExplicit': false,
          'effectiveRisk': 'write',
          'ownRisk': null,
          'profileRisks': <Object?>[],
          'standingAllowed': true,
          'standingApproval': false,
          'standingUnattended': false,
          'standingApprovals': <String>[],
          'agents': <Object?>[
            <String, Object?>{'id': 'main', 'name': 'Alfred'},
          ],
        };

        final ProfileClient profiles = ProfileClient(
          Uri.parse('http://127.0.0.1:4040'),
          MockClient((http.Request request) async {
            if (request.url.path == '/auth/permissions' &&
                request.method == 'GET') {
              return http.Response(
                jsonEncode(<String, Object?>{
                  'tools': <Object?>[toolJson],
                  'regrantNotice': false,
                  'preferences': currentPreferences(),
                }),
                200,
              );
            }
            if (request.url.path == '/auth/permissions/history' &&
                request.method == 'GET') {
              return http.Response(
                jsonEncode(<String, Object?>{'changes': <Object?>[]}),
                200,
              );
            }
            if (request.url.path == '/auth/permissions/rules' &&
                request.method == 'POST') {
              final Map<String, Object?> body =
                  jsonDecode(request.body) as Map<String, Object?>;
              postedChanges.add(body);
              if (body['kind'] == 'action_preference_unattended') {
                unattended = body['allowed']! as bool;
              } else if (body['kind'] == 'action_preference') {
                final String choice = body['choice']! as String;
                if (choice == 'use_default') {
                  deleted = true;
                } else {
                  mode = choice;
                }
              }
              return http.Response(
                jsonEncode(<String, Object?>{
                  'tool': toolJson,
                  'preferences': currentPreferences(),
                }),
                200,
              );
            }
            return http.Response('{}', 404);
          }),
        );

        await tester.pumpWidget(
          MaterialApp(
            theme: alfredTheme(Brightness.light),
            home: PermissionsScreen(
              client: wsClient,
              profiles: profiles,
              token: 'token',
              owner: true,
              onBack: () {},
            ),
          ),
        );
        await tester.pumpAndSettle();

        final Finder prefCard = find.byKey(
          const ValueKey<String>('action-preference-apref-10'),
        );
        await tester.scrollUntilVisible(
          prefCard,
          200,
          scrollable: find.byType(Scrollable).last,
        );
        await tester.pumpAndSettle();

        expect(prefCard, findsOneWidget);
        expect(
          find.descendant(
            of: prefCard,
            matching: find.textContaining('Scoped Standing Approval'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: prefCard,
            matching: find.textContaining('If reset to Use default:'),
          ),
          findsOneWidget,
        );

        // Toggle unattended opt-in
        final Finder unattendedSwitch = find.byKey(
          const ValueKey<String>('pref-unattended-apref-10'),
        );
        await tester.ensureVisible(unattendedSwitch);
        await tester.tap(unattendedSwitch);
        await tester.pumpAndSettle();
        expect(postedChanges.last, <String, Object?>{
          'kind': 'action_preference_unattended',
          'tool': 'home_turn_on',
          'preferenceId': 'apref-10',
          'allowed': true,
        });

        // Switch to Always ask
        final Finder switchAlwaysAsk = find.byKey(
          const ValueKey<String>('pref-switch-always-ask-apref-10'),
        );
        await tester.ensureVisible(switchAlwaysAsk);
        await tester.tap(switchAlwaysAsk);
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: prefCard,
            matching: find.textContaining('Always ask'),
          ),
          findsWidgets,
        );

        // Reset via Use default
        final Finder useDefaultBtn = find.byKey(
          const ValueKey<String>('pref-use-default-apref-10'),
        );
        await tester.ensureVisible(useDefaultBtn);
        await tester.tap(useDefaultBtn);
        await tester.pumpAndSettle();
        expect(
          find.text('No saved individual action preferences yet.'),
          findsOneWidget,
        );

        // Live rules_changed event from another device reloads saved preferences
        deleted = false;
        mode = 'remember';
        channel.send(
          const DaemonRulesChangedMessage(
            protocolVersion: 1,
            change: RuleChange(
              id: 2,
              at: '2026-12-06T12:10:00.000Z',
              actor: 'owner',
              tool: 'home_turn_on',
              kind: 'action_preference',
              profile: 'owner',
              from: null,
              to: 'remember',
              scope: ActionPreferenceScope(
                agentId: 'main',
                agentName: 'Alfred',
                source: ActionToolSource(kind: 'connector', name: 'Home'),
                tool: 'home_turn_on',
                toolLabel: 'Home · Turn on device',
                target: ActionTarget(key: 'entity_id', value: 'light.kitchen'),
                conditions: <String, Object?>{'brightness': 80},
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(prefCard, findsOneWidget);
        expect(tester.takeException(), isNull);
      },
    );
  }
}
