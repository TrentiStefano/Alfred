import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/approval_card.dart';
import 'package:alfred_client/attachments.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';

/// A 1×1 transparent PNG.
final Uint8List _png = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
);

const Approval _approval = Approval(
  id: 'apv-1',
  threadId: 'main',
  agentId: 'main',
  agentName: 'Alfred',
  tool: 'alfred_save_note',
  toolLabel: 'Save a note',
  risk: ApprovalRisk.write,
  arguments: <String, Object?>{'text': 'File att_photo0001 and the list'},
  attachments: <AttachmentRef>[
    AttachmentRef(
      id: 'att_photo0001',
      name: 'receipt.png',
      kind: AttachmentKind.photo,
      mediaType: 'image/png',
      size: 70,
    ),
    AttachmentRef(
      id: 'att_list0001',
      name: 'list.txt',
      kind: AttachmentKind.file,
      mediaType: 'text/plain',
      size: 4,
    ),
  ],
  digest: '3f1c9a2be4d07a6655c1d0b8e9f2a7c4d3b1e0f9a8c7b6d5e4f3a2b1c0d9e8f7',
  status: ApprovalStatus.pending,
  createdAt: '2026-12-01T10:00:00.000Z',
  expiresAt: '2026-12-08T10:00:00.000Z',
);

AttachmentClient _client() => AttachmentClient(
  daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
  token: 'token',
  httpClient: MockClient(
    (http.Request request) async => http.Response.bytes(_png, 200),
  ),
);

Widget _card(Approval approval, {AttachmentClient? client}) => MaterialApp(
  theme: alfredTheme(Brightness.light),
  home: Scaffold(
    body: SingleChildScrollView(
      padding: const EdgeInsets.all(16),
      child: ApprovalCard(
        approval: approval,
        answering: false,
        attachmentClient: client,
        onAnswer: (
          ApprovalDecision decision, {
          String? note,
          String? password,
          bool allowFromNowOn = false,
        }) {},
      ),
    ),
  ),
);

void main() {
  for (final Size viewport in const <Size>[Size(1280, 800), Size(390, 844)]) {
    final String size = '${viewport.width.toInt()}x${viewport.height.toInt()}';

    testWidgets(
      'an Approval card shows the Attachments it refers to at $size',
      (WidgetTester tester) async {
        tester.view.physicalSize = viewport;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

        await tester.pumpWidget(_card(_approval, client: _client()));
        await tester.pumpAndSettle();

        expect(find.byType(MessageAttachments), findsOneWidget);
        expect(find.byType(Image), findsOneWidget);
        expect(
          find.byKey(const ValueKey<String>('attachment-att_list0001')),
          findsOneWidget,
        );
        expect(find.textContaining('list.txt'), findsOneWidget);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets('an Approval card without Attachments shows none', (
    WidgetTester tester,
  ) async {
    const Approval plain = Approval(
      id: 'apv-2',
      threadId: 'main',
      agentName: 'Alfred',
      tool: 'alfred_save_note',
      toolLabel: 'Save a note',
      risk: ApprovalRisk.write,
      arguments: <String, Object?>{'text': 'Buy stamps'},
      digest: 'digest-2',
      status: ApprovalStatus.pending,
      createdAt: '2026-12-01T10:00:00.000Z',
      expiresAt: '2026-12-08T10:00:00.000Z',
    );

    await tester.pumpWidget(_card(plain, client: _client()));
    await tester.pumpAndSettle();

    expect(find.byType(MessageAttachments), findsNothing);
  });

  test('an Approval keeps its Attachments through JSON', () {
    final Approval parsed = Approval.fromJsonObject(_approval.toJson());

    expect(parsed.attachments.map((AttachmentRef a) => a.id), <String>[
      'att_photo0001',
      'att_list0001',
    ]);
  });
}
