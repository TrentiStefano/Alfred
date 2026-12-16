import 'package:material_ui/material_ui.dart';

import 'theme_chrome_io.dart'
    if (dart.library.js_interop) 'theme_chrome_web.dart'
    as impl;

/// Syncs the platform/browser status bar and background chrome to the active theme.
void updateSystemThemeChrome(Color background, Brightness brightness) {
  impl.updateSystemThemeChrome(background, brightness);
}
