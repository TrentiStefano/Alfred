import 'package:alfred_client/host_update_settings.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  testWidgets('Owner host update notice shows the version and dismisses', (
    WidgetTester tester,
  ) async {
    var dismissed = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: HostUpdateNotice(
            version: '2.3.4',
            onDismiss: () => dismissed = true,
          ),
        ),
      ),
    );

    expect(
      find.text('A host update, version 2.3.4, is available.'),
      findsOneWidget,
    );
    await tester.tap(find.text('Dismiss'));
    expect(dismissed, isTrue);
  });
}
