import 'package:material_ui/material_ui.dart';

const String _fontFamily = 'Inter';

/// Concentric corner-radius scale shared across Alfred's client surfaces.
abstract final class AlfredRadii {
  static const double capsule = 999;
  static const double sheet = 24;
  static const double dialog = 24;
  static const double bubble = 18;
  static const double card = 16;
  static const double panel = 16;
  static const double control = 12;
  static const double innerBlock = 10;
  static const double navRow = 10;
}

/// Shared decorations built on [AlfredRadii].
abstract final class AlfredDecorations {
  /// A 10px block nested inside a 16px card, such as arguments, release
  /// notes or a rule history entry.
  static BoxDecoration innerBlock(ColorScheme colors) => BoxDecoration(
    color: colors.surfaceContainerLow,
    borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
    border: Border.all(color: colors.outlineVariant),
  );
}

/// Alfred's client palette and concentric controls.
ThemeData alfredTheme(Brightness brightness) {
  final bool dark = brightness == Brightness.dark;
  final Color accent = dark ? const Color(0xff5f9fc5) : const Color(0xff24638a);
  final Color foreground = dark
      ? const Color(0xfff1f5f9)
      : const Color(0xff0f172a);
  final Color canvas = dark ? const Color(0xff161c27) : const Color(0xfff1f3f7);
  final Color panel = dark ? const Color(0xff1c2432) : const Color(0xffe6e9f0);
  final Color raised = dark ? const Color(0xff242e40) : Colors.white;
  final Color border = dark ? const Color(0xff2e3c53) : const Color(0xffd3dae4);
  final ColorScheme colors =
      ColorScheme.fromSeed(seedColor: accent, brightness: brightness).copyWith(
        primary: accent,
        onPrimary: dark ? const Color(0xff0b1118) : Colors.white,
        primaryContainer: dark
            ? const Color(0xff263c50)
            : const Color(0xffdce9f4),
        onPrimaryContainer: foreground,
        secondaryContainer: dark
            ? const Color(0xff283a4f)
            : const Color(0xffd6e1ef),
        onSecondaryContainer: foreground,
        surface: canvas,
        surfaceContainerLow: panel,
        surfaceContainerHighest: raised,
        onSurface: foreground,
        onSurfaceVariant: dark
            ? const Color(0xffa3b2c5)
            : const Color(0xff3d4a5c),
        outline: dark ? const Color(0xff627699) : const Color(0xff7d8aa0),
        outlineVariant: border,
      );
  final RoundedRectangleBorder buttonShape = RoundedRectangleBorder(
    borderRadius: BorderRadius.circular(AlfredRadii.control),
  );
  final OutlineInputBorder inputBorder = OutlineInputBorder(
    borderRadius: BorderRadius.circular(AlfredRadii.control),
    borderSide: BorderSide(color: colors.outline),
  );

  return ThemeData(
    colorScheme: colors,
    fontFamily: _fontFamily,
    scaffoldBackgroundColor: canvas,
    appBarTheme: AppBarThemeData(
      backgroundColor: panel,
      foregroundColor: foreground,
      centerTitle: false,
      toolbarHeight: 49,
      scrolledUnderElevation: 0,
      shape: Border(bottom: BorderSide(color: border)),
      titleTextStyle: TextStyle(
        color: foreground,
        fontFamily: _fontFamily,
        fontSize: 15,
        fontWeight: FontWeight.w600,
      ),
    ),
    cardTheme: CardThemeData(
      color: raised,
      margin: EdgeInsets.zero,
      elevation: 0,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AlfredRadii.card),
        side: BorderSide(color: border),
      ),
    ),
    dialogTheme: DialogThemeData(
      backgroundColor: raised,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AlfredRadii.dialog),
      ),
    ),
    bottomSheetTheme: BottomSheetThemeData(
      backgroundColor: raised,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(
          top: Radius.circular(AlfredRadii.sheet),
        ),
      ),
    ),
    popupMenuTheme: PopupMenuThemeData(
      color: raised,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AlfredRadii.card),
        side: BorderSide(color: border),
      ),
    ),
    chipTheme: ChipThemeData(
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AlfredRadii.capsule),
      ),
    ),
    dividerTheme: DividerThemeData(color: border, thickness: 1),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(shape: buttonShape),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(shape: buttonShape),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(shape: buttonShape),
    ),
    iconButtonTheme: IconButtonThemeData(
      style: IconButton.styleFrom(shape: buttonShape),
    ),
    inputDecorationTheme: InputDecorationThemeData(
      filled: true,
      fillColor: raised,
      border: inputBorder,
      enabledBorder: inputBorder,
      focusedBorder: inputBorder.copyWith(
        borderSide: BorderSide(color: accent, width: 2),
      ),
      contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
    ),
  );
}
