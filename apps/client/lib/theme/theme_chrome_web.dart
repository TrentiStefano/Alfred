import 'dart:js_interop';

import 'package:flutter/services.dart';

@JS('alfredSetThemeColor')
external void _alfredSetThemeColor(String hex, bool isDark);

void updateSystemThemeChrome(Color background, Brightness brightness) {
  final isDark = brightness == Brightness.dark;
  final hex =
      '#${background.toARGB32().toRadixString(16).padLeft(8, '0').substring(2)}';
  try {
    _alfredSetThemeColor(hex, isDark);
  } catch (_) {
    // Ignore in non-browser web test environments where index.html JS is absent.
  }
  SystemChrome.setSystemUIOverlayStyle(
    SystemUiOverlayStyle(
      statusBarColor: background,
      statusBarBrightness: brightness,
      statusBarIconBrightness: isDark ? Brightness.light : Brightness.dark,
    ),
  );
}
