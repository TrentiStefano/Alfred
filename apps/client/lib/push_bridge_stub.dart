import 'push_bridge.dart';

PushBridge createPushBridge() => const _UnsupportedPushBridge();

final class _UnsupportedPushBridge implements PushBridge {
  const _UnsupportedPushBridge();

  @override
  PushPermission permission() => PushPermission.unsupported;

  @override
  Future<Map<String, Object?>?> current(String publicKey) async => null;

  @override
  Future<Map<String, Object?>> subscribe(String publicKey) =>
      Future<Map<String, Object?>>.error(
        UnsupportedError('This device cannot receive Alfred notifications.'),
      );

  @override
  Future<void> unsubscribe() async {}

  @override
  Future<void> setBadge(int count) async {}
}
