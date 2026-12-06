import 'dart:js_interop';

import 'daemon_config.dart';

@JS('document')
external _Document get _document;

extension type _Document(JSObject _) implements JSObject {
  external JSObject? querySelector(String selectors);
}

/// The daemon marks the app shell it serves with this tag (see the daemon's
/// web app handler), so the page's own origin is the daemon.
bool _pageServedByDaemon() =>
    _document.querySelector('meta[name="alfred-daemon"]') != null;

Uri resolvePlatformDaemonBaseUri({
  required String fallbackUrl,
  Uri? webPageUri,
  String? envDaemonUrl,
}) {
  return resolveWebDaemonBaseUri(
    pageUri: webPageUri ?? Uri.base,
    fallbackUrl: fallbackUrl,
    servedByDaemon: _pageServedByDaemon(),
  );
}
