import 'dart:js_interop';

import 'web_install.dart';

@JS('document')
external _Document get _document;

@JS('window')
external _Window get _window;

extension type _Document(JSObject _) implements JSObject {
  external JSObject? querySelector(String selectors);
}

extension type _Window(JSObject _) implements JSObject {
  external _MediaQueryList matchMedia(String query);
  external _Navigator get navigator;
}

extension type _MediaQueryList(JSObject _) implements JSObject {
  external bool get matches;
}

extension type _Navigator(JSObject _) implements JSObject {
  // Safari's legacy flag for Home Screen web apps; undefined elsewhere.
  external JSBoolean? get standalone;
}

WebInstallState detectWebInstallState() {
  final bool standalone =
      _window.matchMedia('(display-mode: standalone)').matches ||
      _window.matchMedia('(display-mode: fullscreen)').matches ||
      (_window.navigator.standalone?.toDart ?? false);
  return standalone ? WebInstallState.installed : WebInstallState.browserTab;
}

bool pageServedByDaemon() =>
    _document.querySelector('meta[name="alfred-daemon"]') != null;
