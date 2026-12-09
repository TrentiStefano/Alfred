import 'dart:convert';
import 'dart:io';

import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/health_screen.dart';
import 'package:alfred_client/daemon_health.dart';
import 'package:alfred_client/notifications.dart';
import 'package:alfred_client/push_bridge.dart';
import 'package:alfred_client/web_install.dart';
import 'package:flutter_test/flutter_test.dart';

import 'rendered_shape.dart';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';

String _healthJson({bool ok = true, int protocolVersion = 1}) {
  return jsonEncode(<String, Object>{
    'ok': ok,
    'service': 'alfred-daemon',
    'protocolVersion': protocolVersion,
  });
}

Future<void> _pumpWithClient(WidgetTester tester, MockClient client) async {
  await tester.pumpWidget(
    MaterialApp(
      home: HealthCheckScreen(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        httpClient: client,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _pumpInstallState(
  WidgetTester tester,
  WebInstallState installState,
) async {
  await tester.pumpWidget(
    MaterialApp(
      home: HealthCheckScreen(
        daemonBaseUri: Uri.parse('http://127.0.0.1:4040'),
        httpClient: MockClient(
          (http.Request _) async => http.Response(_healthJson(), 200),
        ),
        title: 'Settings',
        installState: installState,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

const String _publicKey =
    'BElzaWduYXR1cmUta2V5LWZvci1hbGZyZWQtdGVzdHMtb25seS0xMjM0NTY3ODkwYWJjZGVmZ2hpamtsbW4';

final class _FakePushBridge implements PushBridge {
  _FakePushBridge(this.permissionState);

  PushPermission permissionState;
  final List<String> subscribedWith = <String>[];
  int unsubscribed = 0;
  Map<String, Object?>? existing;

  static const Map<String, Object?> subscription = <String, Object?>{
    'endpoint': 'https://web.push.apple.com/fake-device',
    'expirationTime': null,
    'keys': <String, Object?>{'p256dh': 'device-key', 'auth': 'device-auth'},
  };

  @override
  PushPermission permission() => permissionState;

  @override
  Future<Map<String, Object?>?> current(String publicKey) async => existing;

  @override
  Future<Map<String, Object?>> subscribe(String publicKey) async {
    subscribedWith.add(publicKey);
    permissionState = PushPermission.granted;
    return subscription;
  }

  @override
  Future<void> unsubscribe() async => unsubscribed += 1;

  @override
  Future<void> setBadge(int count) async {}
}

/// A daemon that answers /health and /auth/push, recording push requests.
MockClient _pushDaemon(List<http.Request> requests, {bool enabled = false}) {
  bool on = enabled;
  return MockClient((http.Request request) async {
    if (request.url.path == '/health') {
      return http.Response(_healthJson(), 200);
    }
    requests.add(request);
    if (request.url.path == '/auth/push/enable') on = true;
    if (request.url.path == '/auth/push/disable') on = false;
    return http.Response(
      jsonEncode(<String, Object>{'publicKey': _publicKey, 'enabled': on}),
      200,
    );
  });
}

Future<NotificationsController> _pumpNotifications(
  WidgetTester tester,
  _FakePushBridge bridge,
  MockClient daemon, {
  WebInstallState installState = WebInstallState.installed,
}) async {
  final NotificationsController controller = NotificationsController(
    bridge: bridge,
    daemonBaseUri: Uri.parse('https://alfred-dev.example.ts.net'),
    token: 'session-token',
    appOrigin: 'https://alfred-dev.example.ts.net',
    httpClient: daemon,
  );
  await tester.pumpWidget(
    MaterialApp(
      home: HealthCheckScreen(
        key: UniqueKey(),
        daemonBaseUri: Uri.parse('https://alfred-dev.example.ts.net'),
        httpClient: daemon,
        title: 'Settings',
        installState: installState,
        notifications: controller,
      ),
    ),
  );
  await tester.pumpAndSettle();
  return controller;
}

void main() {
  testWidgets(
    'the installed app turns notifications on and off for this device',
    (WidgetTester tester) async {
      final List<http.Request> requests = <http.Request>[];
      final _FakePushBridge bridge = _FakePushBridge(PushPermission.notAsked);
      await _pumpNotifications(tester, bridge, _pushDaemon(requests));

      await tester.tap(
        find.widgetWithText(FilledButton, 'Enable notifications'),
      );
      await tester.pumpAndSettle();

      expect(bridge.subscribedWith, <String>[_publicKey]);
      final http.Request enable = requests.firstWhere(
        (http.Request r) => r.url.path == '/auth/push/enable',
      );
      expect(enable.headers['authorization'], 'Bearer session-token');
      expect(jsonDecode(enable.body), <String, Object?>{
        'endpoint': 'https://web.push.apple.com/fake-device',
        'keys': <String, Object?>{
          'p256dh': 'device-key',
          'auth': 'device-auth',
        },
        'appOrigin': 'https://alfred-dev.example.ts.net',
      });
      expect(
        find.text('Notifications are on for this device.'),
        findsOneWidget,
      );

      await tester.tap(find.widgetWithText(TextButton, 'Turn off'));
      await tester.pumpAndSettle();
      expect(
        requests.map((http.Request r) => r.url.path),
        contains('/auth/push/disable'),
      );
      expect(bridge.unsubscribed, 1);
      expect(
        find.widgetWithText(FilledButton, 'Enable notifications'),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'Settings explains blocked, unsupported, and browser-tab devices',
    (WidgetTester tester) async {
      final List<http.Request> requests = <http.Request>[];
      await _pumpNotifications(
        tester,
        _FakePushBridge(PushPermission.denied),
        _pushDaemon(requests),
      );
      expect(find.textContaining('blocked for Alfred'), findsOneWidget);
      expect(find.text('Enable notifications'), findsNothing);

      await _pumpNotifications(
        tester,
        _FakePushBridge(PushPermission.unsupported),
        _pushDaemon(requests),
      );
      expect(find.textContaining('iOS 18.4 or later'), findsOneWidget);
      expect(find.text('Enable notifications'), findsNothing);

      await _pumpNotifications(
        tester,
        _FakePushBridge(PushPermission.notAsked),
        _pushDaemon(requests),
        installState: WebInstallState.iosBrowserTab,
      );
      expect(find.text('Add Alfred to your Home Screen'), findsOneWidget);
      expect(find.text('Enable notifications'), findsNothing);
    },
  );

  test('launch refreshes only a subscription this session enabled', () async {
    final List<http.Request> requests = <http.Request>[];
    final _FakePushBridge bridge = _FakePushBridge(PushPermission.granted)
      ..existing = _FakePushBridge.subscription;
    NotificationsController controller({required bool enabled}) =>
        NotificationsController(
          bridge: bridge,
          daemonBaseUri: Uri.parse('https://alfred-dev.example.ts.net'),
          token: 'session-token',
          appOrigin: 'https://alfred-dev.example.ts.net',
          httpClient: _pushDaemon(requests, enabled: enabled),
        );

    await controller(enabled: true).syncOnLaunch();
    expect(requests.map((http.Request r) => r.url.path), <String>[
      '/auth/push',
      '/auth/push/refresh',
    ]);

    requests.clear();
    final NotificationsController fresh = controller(enabled: false);
    await fresh.syncOnLaunch();
    expect(requests.map((http.Request r) => r.url.path), <String>[
      '/auth/push',
    ]);
    expect(fresh.state, NotificationsState.off);

    // iOS dropped this device's subscription: turn it off, don't claim "on".
    requests.clear();
    bridge.existing = null;
    final NotificationsController dropped = controller(enabled: true);
    await dropped.syncOnLaunch();
    expect(requests.map((http.Request r) => r.url.path), <String>[
      '/auth/push',
      '/auth/push/disable',
    ]);
    expect(dropped.state, NotificationsState.off);
  });

  testWidgets(
    'Settings in an iPhone browser tab explains adding Alfred to the Home Screen',
    (WidgetTester tester) async {
      await _pumpInstallState(tester, WebInstallState.iosBrowserTab);

      expect(find.text('Add Alfred to your Home Screen'), findsOneWidget);
      expect(find.textContaining('Share'), findsOneWidget);
      expect(find.textContaining('Add to Home Screen'), findsWidgets);
      expect(find.text('Daemon connected'), findsOneWidget);
    },
  );

  testWidgets(
    'Settings shows no install steps when installed, on desktop, or in other browsers',
    (WidgetTester tester) async {
      for (final WebInstallState state in <WebInstallState>[
        WebInstallState.installed,
        WebInstallState.notWeb,
        WebInstallState.otherBrowser,
      ]) {
        await _pumpInstallState(tester, state);

        expect(find.text('Add Alfred to your Home Screen'), findsNothing);
        expect(find.text('Daemon connected'), findsOneWidget);
      }
    },
  );

  test('parses shared protocol golden health fixture', () {
    final File fixtureFile = File(
      '../../packages/protocol/health.fixture.json',
    );
    final Object? decoded = jsonDecode(fixtureFile.readAsStringSync());
    final DaemonHealth health = DaemonHealth.fromJsonObject(decoded);

    expect(health.ok, isTrue);
    expect(health.service, 'alfred-daemon');
    expect(health.isProtocolCompatible(), isTrue);
  });

  testWidgets('shows connected status when daemon protocol matches', (
    WidgetTester tester,
  ) async {
    final MockClient client = MockClient((http.Request request) async {
      expect(request.url.path, '/health');
      return http.Response(_healthJson(), 200);
    });

    await _pumpWithClient(tester, client);

    expect(find.text('Daemon connected'), findsOneWidget);
    expect(find.textContaining('alfred-daemon'), findsOneWidget);
    expect(find.textContaining('Protocol v1 (compatible)'), findsOneWidget);
  });

  testWidgets(
    'shows unhealthy status when ok is false even if protocol matches',
    (WidgetTester tester) async {
      final MockClient client = MockClient(
        (http.Request _) async => http.Response(_healthJson(ok: false), 200),
      );

      await _pumpWithClient(tester, client);

      expect(find.text('Daemon unhealthy'), findsOneWidget);
      expect(find.textContaining('Protocol v1 (compatible)'), findsOneWidget);
    },
  );

  testWidgets('shows incompatible status when daemon protocol differs', (
    WidgetTester tester,
  ) async {
    final MockClient client = MockClient(
      (http.Request _) async =>
          http.Response(_healthJson(protocolVersion: 99), 200),
    );

    await _pumpWithClient(tester, client);

    expect(find.text('Incompatible protocol'), findsOneWidget);
    expect(find.textContaining('v99'), findsOneWidget);
    expect(find.textContaining('expected v1'), findsOneWidget);
  });

  testWidgets('shows unreachable state and retries when tapped', (
    WidgetTester tester,
  ) async {
    int attempts = 0;
    final MockClient client = MockClient((http.Request _) async {
      attempts += 1;
      if (attempts == 1) {
        throw Exception('connection refused');
      }
      return http.Response(_healthJson(), 200);
    });

    await _pumpWithClient(tester, client);
    expect(find.text('Daemon unreachable'), findsOneWidget);

    await tester.tap(find.widgetWithText(FilledButton, 'Retry'));
    await tester.pumpAndSettle();

    expect(find.text('Daemon connected'), findsOneWidget);
  });

  for (final Size viewport in const <Size>[Size(1280, 800), Size(390, 844)]) {
    testWidgets(
      'HealthCheckScreen uses centered 720px layout, 16px cards, and 10px inner blocks at ${viewport.width.toInt()}x${viewport.height.toInt()}',
      (WidgetTester tester) async {
        tester.view.physicalSize = viewport;
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);

        final MockClient daemon = _pushDaemon(<http.Request>[]);
        final NotificationsController notifications = NotificationsController(
          bridge: _FakePushBridge(PushPermission.notAsked),
          daemonBaseUri: Uri.parse('https://alfred-dev.example.ts.net'),
          token: 'session-token',
          appOrigin: 'https://alfred-dev.example.ts.net',
          httpClient: daemon,
        );

        await tester.pumpWidget(
          MaterialApp(
            theme: alfredTheme(Brightness.light),
            home: HealthCheckScreen(
              daemonBaseUri: Uri.parse('https://alfred-dev.example.ts.net'),
              httpClient: daemon,
              title: 'Settings',
              installState: WebInstallState.installed,
              notifications: notifications,
              onPermissions: () {},
            ),
          ),
        );
        await tester.pumpAndSettle();

        final Finder statusCard = find.ancestor(
          of: find.text('Daemon connected'),
          matching: find.byType(Card),
        );
        expect(statusCard, findsOneWidget);
        expect(
          renderedShape(tester, statusCard),
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder s) => s.borderRadius,
            'borderRadius',
            BorderRadius.circular(AlfredRadii.card),
          ),
        );

        final Rect statusRect = tester.getRect(statusCard);
        expect(statusRect.width, lessThanOrEqualTo(720));
        if (viewport.width >= 720) {
          expect(statusRect.width, greaterThan(420));
          expect(statusRect.center.dx, closeTo(viewport.width / 2, 1.0));
        }

        final Finder notificationsCard = find.ancestor(
          of: find.text('Notifications'),
          matching: find.byType(Card),
        );
        expect(notificationsCard, findsOneWidget);
        expect(
          find.descendant(
            of: notificationsCard,
            matching: find.byWidgetPredicate(
              (Widget w) =>
                  w is Container &&
                  w.decoration is BoxDecoration &&
                  (w.decoration! as BoxDecoration).borderRadius ==
                      BorderRadius.circular(AlfredRadii.innerBlock),
            ),
          ),
          findsOneWidget,
        );
        expect(tester.takeException(), isNull);
      },
    );
  }
}
