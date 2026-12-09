import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/host_update_settings.dart';
import 'package:alfred_client/permissions_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  Future<BorderRadiusGeometry?> noticeRadius(
    WidgetTester tester,
    Widget notice,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: alfredTheme(Brightness.light),
        home: Scaffold(body: notice),
      ),
    );
    return tester
        .widget<ClipRRect>(
          find.ancestor(
            of: find.byType(MaterialBanner),
            matching: find.byType(ClipRRect),
          ),
        )
        .borderRadius;
  }

  testWidgets('the host update notice is a 16px rounded banner', (
    WidgetTester tester,
  ) async {
    expect(
      await noticeRadius(
        tester,
        HostUpdateNotice(version: '1.2.0', onDismiss: () {}),
      ),
      BorderRadius.circular(AlfredRadii.card),
    );
  });

  testWidgets('the grant-again notice is a 16px rounded banner', (
    WidgetTester tester,
  ) async {
    expect(
      await noticeRadius(tester, RegrantNotice(onDismiss: () {})),
      BorderRadius.circular(AlfredRadii.card),
    );
  });
}
