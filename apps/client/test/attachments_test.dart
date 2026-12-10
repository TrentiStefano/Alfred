import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/attachment_opener.dart';
import 'package:alfred_client/attachment_drop.dart';
import 'package:alfred_client/attachment_picker.dart';
import 'package:alfred_client/attachments.dart';
import 'package:alfred_client/thread_screen.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

/// A 1×1 transparent PNG.
final Uint8List _png = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
);

PickedFile _photo(String name) =>
    PickedFile(name: name, mediaType: 'image/png', bytes: _png);

class _FakePicker implements AttachmentPicker {
  _FakePicker({required this.canUseCamera});

  @override
  final bool canUseCamera;
  final List<AttachmentSource> asked = <AttachmentSource>[];
  final List<Rect?> anchors = <Rect?>[];
  List<PickedFile> next = const <PickedFile>[];

  @override
  Future<List<PickedFile>> pick(AttachmentSource source, {Rect? anchor}) async {
    asked.add(source);
    anchors.add(anchor);
    return next;
  }
}

/// Stands in for the browser's (or a Desktop plugin's) drops and pastes.
class _FakeDrop implements AttachmentDropSource {
  void Function(List<PickedFile>)? _onFiles;
  void Function(bool)? _onHover;
  int listens = 0;

  bool get listening => _onFiles != null;

  @override
  void Function() listen({
    required void Function(List<PickedFile> files) onFiles,
    required void Function(bool hovering) onHover,
  }) {
    listens++;
    _onFiles = onFiles;
    _onHover = onHover;
    return () {
      _onFiles = null;
      _onHover = null;
    };
  }

  void drop(List<PickedFile> files) => _onFiles!(files);
  void hover(bool value) => _onHover!(value);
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

/// The daemon's end of `/ws`: records what the client sends.
class _Channel extends StreamChannelMixin<Object?> implements WebSocketChannel {
  _Channel() : _controller = StreamChannelController<Object?>(sync: true) {
    _controller.local.stream.listen((Object? raw) {
      sent.add(ClientMessage.fromJsonObject(jsonDecode(raw! as String)));
    });
  }

  final StreamChannelController<Object?> _controller;
  final List<ClientMessage> sent = <ClientMessage>[];

  Iterable<ClientSubmitMessage> get submissions =>
      sent.whereType<ClientSubmitMessage>();

  void send(DaemonMessage message) =>
      _controller.local.sink.add(jsonEncode(message.toJson()));

  @override
  Stream<Object?> get stream => _controller.foreign.stream;

  @override
  late final WebSocketSink sink = _Sink(_controller.foreign.sink);

  @override
  Future<void> get ready => Future<void>.value();

  @override
  String? get protocol => null;

  @override
  int? get closeCode => null;

  @override
  String? get closeReason => null;
}

/// The daemon's `/auth/attachments`: keeps uploads and serves their bytes.
class _Daemon {
  final List<http.Request> uploads = <http.Request>[];
  String? refuseWith;

  Future<http.Response> handle(http.Request request) async {
    final String path = request.url.path;
    if (path == '/auth/attachments' && request.method == 'POST') {
      if (refuseWith != null) {
        return http.Response(
          jsonEncode(<String, Object?>{
            'error': 'unsupported_type',
            'message': refuseWith,
          }),
          415,
        );
      }
      uploads.add(request);
      final String name = request.url.queryParameters['name']!;
      return http.Response(
        jsonEncode(<String, Object?>{
          'id': 'att_photo000${uploads.length}',
          'name': name,
          'kind': request.headers['content-type']!.startsWith('image/')
              ? 'photo'
              : 'file',
          'mediaType': request.headers['content-type'],
          'size': request.bodyBytes.length,
          'createdAt': '2026-12-10T09:00:00.000Z',
          'source': 'person',
          'threadId': request.url.queryParameters['threadId'],
        }),
        201,
      );
    }
    if (path.startsWith('/auth/attachments/att_')) {
      return http.Response.bytes(
        _png,
        200,
        headers: <String, String>{'content-type': 'image/png'},
      );
    }
    return http.Response('{}', 404);
  }
}

void _viewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
}

Future<(_Channel, _FakePicker, _Daemon)> _pump(
  WidgetTester tester, {
  required bool phone,
  List<ThreadMessage> messages = const <ThreadMessage>[],
  AttachmentOpener? opener,
  AttachmentDropSource? dropSource,
}) async {
  _viewport(tester, phone ? const Size(390, 844) : const Size(1280, 800));
  final _Channel channel = _Channel();
  // A camera-capable picker, as in a web build: the layout alone decides whether "Take photo" shows.
  final _FakePicker picker = _FakePicker(canUseCamera: true);
  final _Daemon daemon = _Daemon();
  int requests = 0;
  await tester.pumpWidget(
    MaterialApp(
      theme: ThemeData(platform: TargetPlatform.android),
      home: ThreadScreen(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        sessionToken: 'test-token',
        httpClient: MockClient(daemon.handle),
        webSocketChannelFactory: (Uri _) => channel,
        requestIdGenerator: () => 'req-${++requests}',
        attachmentPicker: picker,
        attachmentOpener: opener,
        attachmentDropSource: dropSource,
        webOverrideForTest: false,
      ),
    ),
  );
  await tester.pump();
  channel.send(
    DaemonSnapshotMessage(
      protocolVersion: 1,
      seq: 0,
      thread: ThreadSnapshot(
        id: kDefaultMainThreadId,
        agentName: kDefaultMainAgentName,
        status: ThreadStatus.idle,
        messages: messages,
      ),
    ),
  );
  await tester.pumpAndSettle();
  return (channel, picker, daemon);
}

Future<void> _choose(WidgetTester tester, String entry) async {
  await tester.tap(find.byTooltip('Attach'));
  await tester.pumpAndSettle();
  await tester.tap(find.text(entry));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'on iPhone, the "+" menu opens above the Chat composer, and the picker grows from "+"',
    (WidgetTester tester) async {
      final (_, _FakePicker picker, _) = await _pump(tester, phone: true);
      final Rect plus = tester.getRect(find.byTooltip('Attach'));

      await tester.tap(find.byTooltip('Attach'));
      await tester.pumpAndSettle();
      final Rect menu = tester.getRect(
        find
            .ancestor(
              of: find.text('Take photo'),
              matching: find.byType(Material),
            )
            .first,
      );
      expect(menu.bottom, lessThan(plus.top));
      expect(menu.left, closeTo(plus.left, 4));

      await tester.tap(find.text('Choose photo'));
      await tester.pumpAndSettle();
      expect(find.text('Take photo'), findsNothing);
      expect(picker.asked, <AttachmentSource>[AttachmentSource.photos]);
      expect(picker.anchors.single?.contains(plus.center), isTrue);
    },
  );

  testWidgets(
    'on iPhone, chosen photos upload, can be removed, and go out alone',
    (WidgetTester tester) async {
      final (_Channel channel, _FakePicker picker, _Daemon daemon) =
          await _pump(tester, phone: true);

      await tester.tap(find.byTooltip('Attach'));
      await tester.pumpAndSettle();
      expect(find.text('Take photo'), findsOneWidget);
      expect(find.text('Choose photo'), findsOneWidget);
      expect(find.text('Choose file'), findsOneWidget);
      await tester.tapAt(const Offset(10, 10));
      await tester.pumpAndSettle();

      picker.next = <PickedFile>[_photo('a.png'), _photo('b.png')];
      await _choose(tester, 'Choose photo');
      expect(picker.asked, <AttachmentSource>[AttachmentSource.photos]);
      expect(daemon.uploads, hasLength(2));
      expect(daemon.uploads.first.url.queryParameters, <String, String>{
        'name': 'a.png',
        'threadId': kDefaultMainThreadId,
      });
      expect(
        daemon.uploads.first.headers['authorization'],
        'Bearer test-token',
      );

      await tester.tap(find.byTooltip('Remove b.png'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('Remove b.png'), findsNothing);
      expect(find.byTooltip('Remove a.png'), findsOneWidget);

      await tester.tap(find.byTooltip('Send'));
      await tester.pumpAndSettle();
      final ClientSubmitMessage sent = channel.submissions.single;
      expect(sent.text, '');
      expect(sent.attachments, <String>['att_photo0001']);
      expect(find.byTooltip('Remove a.png'), findsNothing);
    },
  );

  testWidgets('a message carries at most 10 Attachments', (
    WidgetTester tester,
  ) async {
    final (_, _FakePicker picker, _Daemon daemon) = await _pump(
      tester,
      phone: true,
    );
    picker.next = <PickedFile>[for (int i = 0; i < 11; i++) _photo('p$i.png')];
    await _choose(tester, 'Choose photo');
    expect(
      daemon.uploads.map((http.Request r) => r.url.queryParameters['name']),
      <String>[for (int i = 0; i < 10; i++) 'p$i.png'],
    );
    expect(find.text(tooManyAttachments), findsOneWidget);
    final IconButton attach = tester.widget(
      find.widgetWithIcon(IconButton, Icons.add_rounded),
    );
    expect(attach.onPressed, isNull);
  });

  testWidgets('a file the daemon refuses shows why and is not kept', (
    WidgetTester tester,
  ) async {
    final (_, _FakePicker picker, _Daemon daemon) = await _pump(
      tester,
      phone: true,
    );
    daemon.refuseWith = "Alfred can't read this kind of file yet.";
    picker.next = <PickedFile>[
      PickedFile(
        name: 'notes.zip',
        mediaType: 'application/zip',
        bytes: Uint8List(4),
      ),
    ];
    await _choose(tester, 'Choose file');
    expect(
      find.text("Alfred can't read this kind of file yet."),
      findsOneWidget,
    );
    expect(find.byTooltip('Remove notes.zip'), findsNothing);
  });

  testWidgets(
    "a photo the Agent's model can't see comes back to the Chat composer",
    (WidgetTester tester) async {
      final (_Channel channel, _FakePicker picker, _) = await _pump(
        tester,
        phone: true,
      );
      picker.next = <PickedFile>[_photo('a.png')];
      await _choose(tester, 'Take photo');
      await tester.enterText(find.byType(TextField), 'What is this?');
      await tester.tap(find.byTooltip('Send'));
      await tester.pumpAndSettle();
      expect(channel.submissions.single.attachments, <String>['att_photo0001']);

      channel.send(
        const DaemonErrorMessage(
          code: ProtocolErrorCode.attachmentRefused,
          message: "This Agent's model can't see images",
          threadId: kDefaultMainThreadId,
          requestId: 'req-1',
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text("This Agent's model can't see images"), findsOneWidget);
      expect(find.byTooltip('Remove a.png'), findsOneWidget);
      expect(find.text('What is this?'), findsOneWidget);
    },
  );

  testWidgets('sent photos show in the Thread and open full-screen', (
    WidgetTester tester,
  ) async {
    await _pump(
      tester,
      phone: true,
      messages: const <ThreadMessage>[
        ThreadMessage(
          id: 'entry-1',
          role: ThreadMessageRole.owner,
          text: 'Look',
          status: ThreadMessageStatus.complete,
          createdAt: '2026-12-10T09:00:00.000Z',
          attachments: <AttachmentRef>[
            AttachmentRef(
              id: 'att_photo0001',
              name: 'receipt.jpg',
              kind: AttachmentKind.photo,
              mediaType: 'image/jpeg',
              size: 1200,
            ),
          ],
        ),
      ],
    );
    final Finder thumbnail = find.byKey(
      const ValueKey<String>('attachment-att_photo0001'),
    );
    expect(thumbnail, findsOneWidget);
    expect(
      find.descendant(of: thumbnail, matching: find.byType(Image)),
      findsOneWidget,
    );

    await tester.tap(thumbnail);
    await tester.pumpAndSettle();
    expect(find.byType(InteractiveViewer), findsOneWidget);
    await tester.tap(find.byTooltip('Close'));
    await tester.pumpAndSettle();
    expect(find.byType(InteractiveViewer), findsNothing);
  });

  testWidgets('on Desktop, dropped and pasted photos join the message', (
    WidgetTester tester,
  ) async {
    final _FakeDrop drop = _FakeDrop();
    final (_Channel channel, _, _Daemon daemon) = await _pump(
      tester,
      phone: false,
      dropSource: drop,
    );
    expect(drop.listening, isTrue);
    expect(find.text('Drop to attach'), findsNothing);

    drop.hover(true);
    await tester.pump();
    expect(find.text('Drop to attach'), findsOneWidget);

    drop.drop(<PickedFile>[_photo('dropped.png')]);
    drop.hover(false);
    await tester.pumpAndSettle();
    expect(find.text('Drop to attach'), findsNothing);
    expect(find.byTooltip('Remove dropped.png'), findsOneWidget);

    drop.drop(<PickedFile>[_photo('pasted.png')]);
    await tester.pumpAndSettle();
    expect(daemon.uploads, hasLength(2));
    expect(daemon.uploads.last.url.queryParameters['threadId'], isNotNull);

    await tester.tap(find.byTooltip('Send'));
    await tester.pumpAndSettle();
    expect(channel.submissions.single.attachments, <String>[
      'att_photo0001',
      'att_photo0002',
    ]);
  });

  testWidgets('the phone layout does not listen for drops', (
    WidgetTester tester,
  ) async {
    final _FakeDrop drop = _FakeDrop();
    await _pump(tester, phone: true, dropSource: drop);
    expect(drop.listening, isFalse);
  });

  testWidgets('resizing between layouts starts and stops listening', (
    WidgetTester tester,
  ) async {
    final _FakeDrop drop = _FakeDrop();
    await _pump(tester, phone: false, dropSource: drop);
    expect(drop.listening, isTrue);
    tester.view.physicalSize = const Size(390, 844);
    await tester.pumpAndSettle();
    expect(drop.listening, isFalse);
    tester.view.physicalSize = const Size(1280, 800);
    await tester.pumpAndSettle();
    expect(drop.listening, isTrue);
  });

  testWidgets('on Desktop, "+" offers photos and files but no camera', (
    WidgetTester tester,
  ) async {
    final (_Channel channel, _FakePicker picker, _) = await _pump(
      tester,
      phone: false,
    );
    await tester.tap(find.byTooltip('Attach'));
    await tester.pumpAndSettle();
    expect(find.text('Take photo'), findsNothing);
    expect(find.text('Choose file'), findsOneWidget);
    await tester.tapAt(const Offset(10, 10));
    await tester.pumpAndSettle();

    picker.next = <PickedFile>[_photo('screen.png')];
    await _choose(tester, 'Choose photo');
    await tester.enterText(find.byType(TextField), 'Here');
    await tester.tap(find.byTooltip('Send'));
    await tester.pumpAndSettle();
    expect(channel.submissions.single.text, 'Here');
    expect(channel.submissions.single.attachments, <String>['att_photo0001']);
  });

  for (final bool phone in <bool>[true, false]) {
    final String where = phone ? 'phone' : 'Desktop';

    testWidgets('on $where, a chosen file shows as a chip and goes out', (
      WidgetTester tester,
    ) async {
      final (_Channel channel, _FakePicker picker, _Daemon daemon) =
          await _pump(tester, phone: phone);
      picker.next = <PickedFile>[
        PickedFile(
          name: 'notes.txt',
          mediaType: 'text/plain',
          bytes: Uint8List.fromList(utf8.encode('Buy oat milk.')),
        ),
      ];
      await _choose(tester, 'Choose file');
      expect(daemon.uploads.single.headers['content-type'], contains('text/'));
      expect(find.text('notes.txt'), findsOneWidget);
      expect(find.text('13 B'), findsOneWidget);

      await tester.tap(find.byTooltip('Send'));
      await tester.pumpAndSettle();
      expect(channel.submissions.single.attachments, <String>['att_photo0001']);
    });

    testWidgets('on $where, a file chip in a bubble opens the file on tap', (
      WidgetTester tester,
    ) async {
      final List<(AttachmentRef, Uint8List)> opened =
          <(AttachmentRef, Uint8List)>[];
      await _pump(
        tester,
        phone: phone,
        opener: (AttachmentRef ref, Uint8List bytes) async =>
            opened.add((ref, bytes)),
        messages: const <ThreadMessage>[
          ThreadMessage(
            id: 'entry-1',
            role: ThreadMessageRole.owner,
            text: 'Read this',
            status: ThreadMessageStatus.complete,
            createdAt: '2026-12-10T09:00:00.000Z',
            attachments: <AttachmentRef>[
              AttachmentRef(
                id: 'att_file0001',
                name: 'plan.pdf',
                kind: AttachmentKind.file,
                mediaType: 'application/pdf',
                size: 2048,
              ),
            ],
          ),
        ],
      );
      expect(find.text('plan.pdf · 2 KB'), findsOneWidget);
      await tester.tap(find.text('plan.pdf · 2 KB'));
      await tester.pumpAndSettle();
      expect(opened, hasLength(1));
      expect(opened.single.$1.id, 'att_file0001');
      expect(opened.single.$1.mediaType, 'application/pdf');
      expect(opened.single.$2, _png);
    });

    testWidgets(
      'on $where, an Attachment the Agent created shows in its reply',
      (WidgetTester tester) async {
        final List<(AttachmentRef, Uint8List)> opened =
            <(AttachmentRef, Uint8List)>[];
        await _pump(
          tester,
          phone: phone,
          opener: (AttachmentRef ref, Uint8List bytes) async =>
              opened.add((ref, bytes)),
          messages: const <ThreadMessage>[
            ThreadMessage(
              id: 'entry-2',
              role: ThreadMessageRole.agent,
              text: 'Here is the plan.',
              status: ThreadMessageStatus.complete,
              createdAt: '2026-12-10T09:00:00.000Z',
              attachments: <AttachmentRef>[
                AttachmentRef(
                  id: 'att_file0002',
                  name: 'plan.md',
                  kind: AttachmentKind.file,
                  mediaType: 'text/markdown',
                  size: 512,
                ),
              ],
            ),
          ],
        );
        expect(find.text('Here is the plan.'), findsOneWidget);
        expect(find.text('plan.md · 512 B'), findsOneWidget);
        await tester.tap(find.text('plan.md · 512 B'));
        await tester.pumpAndSettle();
        expect(opened.single.$1.id, 'att_file0002');
      },
    );
  }

  testWidgets("a file that can't be opened says so", (
    WidgetTester tester,
  ) async {
    await _pump(
      tester,
      phone: true,
      opener: (AttachmentRef ref, Uint8List bytes) async =>
          throw Exception('no app'),
      messages: const <ThreadMessage>[
        ThreadMessage(
          id: 'entry-1',
          role: ThreadMessageRole.owner,
          text: 'Read this',
          status: ThreadMessageStatus.complete,
          createdAt: '2026-12-10T09:00:00.000Z',
          attachments: <AttachmentRef>[
            AttachmentRef(
              id: 'att_file0001',
              name: 'data.csv',
              kind: AttachmentKind.file,
              mediaType: 'text/csv',
              size: 10,
            ),
          ],
        ),
      ],
    );
    await tester.tap(find.text('data.csv · 10 B'));
    await tester.pumpAndSettle();
    expect(find.text("Alfred couldn't open this file."), findsOneWidget);
  });
}
