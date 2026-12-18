import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/a2ui/a2ui_surface_view.dart';
import 'package:alfred_client/agent_appearance.dart';
import 'package:alfred_client/approval_card.dart';
import 'package:alfred_client/theme/theme_spec.dart';
import 'package:alfred_client/thread_screen.dart';
import 'package:alfred_client/voice_audio.dart';
import 'package:alfred_client/voice_input.dart';
import 'package:alfred_client/voice_mode_screen.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

final class _FakeAudio implements VoiceAudio {
  void Function(Uint8List)? onChunk;
  Completer<void>? playing;
  int started = 0;
  int interrupted = 0;

  @override
  Future<void> start(
    void Function(Uint8List) onChunk,
    void Function() onLost,
  ) async {
    started++;
    this.onChunk = onChunk;
  }

  @override
  void stop() {}

  @override
  Future<void> play(Uint8List wav) {
    playing = Completer<void>();
    return playing!.future;
  }

  @override
  void interrupt() {
    interrupted++;
    final Completer<void>? current = playing;
    if (current != null && !current.isCompleted) current.complete();
  }

  @override
  void dispose() {}
}

final class _FakeSink implements WebSocketSink {
  _FakeSink(this._inner);

  final StreamSink<Object?> _inner;

  @override
  void add(Object? data) => _inner.add(data);

  @override
  void addError(Object error, [StackTrace? stackTrace]) {}

  @override
  Future<void> addStream(Stream<Object?> stream) => _inner.addStream(stream);

  @override
  Future<void> close([int? closeCode, String? closeReason]) => _inner.close();

  @override
  Future<void> get done => _inner.done;
}

final class _FakeVoiceChannel extends StreamChannelMixin<Object?>
    implements WebSocketChannel {
  _FakeVoiceChannel()
    : _controller = StreamChannelController<Object?>(sync: true) {
    _sink = _FakeSink(_controller.foreign.sink);
  }

  final StreamChannelController<Object?> _controller;
  late final _FakeSink _sink;

  @override
  Stream<Object?> get stream => _controller.foreign.stream;

  @override
  WebSocketSink get sink => _sink;

  @override
  Future<void> get ready => Future<void>.value();

  @override
  int? get closeCode => null;

  @override
  String? get closeReason => null;

  @override
  String? get protocol => null;

  void send(Map<String, Object?> event) =>
      _controller.local.sink.add(jsonEncode(event));
}

final class _FakeThreadSink implements WebSocketSink {
  _FakeThreadSink(this._inner);

  final StreamSink<Object?> _inner;

  @override
  void add(Object? data) => _inner.add(data);

  @override
  void addError(Object error, [StackTrace? stackTrace]) {}

  @override
  Future<void> addStream(Stream<Object?> stream) => _inner.addStream(stream);

  @override
  Future<void> close([int? closeCode, String? closeReason]) => _inner.close();

  @override
  Future<void> get done => _inner.done;
}

final class _FakeThreadChannel extends StreamChannelMixin<Object?>
    implements WebSocketChannel {
  _FakeThreadChannel()
    : _controller = StreamChannelController<Object?>(sync: true) {
    _sink = _FakeThreadSink(_controller.foreign.sink);
    _controller.local.stream.listen((Object? raw) {
      if (raw is String) {
        final Object? decoded = jsonDecode(raw);
        if (decoded is Map<String, Object?>) {
          sent.add(decoded);
        }
      }
    });
  }

  final StreamChannelController<Object?> _controller;
  late final _FakeThreadSink _sink;
  final List<Map<String, Object?>> sent = <Map<String, Object?>>[];

  @override
  Stream<Object?> get stream => _controller.foreign.stream;

  @override
  WebSocketSink get sink => _sink;

  @override
  Future<void> get ready => Future<void>.value();

  @override
  int? get closeCode => null;

  @override
  String? get closeReason => null;

  @override
  String? get protocol => null;

  void push(Map<String, Object?> frame) {
    _controller.local.sink.add(jsonEncode(frame));
  }
}

Future<void> _pumpFrames(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
}

void _setViewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

Map<String, Object?> _shoppingDraftFixture({
  required String id,
  required String status,
  String? listId,
  String itemsText = 'Tea\nRice',
}) {
  return <String, Object?>{
    'id': id,
    'listId': listId,
    'items': itemsText.split('\n'),
    'status': status,
    'surface': <String, Object?>{
      'version': '1.0',
      'createSurface': <String, Object?>{
        'surfaceId': '$id-$status',
        'catalogId':
            'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
        'components': <Map<String, Object?>>[
          <String, Object?>{
            'id': 'root',
            'component': 'Column',
            'children': <String>['title', 'items', 'submit', 'cancel'],
          },
          <String, Object?>{
            'id': 'title',
            'component': 'Text',
            'text': <String, Object?>{'@path': '/heading'},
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
        ],
        'dataModel': <String, Object?>{
          'heading': 'Review Shopping List batch',
          'itemsText': itemsText,
          'listId': listId ?? 'personal',
        },
      },
    },
  };
}

const Map<String, Object?> _richInteractiveSurface = <String, Object?>{
  'surfaceId': 'surf-rich-voice',
  'root': 'card',
  'dataModel': <String, Object?>{
    'status': 'Draft v1',
    'notes': 'Initial note',
    'urgent': false,
  },
  'components': <Object?>[
    <String, Object?>{
      'id': 'card',
      'component': 'Card',
      'title': 'Expense Planner',
      'child': 'tabs',
    },
    <String, Object?>{
      'id': 'tabs',
      'component': 'Tabs',
      'initialIndex': 0,
      'tabs': <Object?>[
        <String, Object?>{'label': 'Form', 'child': 'form-col'},
        <String, Object?>{'label': 'Ledger', 'child': 'ledger-tbl'},
      ],
    },
    <String, Object?>{
      'id': 'form-col',
      'component': 'Column',
      'gap': 8,
      'children': <String>['badge', 'notes-field', 'urgent-check', 'save-btn'],
    },
    <String, Object?>{
      'id': 'badge',
      'component': 'Badge',
      'text': <String, Object?>{'path': 'status'},
      'tone': 'accent',
    },
    <String, Object?>{
      'id': 'notes-field',
      'component': 'TextField',
      'path': 'notes',
      'label': 'Notes',
    },
    <String, Object?>{
      'id': 'urgent-check',
      'component': 'Checkbox',
      'path': 'urgent',
      'label': 'Urgent review',
    },
    <String, Object?>{
      'id': 'save-btn',
      'component': 'Button',
      'label': 'Save Expense Note',
      'primary': true,
      'action': <String, Object?>{
        'name': 'save_expense',
        'kind': 'write',
        'tool': 'alfred_save_note',
        'summary': 'Save expense note to workspace',
        'target': 'Notes',
      },
    },
    <String, Object?>{
      'id': 'ledger-tbl',
      'component': 'Table',
      'filterable': true,
      'filterPlaceholder': 'Filter ledger...',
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
  ],
};

const Map<String, Object?> _secondSurface = <String, Object?>{
  'surfaceId': 'surf-flights',
  'root': 'card',
  'dataModel': <String, Object?>{'seat': '12A'},
  'components': <Object?>[
    <String, Object?>{
      'id': 'card',
      'component': 'Card',
      'title': 'Flight Options',
      'child': 'col',
    },
    <String, Object?>{
      'id': 'col',
      'component': 'Column',
      'children': <String>['seat-field', 'book-btn'],
    },
    <String, Object?>{
      'id': 'seat-field',
      'component': 'TextField',
      'path': 'seat',
      'label': 'Preferred Seat',
    },
    <String, Object?>{
      'id': 'book-btn',
      'component': 'Button',
      'label': 'Check Availability',
      'action': <String, Object?>{'name': 'check_seats', 'kind': 'read'},
    },
  ],
};

const Approval _pendingApproval = Approval(
  id: 'apv-voice-1',
  agentName: 'Alfred',
  threadId: 'main',
  tool: 'alfred_save_note',
  toolLabel: 'Save a note',
  risk: ApprovalRisk.write,
  arguments: <String, Object?>{'text': 'Expense note'},
  digest: '3f1c9a2be4d07a6655c1d0b8e9f2a7c4d3b1e0f9a8c7b6d5e4f3a2b1c0d9e8f7',
  status: ApprovalStatus.pending,
  createdAt: '2026-12-06T12:00:00.000Z',
  expiresAt: '2026-12-13T12:00:00.000Z',
);

void main() {
  const List<Size> viewports = <Size>[Size(1280, 800), Size(390, 844)];

  for (final Size size in viewports) {
    final String vpLabel = '${size.width.toInt()}x${size.height.toInt()}';

    testWidgets(
      'docks orb, phase, captions, and controls below live Surface and preserves keyboard focus at $vpLabel',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        final _FakeAudio audio = _FakeAudio();
        final List<_FakeVoiceChannel> channels = <_FakeVoiceChannel>[];
        final Completer<http.Response> reply = Completer<http.Response>();

        final VoiceInput voice = VoiceInput.available(
          daemon: Uri.parse('http://127.0.0.1:4040'),
          token: 't',
          httpClient: MockClient((http.Request req) => reply.future),
          onFinal: (String _) {},
          onVoiceTurn: (String _) => 'req-1',
          onDraft: (String _) {},
          audio: audio,
          channelFactory: (Uri _) {
            final _FakeVoiceChannel ch = _FakeVoiceChannel();
            channels.add(ch);
            return ch;
          },
        )!;
        voice.enabled = true;
        voice.conversationEnabled = true;
        addTearDown(voice.dispose);

        final A2uiSurfaceController controller = A2uiSurfaceController(
          _richInteractiveSurface,
        );
        addTearDown(controller.dispose);

        final ThemeData theme = ThemeSpec(
          id: 'voice-surf-test',
          name: 'Voice Surf',
          variant: 'dark',
          rawColors: const <String, dynamic>{'accent': '#38bdf8'},
        ).toThemeData();

        double keyboardBottom = 0;
        late void Function(VoidCallback) refreshHost;

        await tester.pumpWidget(
          MaterialApp(
            theme: theme,
            home: StatefulBuilder(
              builder: (BuildContext _, void Function(VoidCallback) setState) {
                refreshHost = setState;
                return MediaQuery(
                  data: MediaQueryData(
                    size: size,
                    viewInsets: EdgeInsets.only(bottom: keyboardBottom),
                  ),
                  child: VoiceModeScreen(
                    voice: voice,
                    agent: const AgentAppearance(
                      name: 'Alfred',
                      ink: AgentInk.plum,
                    ),
                    onEnd: voice.cancel,
                    surfaces: <VoiceSurfaceEntry>[
                      VoiceSurfaceEntry(
                        id: 'surf-rich-voice',
                        title: 'Expense Planner',
                        controller: controller,
                        onAction: (String _, Map<String, Object?> _) {},
                      ),
                    ],
                  ),
                );
              },
            ),
          ),
        );

        await voice.start(handsFree: true);
        await tester.pump();
        channels.last.send(<String, Object?>{'type': 'ready'});
        await tester.pump();

        // Surface viewport sits strictly above the docked voice strip.
        final Rect screenRect = tester.getRect(find.byType(VoiceModeScreen));
        final Rect viewportRect = tester.getRect(
          find.byKey(const ValueKey<String>('voice-surface-viewport')),
        );
        final Rect dockedRect = tester.getRect(
          find.byKey(const ValueKey<String>('voice-docked-bar')),
        );
        expect(viewportRect.bottom, lessThanOrEqualTo(dockedRect.top));
        expect(dockedRect.left, greaterThanOrEqualTo(screenRect.left));
        expect(dockedRect.top, greaterThanOrEqualTo(screenRect.top));
        expect(dockedRect.right, lessThanOrEqualTo(screenRect.right));
        expect(dockedRect.bottom, lessThanOrEqualTo(screenRect.bottom));
        expect(
          tester.getSize(find.byKey(const ValueKey<String>('voice-shape'))),
          const Size.square(44),
        );
        expect(
          find.byKey(const ValueKey<String>('voice-phase')),
          findsOneWidget,
        );
        expect(find.byTooltip('Mute'), findsOneWidget);
        expect(find.byTooltip('End voice mode'), findsOneWidget);

        // Focus Notes TextField and verify typing + partial ASR captions keep focus intact.
        final Finder notesField = find.widgetWithText(TextField, 'Notes');
        await tester.tap(notesField);
        await tester.pump();
        final FocusNode focusNode =
            tester.widget<TextField>(notesField).focusNode ??
            FocusManager.instance.primaryFocus!;
        expect(focusNode.hasFocus, isTrue);

        // Simulate software keyboard opening (notably on iPhone 390x844).
        refreshHost(() => keyboardBottom = size.width < 720 ? 300 : 220);
        await tester.pump();
        final Rect dockedWithKeyboard = tester.getRect(
          find.byKey(const ValueKey<String>('voice-docked-bar')),
        );
        expect(
          dockedWithKeyboard.bottom,
          lessThanOrEqualTo(size.height - keyboardBottom + 1),
        );

        await tester.enterText(notesField, 'Flight receipt');
        channels.last.send(<String, Object?>{
          'type': 'partial',
          'text': 'Save that note',
        });
        await tester.pump();

        expect(
          find.byKey(const ValueKey<String>('voice-caption-live')),
          findsOneWidget,
        );
        expect(find.text('Save that note'), findsOneWidget);
        expect(FocusManager.instance.primaryFocus, isNotNull);
        expect(
          tester.widget<TextField>(notesField).controller?.text,
          'Flight receipt',
        );
        expect(controller.dataModel['notes'], 'Flight receipt');
        expect(tester.takeException(), isNull);
      },
    );

    testWidgets(
      'shares 1:1 Thread controller state (Tabs, Table sort/filter, Checkbox, TextField, ui_update) and action consent at $vpLabel',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        final _FakeThreadChannel thread = _FakeThreadChannel();
        final List<_FakeVoiceChannel> voices = <_FakeVoiceChannel>[];

        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: _FakeAudio(),
              httpClient: MockClient(
                (http.Request request) async => switch (request.url.path) {
                  '/voice/status' => http.Response(
                    '{"dictation":true,"conversation":true}',
                    200,
                  ),
                  '/health' => http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  ),
                  '/auth/shopping-list/drafts' => http.Response(
                    '{"surfaces":[]}',
                    200,
                  ),
                  _ => http.Response('{}', 404),
                },
              ),
              webSocketChannelFactory: (Uri uri) {
                if (uri.path != '/voice') return thread;
                final _FakeVoiceChannel voice = _FakeVoiceChannel();
                voices.add(voice);
                return voice;
              },
            ),
          ),
        );
        await tester.pump();

        thread.push(<String, Object?>{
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

        await tester.tap(find.byTooltip('Start voice mode'));
        await tester.pump();
        voices.last.send(<String, Object?>{'type': 'ready'});
        await tester.pump();
        expect(find.byType(VoiceModeScreen), findsOneWidget);

        // Server renders a rich Surface while Voice mode is active.
        thread.push(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 1,
          'event': <String, Object?>{
            'kind': 'surface',
            'messageId': 'msg-surf-rich',
            'surface': _richInteractiveSurface,
            'createdAt': '2026-12-16T12:00:00.000Z',
          },
        });
        await _pumpFrames(tester);

        expect(
          find.byKey(const ValueKey<String>('voice-surface-viewport')),
          findsOneWidget,
        );
        expect(
          find.byKey(const ValueKey<String>('voice-docked-bar')),
          findsOneWidget,
        );

        // Declared write disclosure banner is visible before any action fires.
        final Finder voiceViewport = find.byKey(
          const ValueKey<String>('voice-surface-viewport'),
        );
        expect(
          find.descendant(
            of: voiceViewport,
            matching: find.textContaining('Save expense note to workspace'),
          ),
          findsOneWidget,
        );
        expect(
          thread.sent.where(
            (Map<String, Object?> m) => m['type'] == 'surface_action',
          ),
          isEmpty,
        );

        // Edit TextField and Checkbox inside Voice mode.
        await tester.enterText(
          find.descendant(of: voiceViewport, matching: find.byType(TextField)),
          'Updated in voice',
        );
        await tester.tap(
          find.descendant(
            of: voiceViewport,
            matching: find.byType(CheckboxListTile),
          ),
        );
        await _pumpFrames(tester);

        // Tap declared write action and verify surface_action payload carries local edits.
        await tester.tap(
          find.descendant(
            of: voiceViewport,
            matching: find.text('Save Expense Note'),
          ),
        );
        await _pumpFrames(tester);
        final List<Map<String, Object?>> actions = thread.sent
            .where((Map<String, Object?> m) => m['type'] == 'surface_action')
            .toList();
        expect(actions, hasLength(1));
        expect(actions.single['surfaceId'], 'surf-rich-voice');
        expect(actions.single['actionName'], 'save_expense');
        final Map<String, Object?>? sentModel =
            actions.single['dataModel'] as Map<String, Object?>?;
        expect(sentModel?['notes'], 'Updated in voice');
        expect(sentModel?['urgent'], isTrue);

        // Switch to Ledger tab, sort Table by Cost, and filter rows.
        await tester.tap(
          find.descendant(of: voiceViewport, matching: find.text('Ledger')),
        );
        await _pumpFrames(tester);
        await tester.tap(
          find.descendant(of: voiceViewport, matching: find.text('Cost')),
        );
        await _pumpFrames(tester);
        expect(
          tester
              .getTopLeft(
                find.descendant(
                  of: voiceViewport,
                  matching: find.text('Alpha Storage'),
                ),
              )
              .dy,
          lessThan(
            tester
                .getTopLeft(
                  find.descendant(
                    of: voiceViewport,
                    matching: find.text('Zebra Hosting'),
                  ),
                )
                .dy,
          ),
        );
        await tester.enterText(
          find.descendant(
            of: voiceViewport,
            matching: find.widgetWithText(TextField, 'Filter ledger...'),
          ),
          'alpha',
        );
        await _pumpFrames(tester);
        expect(
          find.descendant(
            of: voiceViewport,
            matching: find.text('Alpha Storage'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: voiceViewport,
            matching: find.text('Zebra Hosting'),
          ),
          findsNothing,
        );

        // Cross-device live ui_update delta updates badge while keeping Tab/Table/local state.
        thread.push(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 2,
          'event': <String, Object?>{
            'kind': 'surface_update',
            'surface': <String, Object?>{
              ..._richInteractiveSurface,
              'dataModel': <String, Object?>{
                'status': 'Synced v2',
                'notes': 'Initial note',
                'urgent': false,
              },
            },
            'updatedAt': '2026-12-16T12:00:05.000Z',
          },
        });
        await _pumpFrames(tester);

        // Exit Voice mode and verify 1:1 state in the underlying Thread Surface.
        await tester.tap(find.byTooltip('End voice mode'));
        await tester.pumpAndSettle();
        expect(find.byType(VoiceModeScreen), findsNothing);

        final Finder threadSurface = find.byKey(
          const ValueKey<String>('surf-rich-voice'),
        );
        expect(threadSurface, findsOneWidget);
        // Ledger tab + Table filter remain synced 1:1!
        expect(
          find.descendant(
            of: threadSurface,
            matching: find.text('Alpha Storage'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: threadSurface,
            matching: find.text('Zebra Hosting'),
          ),
          findsNothing,
        );

        // Switch back to Form tab in Thread -> local edits + Synced v2 badge are present.
        await tester.tap(
          find.descendant(of: threadSurface, matching: find.text('Form')),
        );
        await tester.pumpAndSettle();
        expect(
          find.descendant(of: threadSurface, matching: find.text('Synced v2')),
          findsOneWidget,
        );
        final TextField threadNotes = tester.widget<TextField>(
          find.descendant(of: threadSurface, matching: find.byType(TextField)),
        );
        expect(threadNotes.controller?.text, 'Updated in voice');
        final CheckboxListTile threadCheck = tester.widget<CheckboxListTile>(
          find.descendant(
            of: threadSurface,
            matching: find.byType(CheckboxListTile),
          ),
        );
        expect(threadCheck.value, isTrue);
      },
    );

    testWidgets(
      'switches recent Surfaces, dismisses without delta reopen, and retains state across manual and new-Surface reopen at $vpLabel',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        final _FakeThreadChannel thread = _FakeThreadChannel();
        final List<_FakeVoiceChannel> voices = <_FakeVoiceChannel>[];

        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: _FakeAudio(),
              httpClient: MockClient(
                (http.Request request) async => switch (request.url.path) {
                  '/voice/status' => http.Response(
                    '{"dictation":true,"conversation":true}',
                    200,
                  ),
                  '/health' => http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  ),
                  '/auth/shopping-list/drafts' => http.Response(
                    '{"surfaces":[]}',
                    200,
                  ),
                  _ => http.Response('{}', 404),
                },
              ),
              webSocketChannelFactory: (Uri uri) {
                if (uri.path != '/voice') return thread;
                final _FakeVoiceChannel voice = _FakeVoiceChannel();
                voices.add(voice);
                return voice;
              },
            ),
          ),
        );
        await tester.pump();

        thread.push(<String, Object?>{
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
                'role': 'agent',
                'text': '',
                'status': 'complete',
                'surface': _richInteractiveSurface,
                'createdAt': '2026-12-16T12:00:00.000Z',
              },
              <String, Object?>{
                'id': 'msg-2',
                'role': 'agent',
                'text': '',
                'status': 'complete',
                'surface': _secondSurface,
                'createdAt': '2026-12-16T12:00:01.000Z',
              },
            ],
          },
        });
        await tester.pumpAndSettle();

        await tester.tap(find.byTooltip('Start voice mode'));
        await tester.pump();
        voices.last.send(<String, Object?>{'type': 'ready'});
        await tester.pump();

        // Most recent Surface (Flight Options) is active first, with switcher chip for Expense Planner.
        final Finder voiceViewport = find.byKey(
          const ValueKey<String>('voice-surface-viewport'),
        );
        expect(voiceViewport, findsOneWidget);
        expect(
          find.byKey(const ValueKey<String>('voice-surface-tab-surf-flights')),
          findsOneWidget,
        );
        expect(
          find.byKey(
            const ValueKey<String>('voice-surface-tab-surf-rich-voice'),
          ),
          findsOneWidget,
        );

        await tester.enterText(
          find.descendant(of: voiceViewport, matching: find.byType(TextField)),
          '14F',
        );
        await tester.pump();

        // Switch to Expense Planner and edit its note, then switch back.
        final Finder expenseTab = find.byKey(
          const ValueKey<String>('voice-surface-tab-surf-rich-voice'),
        );
        await tester.ensureVisible(expenseTab);
        await tester.tap(expenseTab);
        await _pumpFrames(tester);
        expect(
          find.descendant(
            of: voiceViewport,
            matching: find.text('Save Expense Note'),
          ),
          findsOneWidget,
        );

        await tester.enterText(
          find.descendant(of: voiceViewport, matching: find.byType(TextField)),
          'Keep across switch',
        );
        await tester.pump();

        final Finder flightsTab = find.byKey(
          const ValueKey<String>('voice-surface-tab-surf-flights'),
        );
        await tester.ensureVisible(flightsTab);
        await tester.tap(flightsTab);
        await _pumpFrames(tester);
        expect(
          tester
              .widget<TextField>(
                find.descendant(
                  of: voiceViewport,
                  matching: find.byType(TextField),
                ),
              )
              .controller
              ?.text,
          '14F',
        );

        // Switch back to Expense Planner, then dismiss back to centered orb.
        await tester.ensureVisible(expenseTab);
        await tester.tap(expenseTab);
        await _pumpFrames(tester);
        await tester.tap(
          find.byKey(const ValueKey<String>('voice-surface-dismiss')),
        );
        await _pumpFrames(tester);

        expect(voiceViewport, findsNothing);
        expect(
          find.byKey(const ValueKey<String>('voice-docked-bar')),
          findsNothing,
        );
        expect(
          tester.getSize(find.byKey(const ValueKey<String>('voice-shape'))),
          const Size.square(240),
        );
        expect(
          find.byKey(const ValueKey<String>('voice-surface-reopen')),
          findsOneWidget,
        );

        // Live ui_update delta on the dismissed Surface must NOT reopen it.
        thread.push(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 1,
          'event': <String, Object?>{
            'kind': 'surface_update',
            'surface': <String, Object?>{
              ..._richInteractiveSurface,
              'dataModel': <String, Object?>{
                'status': 'Updated while hidden',
                'notes': 'Initial note',
                'urgent': false,
              },
            },
            'updatedAt': '2026-12-16T12:00:05.000Z',
          },
        });
        await _pumpFrames(tester);
        expect(voiceViewport, findsNothing);

        // Manual reopen restores Expense Planner with BOTH local edit and live delta.
        await tester.tap(
          find.byKey(const ValueKey<String>('voice-surface-reopen')),
        );
        await _pumpFrames(tester);
        expect(voiceViewport, findsOneWidget);
        expect(
          find.descendant(
            of: voiceViewport,
            matching: find.text('Updated while hidden'),
          ),
          findsOneWidget,
        );
        expect(
          tester
              .widget<TextField>(
                find.descendant(
                  of: voiceViewport,
                  matching: find.byType(TextField),
                ),
              )
              .controller
              ?.text,
          'Keep across switch',
        );

        // Dismiss again, then deliver a brand-new surfaceId -> auto-opens the new Surface.
        await tester.tap(
          find.byKey(const ValueKey<String>('voice-surface-dismiss')),
        );
        await _pumpFrames(tester);
        expect(voiceViewport, findsNothing);

        thread.push(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 2,
          'event': <String, Object?>{
            'kind': 'surface',
            'messageId': 'msg-3',
            'surface': <String, Object?>{
              'surfaceId': 'surf-brand-new',
              'root': 'card',
              'components': <Object?>[
                <String, Object?>{
                  'id': 'card',
                  'component': 'Card',
                  'title': 'New Summary',
                  'child': 'txt',
                },
                <String, Object?>{
                  'id': 'txt',
                  'component': 'Text',
                  'text': 'Fresh live view',
                },
              ],
            },
            'createdAt': '2026-12-16T12:00:09.000Z',
          },
        });
        await _pumpFrames(tester);
        expect(voiceViewport, findsOneWidget);
        expect(
          find.descendant(
            of: voiceViewport,
            matching: find.text('Fresh live view'),
          ),
          findsOneWidget,
        );
      },
    );

    testWidgets(
      'supports Shopping List draft edits and submission inside Voice mode at $vpLabel',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        final _FakeThreadChannel thread = _FakeThreadChannel();
        final List<_FakeVoiceChannel> voices = <_FakeVoiceChannel>[];
        final List<Map<String, Object?>> postedDraftActions =
            <Map<String, Object?>>[];
        List<Map<String, Object?>> drafts = <Map<String, Object?>>[
          _shoppingDraftFixture(
            id: 'draft-voice-1',
            status: 'draft',
            listId: 'personal',
          ),
        ];

        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: _FakeAudio(),
              httpClient: MockClient((http.Request request) async {
                if (request.url.path == '/voice/status') {
                  return http.Response(
                    '{"dictation":true,"conversation":true}',
                    200,
                  );
                }
                if (request.url.path == '/health') {
                  return http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  );
                }
                if (request.url.path == '/auth/shopping-list/drafts') {
                  return http.Response(
                    jsonEncode(<String, Object?>{'surfaces': drafts}),
                    200,
                  );
                }
                if (request.url.path ==
                    '/auth/shopping-list/drafts/draft-voice-1') {
                  postedDraftActions.add(
                    jsonDecode(request.body) as Map<String, Object?>,
                  );
                  drafts = <Map<String, Object?>>[];
                  return http.Response(
                    '{"status":"submitted","approval":false}',
                    200,
                  );
                }
                return http.Response('{}', 404);
              }),
              webSocketChannelFactory: (Uri uri) {
                if (uri.path != '/voice') return thread;
                final _FakeVoiceChannel voice = _FakeVoiceChannel();
                voices.add(voice);
                return voice;
              },
            ),
          ),
        );
        await tester.pump();

        thread.push(<String, Object?>{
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

        await tester.tap(find.byTooltip('Start voice mode'));
        await tester.pump();
        voices.last.send(<String, Object?>{'type': 'ready'});
        await _pumpFrames(tester);

        final Finder voiceViewport = find.byKey(
          const ValueKey<String>('voice-surface-viewport'),
        );
        expect(voiceViewport, findsOneWidget);
        expect(
          find.descendant(
            of: voiceViewport,
            matching: find.text('Review Shopping List batch'),
          ),
          findsWidgets,
        );

        await tester.enterText(
          find.descendant(of: voiceViewport, matching: find.byType(TextField)),
          'Espresso\nOat milk',
        );
        await _pumpFrames(tester);

        await tester.tap(
          find.descendant(
            of: voiceViewport,
            matching: find.text('Submit batch'),
          ),
        );
        await _pumpFrames(tester);

        expect(postedDraftActions, hasLength(1));
        final Map<String, Object?>? action =
            postedDraftActions.single['action'] as Map<String, Object?>?;
        expect(action?['name'], 'submit');
        final Map<String, Object?>? ctx =
            action?['context'] as Map<String, Object?>?;
        expect(ctx?['itemsText'], 'Espresso\nOat milk');

        // Draft cleared after submission -> returns cleanly to centered orb.
        expect(voiceViewport, findsNothing);
      },
    );

    testWidgets(
      'keeps Approvals accessible and pauses mic while Surface is docked, and preserves read-only Surface restrictions at $vpLabel',
      (WidgetTester tester) async {
        _setViewport(tester, size);
        final _FakeThreadChannel thread = _FakeThreadChannel();
        final List<_FakeVoiceChannel> voices = <_FakeVoiceChannel>[];

        await tester.pumpWidget(
          MaterialApp(
            home: ThreadScreen(
              daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
              sessionToken: 'test-token',
              maxReconnectAttempts: 0,
              voiceAudio: _FakeAudio(),
              httpClient: MockClient(
                (http.Request request) async => switch (request.url.path) {
                  '/voice/status' => http.Response(
                    '{"dictation":true,"conversation":true}',
                    200,
                  ),
                  '/health' => http.Response(
                    '{"ok":true,"service":"alfred-daemon","protocolVersion":1}',
                    200,
                  ),
                  '/auth/shopping-list/drafts' => http.Response(
                    '{"surfaces":[]}',
                    200,
                  ),
                  _ => http.Response('{}', 404),
                },
              ),
              webSocketChannelFactory: (Uri uri) {
                if (uri.path != '/voice') return thread;
                final _FakeVoiceChannel voice = _FakeVoiceChannel();
                voices.add(voice);
                return voice;
              },
            ),
          ),
        );
        await tester.pump();

        thread.push(<String, Object?>{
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
                'role': 'agent',
                'text': '',
                'status': 'complete',
                'surface': _richInteractiveSurface,
                'createdAt': '2026-12-16T12:00:00.000Z',
              },
            ],
          },
        });
        await tester.pumpAndSettle();

        await tester.tap(find.byTooltip('Start voice mode'));
        await tester.pump();
        voices.last.send(<String, Object?>{'type': 'ready'});
        await tester.pump();

        // Pending Approval arrives while Surface is docked.
        thread.push(<String, Object?>{
          'type': 'delta',
          'protocolVersion': 1,
          'threadId': 'main',
          'seq': 1,
          'event': <String, Object?>{
            'kind': 'approval',
            'approval': _pendingApproval.toJson(),
          },
        });
        await _pumpFrames(tester);

        final Finder card = find.descendant(
          of: find.byType(VoiceModeScreen),
          matching: find.byType(ApprovalCard),
        );
        expect(card, findsOneWidget);
        expect(find.text('Paused'), findsOneWidget);
        final Rect screenRect = tester.getRect(find.byType(VoiceModeScreen));
        final Rect dockedRect = tester.getRect(
          find.byKey(const ValueKey<String>('voice-docked-bar')),
        );
        expect(screenRect.contains(tester.getRect(card).bottomRight), isTrue);
        expect(
          tester.getRect(card).bottom,
          lessThanOrEqualTo(dockedRect.top + 1),
        );

        await tester.tap(
          find.descendant(
            of: card,
            matching: find.widgetWithText(FilledButton, 'Approve'),
          ),
        );
        await tester.pump();
        expect(
          thread.sent.any(
            (Map<String, Object?> m) => m['type'] == 'approval_decision',
          ),
          isTrue,
        );

        // Read-only Surface (onAction: null, e.g. Trigger/Delegated) disables Buttons.
        final A2uiSurfaceController roController = A2uiSurfaceController(
          _richInteractiveSurface,
        );
        addTearDown(roController.dispose);
        final VoiceInput roVoice = VoiceInput.available(
          daemon: Uri.parse('http://127.0.0.1:4040'),
          token: 't',
          httpClient: MockClient(
            (http.Request _) async => http.Response('', 204),
          ),
          onFinal: (String _) {},
          onVoiceTurn: (String _) => 'req-ro',
          onDraft: (String _) {},
          audio: _FakeAudio(),
          channelFactory: (Uri _) => _FakeVoiceChannel(),
        )!;
        roVoice.enabled = true;
        roVoice.conversationEnabled = true;
        addTearDown(roVoice.dispose);

        await tester.pumpWidget(
          MaterialApp(
            home: MediaQuery(
              data: MediaQueryData(size: size),
              child: VoiceModeScreen(
                voice: roVoice,
                agent: const AgentAppearance(name: 'Alfred'),
                onEnd: roVoice.cancel,
                surfaces: <VoiceSurfaceEntry>[
                  VoiceSurfaceEntry(
                    id: 'surf-rich-voice',
                    title: 'Expense Planner',
                    controller: roController,
                    onAction: null,
                  ),
                ],
              ),
            ),
          ),
        );
        await _pumpFrames(tester);

        final FilledButton saveBtn = tester.widget<FilledButton>(
          find.widgetWithText(FilledButton, 'Save Expense Note'),
        );
        expect(saveBtn.onPressed, isNull);
        expect(
          find.textContaining('Save expense note to workspace'),
          findsOneWidget,
        );
      },
    );
  }
}
