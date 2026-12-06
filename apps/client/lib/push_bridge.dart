import 'push_bridge_stub.dart'
    if (dart.library.js_interop) 'push_bridge_web.dart'
    as platform;

/// What this device allows for notifications.
enum PushPermission { unsupported, notAsked, granted, denied }

/// The browser's push API for the installed app, behind an interface so
/// widget tests can stand in for a device.
abstract interface class PushBridge {
  PushPermission permission();

  /// This device's subscription as JSON for [publicKey], or null. A
  /// subscription made with another key is removed.
  Future<Map<String, Object?>?> current(String publicKey);

  /// Subscribes; call it straight from the tap that asked, so iOS can prompt.
  Future<Map<String, Object?>> subscribe(String publicKey);

  Future<void> unsubscribe();
}

/// The platform's push API; unsupported outside the web app.
PushBridge platformPushBridge() => platform.createPushBridge();
