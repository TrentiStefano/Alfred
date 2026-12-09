import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/approval_card.dart';
import 'package:alfred_client/approvals_screen.dart';
import 'package:alfred_client/ws_client.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void _setViewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

const Approval _writeApproval = Approval(
  id: 'apv-write-1',
  threadId: 'main',
  agentId: 'main',
  agentName: 'Alfred',
  tool: 'notes.save',
  toolLabel: 'Save note',
  risk: ApprovalRisk.write,
  arguments: <String, Object?>{'title': 'Groceries'},
  digest: 'digest-write',
  status: ApprovalStatus.pending,
  createdAt: '2026-12-01T10:00:00.000Z',
  expiresAt: '2026-12-01T10:15:00.000Z',
);

const Approval _destructiveApproval = Approval(
  id: 'apv-del-1',
  threadId: 'main',
  agentId: 'main',
  agentName: 'Alfred',
  tool: 'notes.delete',
  toolLabel: 'Delete note',
  risk: ApprovalRisk.destructive,
  arguments: <String, Object?>{'id': 'note-1'},
  digest: 'digest-del',
  status: ApprovalStatus.pending,
  createdAt: '2026-12-01T10:00:00.000Z',
  expiresAt: '2026-12-01T10:15:00.000Z',
);

void main() {
  for (final Size viewport in const <Size>[Size(1280, 800), Size(390, 844)]) {
    testWidgets(
      'ApprovalsScreen empty state uses centered 720px layout and 16px card at ${viewport.width.toInt()}x${viewport.height.toInt()}',
      (WidgetTester tester) async {
        _setViewport(tester, viewport);
        final AlfredWsClient client = AlfredWsClient(
          daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        );
        addTearDown(client.dispose);

        await tester.pumpWidget(
          MaterialApp(
            theme: alfredTheme(Brightness.light),
            home: ApprovalsScreen(
              client: client,
              focusId: 'missing-id',
              onBack: () {},
              onShowAll: () {},
            ),
          ),
        );
        await tester.pumpAndSettle();

        final Finder emptyText = find.text(
          'This Approval was already answered or is no longer waiting.',
        );
        expect(emptyText, findsOneWidget);
        expect(
          find.widgetWithText(OutlinedButton, 'Show all Approvals'),
          findsOneWidget,
        );

        final Finder emptyCardFinder = find.ancestor(
          of: emptyText,
          matching: find.byType(Card),
        );
        expect(emptyCardFinder, findsOneWidget);
        final Card emptyCard = tester.widget<Card>(emptyCardFinder);
        expect(
          emptyCard.shape,
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder s) => s.borderRadius,
            'borderRadius',
            BorderRadius.circular(AlfredRadii.card),
          ),
        );

        final Rect cardRect = tester.getRect(emptyCardFinder);
        expect(cardRect.width, lessThanOrEqualTo(720));
        if (viewport.width >= 720) {
          expect(cardRect.center.dx, closeTo(viewport.width / 2, 1.0));
        }
        expect(tester.takeException(), isNull);
      },
    );

    testWidgets(
      'Approval reject and password dialogs use 24px corners and 10px inner block at ${viewport.width.toInt()}x${viewport.height.toInt()}',
      (WidgetTester tester) async {
        _setViewport(tester, viewport);
        ApprovalDecision? lastDecision;
        String? lastNote;
        String? lastPassword;

        await tester.pumpWidget(
          MaterialApp(
            theme: alfredTheme(Brightness.light),
            home: Scaffold(
              body: SingleChildScrollView(
                padding: const EdgeInsets.all(16),
                child: Column(
                  children: <Widget>[
                    ApprovalCard(
                      approval: _writeApproval,
                      answering: false,
                      onAnswer:
                          (
                            ApprovalDecision decision, {
                            String? note,
                            String? password,
                            bool allowFromNowOn = false,
                          }) {
                            lastDecision = decision;
                            lastNote = note;
                          },
                    ),
                    ApprovalCard(
                      approval: _destructiveApproval,
                      answering: false,
                      onAnswer:
                          (
                            ApprovalDecision decision, {
                            String? note,
                            String? password,
                            bool allowFromNowOn = false,
                          }) {
                            lastDecision = decision;
                            lastPassword = password;
                          },
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        // Open Reject dialog on write approval.
        await tester.tap(find.widgetWithText(OutlinedButton, 'Reject').first);
        await tester.pumpAndSettle();

        final AlertDialog rejectDialog = tester.widget<AlertDialog>(
          find.byType(AlertDialog),
        );
        expect(
          rejectDialog.shape,
          RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.dialog),
          ),
        );
        await tester.enterText(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.byType(TextField),
          ),
          'Not now',
        );
        await tester.tap(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.widgetWithText(FilledButton, 'Reject'),
          ),
        );
        await tester.pumpAndSettle();
        expect(lastDecision, ApprovalDecision.reject);
        expect(lastNote, 'Not now');

        // Open Password dialog on destructive approval.
        final Finder approveDestructive = find
            .widgetWithText(FilledButton, 'Approve')
            .last;
        await tester.ensureVisible(approveDestructive);
        await tester.tap(approveDestructive);
        await tester.pumpAndSettle();

        final AlertDialog passwordDialog = tester.widget<AlertDialog>(
          find.byType(AlertDialog),
        );
        expect(
          passwordDialog.shape,
          RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.dialog),
          ),
        );

        final Finder warningText = find.textContaining('is hard to undo');
        final Finder innerBlock = find.ancestor(
          of: warningText,
          matching: find.byWidgetPredicate((Widget w) {
            if (w is Container && w.decoration is BoxDecoration) {
              return (w.decoration! as BoxDecoration).borderRadius ==
                  BorderRadius.circular(AlfredRadii.innerBlock);
            }
            return false;
          }),
        );
        expect(innerBlock, findsOneWidget);

        await tester.enterText(
          find.widgetWithText(TextField, 'Password'),
          'secret-pass',
        );
        await tester.tap(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.widgetWithText(FilledButton, 'Approve'),
          ),
        );
        await tester.pumpAndSettle();
        expect(lastDecision, ApprovalDecision.approve);
        expect(lastPassword, 'secret-pass');
        expect(tester.takeException(), isNull);
      },
    );
  }
}
