import 'package:material_ui/material_ui.dart';

import 'theme/theme_spec.dart';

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

/// Alfred's default client palette and concentric controls.
ThemeData alfredTheme(Brightness brightness) {
  final bool dark = brightness == Brightness.dark;
  return ThemeSpec(
    id: dark ? 'alfred-dark' : 'alfred-light',
    name: dark ? 'Alfred Dark' : 'Alfred Light',
    variant: dark ? 'dark' : 'light',
  ).toThemeData();
}
