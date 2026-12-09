import 'dart:convert';

import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/shopping_list_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';

void _setViewport(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

void main() {
  testWidgets('edit grant adds, checks, removes, and pins through the daemon', (
    WidgetTester tester,
  ) async {
    final List<Map<String, Object?>> items = <Map<String, Object?>>[];
    bool pinned = false;
    await tester.pumpWidget(
      MaterialApp(
        localizationsDelegates: GlobalMaterialLocalizations.delegates,
        supportedLocales: const <Locale>[Locale('en', 'US')],
        home: ShoppingListScreen(
          baseUri: Uri.parse('https://alfred.example'),
          token: 'test-token',
          onBack: () {},
          httpClient: MockClient((http.Request request) async {
            if (request.method == 'GET') {
              return http.Response(
                jsonEncode(<String, Object?>{
                  'enabled': true,
                  'access': 'edit',
                  'pinned': pinned,
                  'items': items,
                }),
                200,
              );
            }
            final Map<String, Object?> change =
                jsonDecode(request.body) as Map<String, Object?>;
            if (change.containsKey('pinned')) {
              pinned = change['pinned']! as bool;
            }
            if (change['action'] == 'add') {
              items.add(<String, Object?>{
                'id': 'item-1',
                'text': change['text'],
                'checked': false,
              });
            }
            if (change['action'] == 'edit') {
              items.first['text'] = change['text'];
            }
            if (change['action'] == 'check') {
              items.first['checked'] = change['checked'];
            }
            if (change['action'] == 'remove') {
              items.clear();
            }
            return http.Response(
              jsonEncode(<String, Object?>{'ok': true}),
              200,
            );
          }),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'Milk');
    await tester.tap(find.byTooltip('Add item'));
    await tester.pumpAndSettle();
    expect(find.text('Milk'), findsOneWidget);
    await tester.tap(find.text('Milk'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextFormField), 'Oat milk');
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    expect(find.text('Oat milk'), findsOneWidget);
    await tester.tap(find.byType(Checkbox));
    await tester.pumpAndSettle();
    expect(items.single['checked'], isTrue);
    await tester.tap(find.byTooltip('Pin Shopping List Page'));
    await tester.pumpAndSettle();
    expect(pinned, isTrue);
    await tester.tap(find.byTooltip('Remove Oat milk'));
    await tester.pumpAndSettle();
    expect(find.text('Oat milk'), findsNothing);
  });

  testWidgets(
    'view access has no item controls and profile errors hide stale data',
    (WidgetTester tester) async {
      int status = 200;
      await tester.pumpWidget(
        MaterialApp(
          localizationsDelegates: GlobalMaterialLocalizations.delegates,
          supportedLocales: const <Locale>[Locale('en', 'US')],
          home: ShoppingListScreen(
            baseUri: Uri.parse('https://alfred.example'),
            token: 'token',
            onBack: () {},
            httpClient: MockClient(
              (http.Request _) async => http.Response(
                jsonEncode(<String, Object?>{
                  'enabled': status == 200,
                  'access': 'view',
                  'pinned': false,
                  'items': status == 200
                      ? <Object?>[
                          <String, Object?>{
                            'id': 'item',
                            'text': 'Bread',
                            'checked': false,
                          },
                        ]
                      : <Object?>[],
                }),
                status,
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Bread'), findsOneWidget);
      expect(find.byType(Checkbox), findsOneWidget);
      expect(tester.widget<Checkbox>(find.byType(Checkbox)).onChanged, isNull);
      expect(find.byTooltip('Add item'), findsNothing);
    },
  );

  testWidgets(
    'a profile without shared access creates and edits a private list',
    (WidgetTester tester) async {
      final List<Map<String, Object?>> lists = <Map<String, Object?>>[];
      final List<Map<String, Object?>> items = <Map<String, Object?>>[];
      String? activeListId;
      await tester.pumpWidget(
        MaterialApp(
          localizationsDelegates: GlobalMaterialLocalizations.delegates,
          supportedLocales: const <Locale>[Locale('en', 'US')],
          home: ShoppingListScreen(
            baseUri: Uri.parse('https://alfred.example'),
            token: 'private-profile-token',
            onBack: () {},
            httpClient: MockClient((http.Request request) async {
              if (request.method == 'GET') {
                return http.Response(
                  jsonEncode(<String, Object?>{
                    'enabled': true,
                    'access': activeListId == null ? 'none' : 'edit',
                    'pinned': false,
                    'lists': lists,
                    'activeListId': activeListId,
                    'items': items,
                  }),
                  200,
                );
              }
              final Map<String, Object?> action =
                  jsonDecode(request.body) as Map<String, Object?>;
              if (action['action'] == 'create_list') {
                activeListId = 'private-1';
                lists.add(<String, Object?>{
                  'id': activeListId,
                  'name': action['name'],
                  'kind': 'private',
                });
              } else if (action['action'] == 'add') {
                items.add(<String, Object?>{
                  'id': 'private-item-1',
                  'text': action['text'],
                  'checked': false,
                });
              }
              return http.Response('{}', 200);
            }),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Create private list'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Personal');
      await tester.tap(find.text('Create'));
      await tester.pumpAndSettle();
      expect(find.text('Personal'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'Tea');
      await tester.tap(find.byTooltip('Add item'));
      await tester.pumpAndSettle();
      expect(find.text('Tea'), findsOneWidget);
    },
  );

  testWidgets(
    'a destructive batch is sent to the Approvals inbox to approve with a password',
    (WidgetTester tester) async {
      final List<String> decisions = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          localizationsDelegates: GlobalMaterialLocalizations.delegates,
          supportedLocales: const <Locale>[Locale('en', 'US')],
          home: ShoppingListScreen(
            baseUri: Uri.parse('https://alfred.example'),
            token: 'token',
            onBack: () {},
            httpClient: MockClient((http.Request request) async {
              if (request.url.path == '/auth/shopping-list/operations') {
                return http.Response(
                  jsonEncode(<String, Object?>{
                    'operations': <Object?>[
                      <String, Object?>{
                        'id': 'operation-1',
                        'status': 'pending',
                        'createdAt': '2026-12-01T09:30:00.000Z',
                        'listId': 'shared',
                        'items': <Object?>['Salt'],
                      },
                    ],
                  }),
                  200,
                );
              }
              if (request.url.path.startsWith(
                '/auth/shopping-list/operations/',
              )) {
                decisions.add(request.body);
                return http.Response(
                  '{"resolved":false,"error":"approval_password_required"}',
                  409,
                );
              }
              return http.Response(
                jsonEncode(<String, Object?>{
                  'enabled': true,
                  'access': 'edit',
                  'pinned': false,
                  'items': <Object?>[],
                }),
                200,
              );
            }),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Shopping List Approvals'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Approve'));
      await tester.pumpAndSettle();

      expect(decisions, hasLength(1));
      expect(
        find.textContaining('Approve it in the Approvals inbox'),
        findsOneWidget,
      );
    },
  );

  for (final Size viewport in const <Size>[Size(1280, 800), Size(390, 844)]) {
    testWidgets(
      'ShoppingListScreen uses centered 720px cards, 10px rows, and 24px dialogs at ${viewport.width.toInt()}x${viewport.height.toInt()}',
      (WidgetTester tester) async {
        _setViewport(tester, viewport);
        await tester.pumpWidget(
          MaterialApp(
            theme: alfredTheme(Brightness.light),
            localizationsDelegates: GlobalMaterialLocalizations.delegates,
            supportedLocales: const <Locale>[Locale('en', 'US')],
            home: ShoppingListScreen(
              baseUri: Uri.parse('https://alfred.example'),
              token: 'token',
              onBack: () {},
              httpClient: MockClient((http.Request request) async {
                if (request.url.path == '/auth/shopping-list/operations') {
                  return http.Response(
                    jsonEncode(<String, Object?>{
                      'operations': <Object?>[
                        <String, Object?>{
                          'id': 'op-1',
                          'status': 'pending',
                          'createdAt': '2026-12-01T09:30:00.000Z',
                          'listId': 'shared',
                          'items': <Object?>['Apples'],
                        },
                      ],
                    }),
                    200,
                  );
                }
                return http.Response(
                  jsonEncode(<String, Object?>{
                    'enabled': true,
                    'access': 'edit',
                    'pinned': false,
                    'pinSuggested': true,
                    'regrantNotice': true,
                    'lists': <Object?>[
                      <String, Object?>{
                        'id': 'shared',
                        'name': 'Shared list',
                        'kind': 'shared',
                      },
                    ],
                    'activeListId': 'shared',
                    'items': <Object?>[
                      <String, Object?>{
                        'id': 'item-1',
                        'text': 'Coffee',
                        'checked': false,
                      },
                    ],
                  }),
                  200,
                );
              }),
            ),
          ),
        );
        await tester.pumpAndSettle();

        expect(find.byType(MaterialBanner), findsNWidgets(2));
        expect(
          find.byKey(const ValueKey<String>('regrant-notice')),
          findsOneWidget,
        );

        final Finder controlsCard = find.ancestor(
          of: find.byTooltip('Add item'),
          matching: find.byType(Card),
        );
        expect(controlsCard, findsOneWidget);
        expect(
          tester.widget<Card>(controlsCard).shape,
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder s) => s.borderRadius,
            'borderRadius',
            BorderRadius.circular(AlfredRadii.card),
          ),
        );

        final Rect controlsRect = tester.getRect(controlsCard);
        expect(controlsRect.width, lessThanOrEqualTo(720));
        if (viewport.width >= 720) {
          expect(controlsRect.center.dx, closeTo(viewport.width / 2, 1.0));
        }

        final Finder itemCard = find.ancestor(
          of: find.text('Coffee'),
          matching: find.byType(Card),
        );
        expect(itemCard, findsOneWidget);
        expect(
          tester.widget<Card>(itemCard).shape,
          isA<RoundedRectangleBorder>().having(
            (RoundedRectangleBorder s) => s.borderRadius,
            'borderRadius',
            BorderRadius.circular(AlfredRadii.card),
          ),
        );
        final Finder innerItemTile = find.ancestor(
          of: find.text('Coffee'),
          matching: find.byWidgetPredicate(
            (Widget w) =>
                w is ListTile &&
                w.shape is RoundedRectangleBorder &&
                (w.shape! as RoundedRectangleBorder).borderRadius ==
                    BorderRadius.circular(AlfredRadii.innerBlock),
          ),
        );
        expect(innerItemTile, findsOneWidget);

        // Verify 24px dialog corners on Create private list.
        await tester.tap(find.byTooltip('Create private list'));
        await tester.pumpAndSettle();
        expect(
          tester.widget<AlertDialog>(find.byType(AlertDialog)).shape,
          RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.dialog),
          ),
        );
        await tester.tap(find.text('Cancel'));
        await tester.pumpAndSettle();

        // Verify 24px dialog corners on Edit item.
        await tester.tap(find.text('Coffee'));
        await tester.pumpAndSettle();
        expect(
          tester.widget<AlertDialog>(find.byType(AlertDialog)).shape,
          RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.dialog),
          ),
        );
        await tester.tap(find.text('Cancel'));
        await tester.pumpAndSettle();

        // Verify 24px dialog corners & 10px inner row on Shopping List Approvals.
        await tester.tap(find.byTooltip('Shopping List Approvals'));
        await tester.pumpAndSettle();
        expect(
          tester.widget<AlertDialog>(find.byType(AlertDialog)).shape,
          RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.dialog),
          ),
        );
        expect(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.byWidgetPredicate(
              (Widget w) =>
                  w is ListTile &&
                  w.shape is RoundedRectangleBorder &&
                  (w.shape! as RoundedRectangleBorder).borderRadius ==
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
