import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/attachment_picker.dart';
import 'package:alfred_client/profile_client.dart';
import 'package:alfred_client/theme/appearance_section.dart';
import 'package:alfred_client/theme/theme_controller.dart';
import 'package:alfred_client/theme/theme_repository.dart';
import 'package:alfred_client/theme/theme_spec.dart';
import 'package:alfred_client/theme/theme_tokens.dart';
import 'package:alfred_client/theme/vscode_theme_converter.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';

class _FakeAttachmentPicker implements AttachmentPicker {
  _FakeAttachmentPicker(this.files);

  final List<PickedFile> files;

  @override
  bool get canUseCamera => false;

  @override
  Future<List<PickedFile>> pick(
    AttachmentSource source, {
    Rect? anchor,
  }) async => files;
}

void main() {
  test('VsCodeThemeConverter parses VS Code JSONC and PiFrame JSON', () {
    const vscodeJsonc = '''
    {
      // Line comment
      "name": "Night Owl Test",
      "type": "dark",
      "colors": {
        "editor.background": "#011627",
        "editor.foreground": "#d6deeb",
        "focusBorder": "#82aaff",
      },
      /* Block comment */
      "tokenColors": [
        {
          "scope": "keyword, storage",
          "settings": { "foreground": "#c792ea" }
        }
      ]
    }
    ''';

    final vsSpec = VsCodeThemeConverter.parseAnyThemeJson(vscodeJsonc);
    expect(vsSpec.id, 'vscode-night-owl-test');
    expect(vsSpec.name, 'Night Owl Test');
    expect(vsSpec.variant, 'dark');
    final vsTokens = vsSpec.toTokens();
    expect(vsTokens.background, const Color(0xff011627));
    expect(vsTokens.accent, const Color(0xff82aaff));
    expect(vsTokens.syntaxKeyword, const Color(0xffc792ea));

    const piframeJson = '''
    {
      "schemaVersion": 1,
      "id": "custom-piframe",
      "name": "PiFrame Custom",
      "variant": "light",
      "colors": {
        "background": "#fafafa",
        "chassis": "#eeeeee",
        "accent": "#0066cc"
      }
    }
    ''';

    final pfSpec = VsCodeThemeConverter.parseAnyThemeJson(piframeJson);
    expect(pfSpec.id, 'custom-piframe');
    expect(pfSpec.variant, 'light');
    expect(pfSpec.toTokens().background, const Color(0xfffafafa));
    expect(pfSpec.toTokens().accent, const Color(0xff0066cc));
  });

  test('ThemeRepository resolves extends inheritance', () {
    final repo = ThemeRepository();
    repo.setCustomThemes(<ThemeSpec>[
      ThemeSpec(
        id: 'child-theme',
        name: 'Child Theme',
        variant: 'dark',
        extendsTheme: 'alfred-dark',
        rawColors: const <String, dynamic>{'accent': '#ff5500'},
      ),
    ]);
    final resolved = repo.getTheme('child-theme');
    expect(resolved, isNotNull);
    expect(resolved!.toTokens().accent, const Color(0xffff5500));
    expect(resolved.toTokens().background, AlfredTokens.dark.background);
  });

  testWidgets('AppearanceSection imports VS Code JSON and syncs to daemon', (
    WidgetTester tester,
  ) async {
    Map<String, Object?> state = <String, Object?>{
      'settings': <String, Object?>{
        'activeThemeId': 'alfred-light',
        'defaultDarkThemeId': 'alfred-dark',
        'defaultLightThemeId': 'alfred-light',
        'useSystemTheme': false,
      },
      'customThemes': <Object?>[],
    };

    final mockHttp = MockClient((http.Request req) async {
      if (req.method == 'GET' && req.url.path == '/auth/theme') {
        return http.Response(jsonEncode(state), 200);
      }
      if (req.method == 'POST' && req.url.path == '/auth/theme/custom') {
        final body = jsonDecode(req.body) as Map<String, Object?>;
        state = <String, Object?>{
          'settings': <String, Object?>{
            'activeThemeId': body['id'],
            'defaultDarkThemeId': 'alfred-dark',
            'defaultLightThemeId': 'alfred-light',
            'useSystemTheme': false,
          },
          'customThemes': <Object?>[
            <String, Object?>{
              'id': body['id'],
              'name': body['name'],
              'variant': body['variant'],
              'json': body['json'],
            },
          ],
        };
        return http.Response(jsonEncode(state), 200);
      }
      if (req.method == 'DELETE' &&
          req.url.path.startsWith('/auth/theme/custom/')) {
        state = <String, Object?>{
          'settings': <String, Object?>{
            'activeThemeId': 'alfred-light',
            'defaultDarkThemeId': 'alfred-dark',
            'defaultLightThemeId': 'alfred-light',
            'useSystemTheme': false,
          },
          'customThemes': <Object?>[],
        };
        return http.Response(jsonEncode(state), 200);
      }
      return http.Response('{"error":"not_found"}', 404);
    });

    final profileClient = ProfileClient(
      Uri.parse('http://127.0.0.1:8080'),
      mockHttp,
    );
    final controller = ThemeController();
    await controller.bindSession(profileClient, 'tok-1');

    const vsJson =
        '{"name":"Tokyo Test","type":"dark","colors":{"editor.background":"#1a1b26","focusBorder":"#7aa2f7"}}';
    final fakePicker = _FakeAttachmentPicker(<PickedFile>[
      PickedFile(
        name: 'tokyo.json',
        mediaType: 'application/json',
        bytes: Uint8List.fromList(utf8.encode(vsJson)),
      ),
    ]);

    await tester.pumpWidget(
      MaterialApp(
        theme: controller.themeData,
        home: Scaffold(
          body: AppearanceSection(controller: controller, picker: fakePicker),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(
      find.byKey(const ValueKey<String>('appearance-import-json')),
    );
    await tester.pumpAndSettle();

    expect(controller.activeSpec.id, 'vscode-tokyo-test');
    expect(
      controller.activeSpec.toTokens().background,
      const Color(0xff1a1b26),
    );
    expect(find.text('Tokyo Test'), findsWidgets);
  });

  test('toggleLightDark preserves chosen light and dark themes', () async {
    final repo = ThemeRepository()
      ..setCustomThemes(<ThemeSpec>[
        ThemeSpec(id: 'custom-light', name: 'Custom Light', variant: 'light'),
        ThemeSpec(id: 'custom-dark', name: 'Custom Dark', variant: 'dark'),
      ]);
    final controller = ThemeController(repository: repo);

    await controller.selectTheme('custom-light');
    await controller.selectTheme('custom-dark');
    expect(controller.activeSpec.id, 'custom-dark');

    await controller.toggleLightDark();
    expect(controller.activeSpec.id, 'custom-light');

    await controller.toggleLightDark();
    expect(controller.activeSpec.id, 'custom-dark');
  });
}
