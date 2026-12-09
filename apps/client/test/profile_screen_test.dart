import 'dart:convert';

import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/profile_client.dart';
import 'package:alfred_client/profile_screen.dart';
import 'package:flutter_test/flutter_test.dart';

import 'rendered_shape.dart';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';

void _setViewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

final class _MemoryStorage implements ProfileSessionStorage {
  _MemoryStorage([this.token]);

  String? token;

  @override
  Future<String?> read(String key) async => token;

  @override
  Future<void> write(String key, String? value) async {
    token = value;
  }
}

void main() {
  for (final Size viewport in const <Size>[Size(1280, 800), Size(390, 844)]) {
    testWidgets(
      'ProfileScreen sign-in card uses 24px corners and maxWidth 440 at ${viewport.width.toInt()}x${viewport.height.toInt()}',
      (WidgetTester tester) async {
        _setViewport(tester, viewport);
        await tester.pumpWidget(
          MaterialApp(
            theme: alfredTheme(Brightness.light),
            home: ProfileScreen(
              daemonBaseUri: Uri.parse('https://alfred.example'),
              storage: _MemoryStorage(),
              httpClient: MockClient(
                (http.Request _) async => http.Response('{}', 200),
              ),
              threadBuilder: (_, _, _, _) => const SizedBox.shrink(),
            ),
          ),
        );
        await tester.pumpAndSettle();

        final Finder title = find.text('Sign in to Alfred');
        expect(title, findsOneWidget);

        final Finder cardFinder = find.ancestor(
          of: title,
          matching: find.byType(Card),
        );
        expect(cardFinder, findsOneWidget);
        expect(
          renderedShape(tester, cardFinder),
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder s) => s.borderRadius,
            'borderRadius',
            BorderRadius.circular(AlfredRadii.dialog),
          ),
        );

        final Rect cardRect = tester.getRect(cardFinder);
        expect(cardRect.width, lessThanOrEqualTo(440));
        if (viewport.width >= 440) {
          expect(cardRect.center.dx, closeTo(viewport.width / 2, 1.0));
        }
        expect(tester.takeException(), isNull);
      },
    );

    testWidgets(
      'ProfileScreen signed-in panel uses centered 720px layout, 16px cards, and 10px inner rows at ${viewport.width.toInt()}x${viewport.height.toInt()}',
      (WidgetTester tester) async {
        _setViewport(tester, viewport);
        await tester.pumpWidget(
          MaterialApp(
            theme: alfredTheme(Brightness.light),
            home: ProfileScreen(
              daemonBaseUri: Uri.parse('https://alfred.example'),
              storage: _MemoryStorage('owner-token'),
              httpClient: MockClient((http.Request request) async {
                switch (request.url.path) {
                  case '/auth/session':
                    return http.Response(
                      jsonEncode(<String, Object?>{
                        'username': 'owner-user',
                        'owner': true,
                        'passwordChangeRequired': false,
                      }),
                      200,
                    );
                  case '/auth/profiles':
                    return http.Response(
                      jsonEncode(<Object?>[
                        <String, Object?>{
                          'username': 'owner-user',
                          'owner': true,
                          'passwordChangeRequired': false,
                        },
                        <String, Object?>{
                          'username': 'member-user',
                          'owner': false,
                          'passwordChangeRequired': false,
                        },
                      ]),
                      200,
                    );
                  case '/auth/shopping-list/settings':
                    return http.Response(
                      jsonEncode(<String, Object?>{
                        'enabled': true,
                        'profiles': <Object?>[
                          <String, Object?>{
                            'username': 'member-user',
                            'access': 'edit',
                          },
                        ],
                      }),
                      200,
                    );
                  default:
                    return http.Response('{}', 200);
                }
              }),
              threadBuilder:
                  (
                    ProfileSession session,
                    VoidCallback openProfile,
                    VoidCallback signOutExpired,
                    Listenable permissionsRequests,
                  ) => Scaffold(
                    body: Center(
                      child: FilledButton(
                        onPressed: openProfile,
                        child: const Text('Open Profile'),
                      ),
                    ),
                  ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(find.text('Open Profile'));
        await tester.pumpAndSettle();

        expect(find.text('owner-user'), findsOneWidget);
        expect(find.text('Enable Shopping List Module'), findsOneWidget);
        expect(find.text('member-user'), findsOneWidget);

        final Finder accountCard = find.ancestor(
          of: find.text('owner-user'),
          matching: find.byType(Card),
        );
        expect(accountCard, findsOneWidget);
        expect(
          renderedShape(tester, accountCard),
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder s) => s.borderRadius,
            'borderRadius',
            BorderRadius.circular(AlfredRadii.card),
          ),
        );

        final Rect cardRect = tester.getRect(accountCard);
        expect(cardRect.width, lessThanOrEqualTo(720));
        if (viewport.width >= 720) {
          expect(cardRect.width, greaterThan(440));
          expect(cardRect.center.dx, closeTo(viewport.width / 2, 1.0));
        }

        final Finder innerBlocks = find.byWidgetPredicate(
          (Widget w) =>
              w is Container &&
              w.decoration is BoxDecoration &&
              (w.decoration! as BoxDecoration).borderRadius ==
                  BorderRadius.circular(AlfredRadii.innerBlock),
        );
        expect(innerBlocks, findsAtLeastNWidgets(2));

        expect(find.byTooltip('Back to Alfred'), findsNothing);
        final Finder backButton = find.text('Back to Alfred');
        await tester.scrollUntilVisible(backButton, 200);
        await tester.pumpAndSettle();
        await tester.tap(backButton);
        await tester.pumpAndSettle();
        expect(find.text('Open Profile'), findsOneWidget);
        expect(tester.takeException(), isNull);
      },
    );
  }
}
