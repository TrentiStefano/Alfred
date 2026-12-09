import 'package:alfred_client/alfred_theme.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  testWidgets(
    'alfredTheme applies concentric radii while preserving palette and Inter font',
    (WidgetTester tester) async {
      late ThemeData lightTheme;
      late ThemeData darkTheme;

      await tester.pumpWidget(
        MaterialApp(
          theme: alfredTheme(Brightness.light),
          home: Builder(
            builder: (BuildContext context) {
              lightTheme = Theme.of(context);
              return const SizedBox.shrink();
            },
          ),
        ),
      );
      await tester.pumpWidget(
        MaterialApp(
          key: const ValueKey<String>('dark'),
          theme: alfredTheme(Brightness.light),
          darkTheme: alfredTheme(Brightness.dark),
          themeMode: ThemeMode.dark,
          home: Builder(
            builder: (BuildContext context) {
              darkTheme = Theme.of(context);
              return const SizedBox.shrink();
            },
          ),
        ),
      );

      expect(AlfredRadii.capsule, 999);
      expect(AlfredRadii.sheet, 24);
      expect(AlfredRadii.dialog, 24);
      expect(AlfredRadii.card, 16);
      expect(AlfredRadii.panel, 16);
      expect(AlfredRadii.control, 12);
      expect(AlfredRadii.innerBlock, 10);
      expect(AlfredRadii.navRow, 10);

      // Preserved light & dark palette colors and Inter typography.
      expect(lightTheme.colorScheme.primary, const Color(0xff24638a));
      expect(lightTheme.colorScheme.surface, const Color(0xfff1f3f7));
      expect(
        lightTheme.colorScheme.surfaceContainerLow,
        const Color(0xffe6e9f0),
      );
      expect(lightTheme.colorScheme.surfaceContainerHighest, Colors.white);
      expect(lightTheme.colorScheme.outlineVariant, const Color(0xffd3dae4));
      expect(lightTheme.textTheme.bodyMedium?.fontFamily, 'Inter');

      expect(darkTheme.colorScheme.primary, const Color(0xff5f9fc5));
      expect(darkTheme.colorScheme.surface, const Color(0xff161c27));
      expect(
        darkTheme.colorScheme.surfaceContainerLow,
        const Color(0xff1c2432),
      );
      expect(
        darkTheme.colorScheme.surfaceContainerHighest,
        const Color(0xff242e40),
      );
      expect(darkTheme.colorScheme.outlineVariant, const Color(0xff2e3c53));
      expect(darkTheme.textTheme.bodyMedium?.fontFamily, 'Inter');

      for (final ThemeData theme in <ThemeData>[lightTheme, darkTheme]) {
        expect(
          theme.filledButtonTheme.style?.shape?.resolve(<WidgetState>{}),
          RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        );
        expect(
          theme.outlinedButtonTheme.style?.shape?.resolve(<WidgetState>{}),
          RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        );
        expect(
          theme.textButtonTheme.style?.shape?.resolve(<WidgetState>{}),
          RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        );
        expect(
          theme.iconButtonTheme.style?.shape?.resolve(<WidgetState>{}),
          RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        );
        expect(
          (theme.inputDecorationTheme.border as OutlineInputBorder?)
              ?.borderRadius,
          BorderRadius.circular(12),
        );
        expect(
          theme.cardTheme.shape,
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder s) => s.borderRadius,
            'borderRadius',
            BorderRadius.circular(16),
          ),
        );
        expect(
          theme.dialogTheme.shape,
          RoundedRectangleBorder(borderRadius: BorderRadius.circular(24)),
        );
        expect(
          theme.bottomSheetTheme.shape,
          const RoundedRectangleBorder(
            borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
          ),
        );
        expect(
          theme.chipTheme.shape,
          RoundedRectangleBorder(borderRadius: BorderRadius.circular(999)),
        );
      }
    },
  );
}
