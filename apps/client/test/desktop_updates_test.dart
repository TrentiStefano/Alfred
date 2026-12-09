import 'package:alfred_client/desktop_updates.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

final class _Storage implements DesktopUpdateStorage {
  bool enabled = false;
  String? dismissed;
  DateTime? checked;
  @override
  Future<bool> automaticChecksEnabled() async => enabled;
  @override
  Future<void> setAutomaticChecksEnabled(bool value) async => enabled = value;
  @override
  Future<String?> dismissedVersion() async => dismissed;
  @override
  Future<void> dismissVersion(String version) async => dismissed = version;
  @override
  Future<DateTime?> lastCheck() async => checked;
  @override
  Future<void> setLastCheck(DateTime time) async => checked = time;
}

final class _Checker implements DesktopReleaseChecker {
  int checks = 0;
  int launches = 0;
  @override
  Future<DesktopRelease> check() async {
    checks++;
    return DesktopRelease(
      version: '2.0.0',
      notes: 'Release notes',
      downloadUrl: Uri.https('example.com', '/installer'),
      fileName: 'installer.exe',
      sha256: 'hash',
      size: 1,
    );
  }

  @override
  Future<void> downloadAndLaunch(DesktopRelease release) async => launches++;
}

Future<void> _pump(
  WidgetTester tester,
  _Checker checker,
  _Storage storage,
) async {
  final DesktopUpdateController controller = DesktopUpdateController(
    checker: checker,
    storage: storage,
  );
  addTearDown(controller.dispose);
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(body: DesktopUpdatesSettings(controller: controller)),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('automatic checks stay off until enabled and Check now works', (
    WidgetTester tester,
  ) async {
    final _Checker checker = _Checker();
    final _Storage storage = _Storage();
    await _pump(tester, checker, storage);
    expect(checker.checks, 0);
    await tester.tap(find.text('Check now'));
    await tester.pumpAndSettle();
    expect(checker.checks, 1);
    expect(find.text('Release notes'), findsOneWidget);
  });

  testWidgets('weekly opt-in persists and installer handoff is explicit', (
    WidgetTester tester,
  ) async {
    final _Checker checker = _Checker();
    final _Storage storage = _Storage();
    await _pump(tester, checker, storage);
    await tester.tap(find.text('Check for updates weekly'));
    await tester.pumpAndSettle();
    expect(storage.enabled, isTrue);
    expect(checker.checks, 1);
    expect(checker.launches, 0);
    await tester.tap(find.text('Download and install'));
    await tester.pumpAndSettle();
    expect(checker.launches, 1);
  });

  testWidgets('a version notice can be dismissed', (WidgetTester tester) async {
    final _Checker checker = _Checker();
    final _Storage storage = _Storage()..dismissed = '2.0.0';
    await _pump(tester, checker, storage);
    await tester.tap(find.text('Check now'));
    await tester.pumpAndSettle();
    expect(find.text('Version 2.0.0'), findsOneWidget);
    expect(find.text('Release notes'), findsOneWidget);
    expect(find.text('Download and install'), findsOneWidget);
    expect(find.text('Dismiss'), findsNothing);
  });

  testWidgets(
    'an opted-in release shows one dismissible notice on the Thread',
    (WidgetTester tester) async {
      final _Checker checker = _Checker();
      final _Storage storage = _Storage()..enabled = true;
      final DesktopUpdateController controller = DesktopUpdateController(
        checker: checker,
        storage: storage,
      );
      addTearDown(controller.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Stack(
              children: <Widget>[
                DesktopUpdateMonitor(controller: controller),
                const Center(child: Text('Thread content')),
              ],
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(checker.checks, 1);
      expect(find.text('Alfred 2.0.0 is available.'), findsOneWidget);
      await tester.tap(find.text('Dismiss'));
      await tester.pumpAndSettle();
      expect(storage.dismissed, '2.0.0');
      expect(find.byType(MaterialBanner), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
