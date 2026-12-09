import 'package:alfred_client/agent_appearance.dart';
import 'package:alfred_client/agent_editor.dart';
import 'package:alfred_client/alfred_theme.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void _setViewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

void main() {
  for (final Size viewport in const <Size>[Size(1280, 800), Size(390, 844)]) {
    testWidgets(
      'AgentEditor uses 24px dialog, 10px preview block and chips at ${viewport.width.toInt()}x${viewport.height.toInt()}',
      (WidgetTester tester) async {
        _setViewport(tester, viewport);
        AgentAppearance? saved;

        await tester.pumpWidget(
          MaterialApp(
            theme: alfredTheme(Brightness.light),
            home: Builder(
              builder: (BuildContext context) => Scaffold(
                body: Center(
                  child: FilledButton(
                    onPressed: () => showDialog<AgentAppearance>(
                      context: context,
                      builder: (BuildContext _) => AgentEditor(
                        appearance: const AgentAppearance(
                          name: 'Alfred',
                          avatar: AgentAvatar.solo,
                          ink: AgentInk.black,
                        ),
                        onSave: (AgentAppearance next) async {
                          saved = next;
                          return next;
                        },
                      ),
                    ),
                    child: const Text('Open'),
                  ),
                ),
              ),
            ),
          ),
        );

        await tester.tap(find.text('Open'));
        await tester.pumpAndSettle();

        final AlertDialog dialog = tester.widget<AlertDialog>(
          find.byType(AlertDialog),
        );
        expect(
          dialog.shape,
          RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.dialog),
          ),
        );

        final Finder previewBlock = find.ancestor(
          of: find.byType(AgentAvatarImage).first,
          matching: find.byWidgetPredicate((Widget w) {
            if (w is Container && w.decoration is BoxDecoration) {
              return (w.decoration! as BoxDecoration).borderRadius ==
                  BorderRadius.circular(AlfredRadii.innerBlock);
            }
            return false;
          }),
        );
        expect(previewBlock, findsOneWidget);

        final ChoiceChip blueChip = tester.widget<ChoiceChip>(
          find.widgetWithText(ChoiceChip, 'Blue'),
        );
        expect(
          blueChip.shape,
          RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
          ),
        );

        await tester.enterText(
          find.widgetWithText(TextField, 'Name'),
          'Researcher',
        );
        await tester.tap(find.byTooltip('Pair right'));
        await tester.tap(find.text('Blue'));
        await tester.pumpAndSettle();

        await tester.tap(find.widgetWithText(FilledButton, 'Save'));
        await tester.pumpAndSettle();

        expect(saved?.name, 'Researcher');
        expect(saved?.avatar, AgentAvatar.pairRight);
        expect(saved?.ink, AgentInk.blue);
        expect(tester.takeException(), isNull);
      },
    );
  }
}
