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
  DesktopUpdateException? failure;
  @override
  Future<DesktopRelease> check() async {
    checks++;
    if (failure case final DesktopUpdateException error) throw error;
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

  testWidgets(
    'the weekly opt-in survives a restart and checks only once a week has passed',
    (WidgetTester tester) async {
      final _Checker checker = _Checker();
      final DateTime lastWeek = DateTime.utc(2026, 1, 1);
      final _Storage storage = _Storage()
        ..enabled = true
        ..checked = lastWeek;
      DateTime now = lastWeek.add(const Duration(days: 3));
      final DesktopUpdateController controller = DesktopUpdateController(
        checker: checker,
        storage: storage,
        now: () => now,
      );
      addTearDown(controller.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: DesktopUpdateMonitor(controller: controller)),
        ),
      );
      await tester.pumpAndSettle();
      expect(controller.enabled, isTrue);
      expect(checker.checks, 0);

      now = lastWeek.add(const Duration(days: 7));
      await tester.pump(const Duration(days: 1));
      await tester.pumpAndSettle();
      expect(checker.checks, 1);
      expect(storage.checked, now);

      now = now.add(const Duration(days: 2));
      await tester.pump(const Duration(days: 1));
      await tester.pumpAndSettle();
      expect(checker.checks, 1);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('a dismissed version stays dismissed after a restart', (
    WidgetTester tester,
  ) async {
    final _Checker checker = _Checker();
    final _Storage storage = _Storage()
      ..enabled = true
      ..dismissed = '2.0.0';
    final DesktopUpdateController controller = DesktopUpdateController(
      checker: checker,
      storage: storage,
    );
    addTearDown(controller.dispose);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: DesktopUpdateMonitor(controller: controller)),
      ),
    );
    await tester.pumpAndSettle();
    expect(checker.checks, 1);
    expect(find.text('Alfred 2.0.0 is available.'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('the notice shows the release notes before the installer opens', (
    WidgetTester tester,
  ) async {
    final _Checker checker = _Checker();
    final _Storage storage = _Storage()..enabled = true;
    final DesktopUpdateController controller = DesktopUpdateController(
      checker: checker,
      storage: storage,
    );
    addTearDown(controller.dispose);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: DesktopUpdateMonitor(controller: controller)),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Install'), findsNothing);
    await tester.tap(find.text('Release notes'));
    await tester.pumpAndSettle();
    expect(find.text('Release notes'), findsWidgets);
    expect(find.text('Alfred 2.0.0'), findsOneWidget);
    expect(checker.launches, 0);
    await tester.tap(find.text('Download and install'));
    await tester.pumpAndSettle();
    expect(checker.launches, 1);
    expect(find.byType(MaterialBanner), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'a failed check is explained in Settings and Alfred stays usable',
    (WidgetTester tester) async {
      final _Checker checker = _Checker()
        ..failure = const DesktopUpdateException(
          'Alfred could not reach GitHub. Check your connection and try again.',
        );
      await _pump(tester, checker, _Storage());
      await tester.tap(find.text('Check now'));
      await tester.pumpAndSettle();
      expect(
        find.text(
          'Alfred could not reach GitHub. Check your connection and try again.',
        ),
        findsOneWidget,
      );
      expect(find.text('Download and install'), findsNothing);
      expect(
        tester.widget<OutlinedButton>(find.byType(OutlinedButton)).onPressed,
        isNotNull,
      );
    },
  );
}
