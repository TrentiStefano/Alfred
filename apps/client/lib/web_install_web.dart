import 'dart:js_interop';

import 'web_install.dart';

@JS('window')
external _Window get _window;

extension type _Window(JSObject _) implements JSObject {
  external _MediaQueryList matchMedia(String query);
  external _Navigator get navigator;
}

extension type _MediaQueryList(JSObject _) implements JSObject {
  external bool get matches;
}

extension type _Navigator(JSObject _) implements JSObject {
  external String get userAgent;
  external String get platform;
  external int get maxTouchPoints;

  // Safari's legacy flag for Home Screen web apps; undefined elsewhere.
  external JSBoolean? get standalone;
}

bool _isIosDevice(_Navigator navigator) =>
    RegExp('iPhone|iPad|iPod').hasMatch(navigator.userAgent) ||
    // iPadOS reports itself as a Mac, but Macs have no touch screen.
    (navigator.platform == 'MacIntel' && navigator.maxTouchPoints > 1);

WebInstallState detectWebInstallState() {
  final bool standalone =
      _window.matchMedia('(display-mode: standalone)').matches ||
      _window.matchMedia('(display-mode: fullscreen)').matches ||
      (_window.navigator.standalone?.toDart ?? false);
  if (standalone) return WebInstallState.installed;
  return _isIosDevice(_window.navigator)
      ? WebInstallState.iosBrowserTab
      : WebInstallState.otherBrowser;
}
