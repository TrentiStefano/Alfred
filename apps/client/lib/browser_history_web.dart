import 'dart:ui_web' as ui_web;

void disableBrowserHistory() {
  ui_web.urlStrategy = null;
}
