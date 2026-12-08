import 'dart:convert';
import 'dart:js_interop';

import 'push_bridge.dart';

@JS('alfredPush')
external _AlfredPush? get _alfredPush;

/// `window.alfredPush` from web/alfred_push.js.
extension type _AlfredPush(JSObject _) implements JSObject {
  external String state();
  external JSPromise<JSString?> current(String publicKey);
  external JSPromise<JSString> subscribe(String publicKey);
  external JSPromise<JSAny?> unsubscribe();
  external JSPromise<JSAny?> setBadge(int count);
}

PushBridge createPushBridge() => const _WebPushBridge();

Map<String, Object?> _decode(String json) =>
    (jsonDecode(json) as Map<Object?, Object?>).cast<String, Object?>();

final class _WebPushBridge implements PushBridge {
  const _WebPushBridge();

  @override
  PushPermission permission() => switch (_alfredPush?.state()) {
    'granted' => PushPermission.granted,
    'denied' => PushPermission.denied,
    'default' => PushPermission.notAsked,
    _ => PushPermission.unsupported,
  };

  @override
  Future<Map<String, Object?>?> current(String publicKey) async {
    final _AlfredPush? push = _alfredPush;
    if (push == null) return null;
    final JSString? json = await push.current(publicKey).toDart;
    return json == null ? null : _decode(json.toDart);
  }

  @override
  Future<Map<String, Object?>> subscribe(String publicKey) async {
    final _AlfredPush? push = _alfredPush;
    if (push == null) {
      throw UnsupportedError(
        'This device cannot receive Alfred notifications.',
      );
    }
    return _decode((await push.subscribe(publicKey).toDart).toDart);
  }

  @override
  Future<void> unsubscribe() async {
    await _alfredPush?.unsubscribe().toDart;
  }

  @override
  Future<void> setBadge(int count) async {
    await _alfredPush?.setBadge(count).toDart;
  }
}
