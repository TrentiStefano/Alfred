import 'browser_history_stub.dart'
    if (dart.library.js_interop) 'browser_history_web.dart'
    as impl;

/// Disables Flutter Web's browser history integration so in-app navigation
/// never pushes entries into `window.history` (which on iPhone Home Screen
/// apps enables WebKit's edge-swipe back/forward navigation).
void disableBrowserHistory() => impl.disableBrowserHistory();
