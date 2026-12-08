import 'dart:convert';

import 'package:alfred_client/shopping_list_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';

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
}
