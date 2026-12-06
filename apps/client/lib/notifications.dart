import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'push_bridge.dart';

/// Where this device stands with Alfred notifications.
enum NotificationsState {
  loading,

  /// The browser has no push API (not iOS 18.4+ from the Home Screen).
  unsupported,

  /// The person blocked notifications for Alfred in the system settings.
  blocked,
  off,
  on,
}

/// Turns notifications on and off for this device's sign-in session, and
/// keeps its subscription current each time the app opens.
class NotificationsController extends ChangeNotifier {
  NotificationsController({
    required this.bridge,
    required this.daemonBaseUri,
    required this.token,
    required this.appOrigin,
    required http.Client httpClient,
  }) : _http = httpClient;

  final PushBridge bridge;
  final Uri daemonBaseUri;
  final String token;

  /// The origin the app runs on; a notification opens the Approval there.
  final String appOrigin;
  final http.Client _http;

  NotificationsState _state = NotificationsState.loading;
  String? _publicKey;
  String? _error;

  NotificationsState get state => _state;
  String? get error => _error;

  Map<String, String> get _headers => <String, String>{
    'authorization': 'Bearer $token',
    'content-type': 'application/json',
  };

  Future<({String publicKey, bool enabled})> _status() async {
    final http.Response response = await _http.get(
      daemonBaseUri.replace(path: '/auth/push'),
      headers: _headers,
    );
    if (response.statusCode != 200) {
      throw http.ClientException('Notification status ${response.statusCode}');
    }
    final Map<String, Object?> body =
        jsonDecode(response.body) as Map<String, Object?>;
    return (
      publicKey: body['publicKey']! as String,
      enabled: body['enabled']! as bool,
    );
  }

  Future<bool> _post(String path, [Map<String, Object?>? subscription]) async {
    final http.Response response = await _http.post(
      daemonBaseUri.replace(path: path),
      headers: _headers,
      body: jsonEncode(
        subscription == null
            ? <String, Object?>{}
            : <String, Object?>{
                'endpoint': subscription['endpoint'],
                'keys': subscription['keys'],
                'appOrigin': appOrigin,
              },
      ),
    );
    if (response.statusCode != 200) {
      throw http.ClientException('Notification change ${response.statusCode}');
    }
    return (jsonDecode(response.body) as Map<String, Object?>)['enabled'] ==
        true;
  }

  void _set(NotificationsState state, {String? error}) {
    _state = state;
    _error = error;
    notifyListeners();
  }

  NotificationsState _resting(bool enabled) => switch (bridge.permission()) {
    PushPermission.unsupported => NotificationsState.unsupported,
    PushPermission.denied => NotificationsState.blocked,
    _ => enabled ? NotificationsState.on : NotificationsState.off,
  };

  /// Reads the daemon's key and this session's status. Settings loads it
  /// before the button is tapped, so the tap can subscribe straight away.
  Future<void> load() async {
    try {
      final ({String publicKey, bool enabled}) status = await _status();
      _publicKey = status.publicKey;
      _set(_resting(status.enabled));
    } catch (_) {
      _set(
        NotificationsState.off,
        error: 'Could not reach Alfred to check notifications.',
      );
    }
  }

  /// Keeps this session's subscription current on launch: iOS can replace it
  /// without telling the page. A session that never enabled notifications is
  /// left alone.
  Future<void> syncOnLaunch() async {
    try {
      final ({String publicKey, bool enabled}) status = await _status();
      _publicKey = status.publicKey;
      if (bridge.permission() != PushPermission.granted) {
        _set(_resting(status.enabled));
        return;
      }
      final Map<String, Object?>? subscription = await bridge.current(
        status.publicKey,
      );
      if (!status.enabled) {
        _set(_resting(false));
        return;
      }
      // iOS dropped the subscription, or the daemon's keys changed: there is
      // nothing to deliver to, so say so rather than claim notifications work.
      final bool enabled = subscription == null
          ? await _post('/auth/push/disable')
          : await _post('/auth/push/refresh', subscription);
      _set(_resting(enabled));
    } catch (_) {
      // Off the tailnet the daemon is unreachable; the next launch retries.
    }
  }

  /// Call straight from the tap: iOS asks for permission inside subscribe().
  Future<void> enable() async {
    final String? key = _publicKey;
    if (key == null) {
      _set(_state, error: 'Alfred is still checking notifications. Try again.');
      unawaited(load());
      return;
    }
    try {
      final Map<String, Object?> subscription = await bridge.subscribe(key);
      _set(_resting(await _post('/auth/push/enable', subscription)));
    } catch (_) {
      _set(
        _resting(false),
        error: bridge.permission() == PushPermission.denied
            ? null
            : 'Notifications could not be turned on. Try again.',
      );
    }
  }

  Future<void> disable() async {
    try {
      await _post('/auth/push/disable');
      await bridge.unsubscribe();
      _set(_resting(false));
    } catch (_) {
      _set(_state, error: 'Notifications could not be turned off. Try again.');
    }
  }
}
