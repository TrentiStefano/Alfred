import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/desktop_title_bar.dart';
import 'package:alfred_client/floating_surface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  Widget harness({required bool highContrast, required Widget child}) {
    return MediaQuery(
      data: MediaQueryData(
        size: const Size(1280, 800),
        highContrast: highContrast,
      ),
      child: MaterialApp(
        theme: alfredTheme(Brightness.light),
        home: Scaffold(body: child),
      ),
    );
  }

  testWidgets('FloatingSurface uses BackdropFilter blur on native desktop', (
    WidgetTester tester,
  ) async {
    await tester.pumpWidget(
      harness(
        highContrast: false,
        child: FloatingSurface(
          isWeb: false,
          borderRadius: BorderRadius.circular(AlfredRadii.card),
          child: const SizedBox(width: 200, height: 48, child: Text('Bar')),
        ),
      ),
    );

    expect(
      find.descendant(
        of: find.byType(FloatingSurface),
        matching: find.byType(BackdropFilter),
      ),
      findsOneWidget,
    );
    final DecoratedBox box = tester.widget<DecoratedBox>(
      find.descendant(
        of: find.byType(FloatingSurface),
        matching: find.byType(DecoratedBox),
      ),
    );
    final BoxDecoration decoration = box.decoration as BoxDecoration;
    expect(decoration.color!.a, lessThan(1.0));
    expect(decoration.border, isNotNull);
  });

  testWidgets(
    'FloatingSurface uses semi-opaque tinted surface without blur on Web',
    (WidgetTester tester) async {
      await tester.pumpWidget(
        harness(
          highContrast: false,
          child: FloatingSurface(
            isWeb: true,
            borderRadius: BorderRadius.circular(AlfredRadii.card),
            child: const SizedBox(width: 200, height: 48, child: Text('Web')),
          ),
        ),
      );

      expect(
        find.descendant(
          of: find.byType(FloatingSurface),
          matching: find.byType(BackdropFilter),
        ),
        findsNothing,
      );
      final DecoratedBox box = tester.widget<DecoratedBox>(
        find.descendant(
          of: find.byType(FloatingSurface),
          matching: find.byType(DecoratedBox),
        ),
      );
      final BoxDecoration decoration = box.decoration as BoxDecoration;
      expect(decoration.color!.a, closeTo(0.92, 0.01));
      expect(
        decoration.color!.toARGB32() & 0x00FFFFFF,
        const Color(0xffe6e9f0).toARGB32() & 0x00FFFFFF,
      );
      expect(decoration.border, Border.all(color: const Color(0xffd3dae4)));
    },
  );

  testWidgets(
    'FloatingSurface degrades to solid 100% opaque surface under high contrast',
    (WidgetTester tester) async {
      for (final bool isWeb in <bool>[false, true]) {
        await tester.pumpWidget(
          harness(
            highContrast: true,
            child: FloatingSurface(
              key: ValueKey<bool>(isWeb),
              isWeb: isWeb,
              borderRadius: BorderRadius.circular(AlfredRadii.card),
              child: const SizedBox(width: 200, height: 48, child: Text('HC')),
            ),
          ),
        );

        expect(
          find.descendant(
            of: find.byType(FloatingSurface),
            matching: find.byType(BackdropFilter),
          ),
          findsNothing,
        );
        final DecoratedBox box = tester.widget<DecoratedBox>(
          find.descendant(
            of: find.byType(FloatingSurface),
            matching: find.byType(DecoratedBox),
          ),
        );
        final BoxDecoration decoration = box.decoration as BoxDecoration;
        expect(decoration.color, const Color(0xffe6e9f0));
        expect(decoration.color!.a, 1.0);
      }
    },
  );

  testWidgets(
    'DesktopTitleBar applies FloatingSurface with high-contrast fallback',
    (WidgetTester tester) async {
      await tester.pumpWidget(
        harness(
          highContrast: false,
          child: const DesktopTitleBar(
            navigationCollapsed: false,
            toggleNavigation: null,
          ),
        ),
      );
      expect(
        find.descendant(
          of: find.byType(DesktopTitleBar),
          matching: find.byType(FloatingSurface),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byType(DesktopTitleBar),
          matching: find.byType(BackdropFilter),
        ),
        findsOneWidget,
      );

      await tester.pumpWidget(
        harness(
          highContrast: true,
          child: const DesktopTitleBar(
            navigationCollapsed: false,
            toggleNavigation: null,
          ),
        ),
      );
      expect(
        find.descendant(
          of: find.byType(DesktopTitleBar),
          matching: find.byType(BackdropFilter),
        ),
        findsNothing,
      );
    },
  );
}
