import 'web_install_stub.dart'
    if (dart.library.js_interop) 'web_install_web.dart'
    as platform;

/// How the client is running, which decides whether iOS allows notifications.
enum WebInstallState {
  /// A native desktop build, not a web page.
  notWeb,

  /// A web page in a browser other than iPhone or iPad Safari.
  otherBrowser,

  /// A web page in an iPhone or iPad browser tab, not yet on the Home Screen.
  iosBrowserTab,

  /// A web app opened from the Home Screen (standalone display).
  installed,
}

/// Detects whether this client runs natively, in a browser tab, or installed.
WebInstallState detectWebInstallState() => platform.detectWebInstallState();
