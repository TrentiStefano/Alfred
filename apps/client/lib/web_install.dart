import 'web_install_stub.dart'
    if (dart.library.js_interop) 'web_install_web.dart'
    as platform;

/// How the client is running, which decides whether iOS allows notifications.
enum WebInstallState {
  /// A native desktop build, not a web page.
  notWeb,

  /// A web page in an ordinary browser tab.
  browserTab,

  /// A web app opened from the Home Screen (standalone display).
  installed,
}

/// Detects whether this client runs natively, in a browser tab, or installed.
WebInstallState detectWebInstallState() => platform.detectWebInstallState();

/// Whether the daemon served this page, so the page's own origin is the API.
bool pageServedByDaemon() => platform.pageServedByDaemon();
