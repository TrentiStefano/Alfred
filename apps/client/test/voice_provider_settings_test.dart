import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/profile_client.dart';
import 'package:alfred_client/voice_input.dart';
import 'package:alfred_client/voice_provider_settings.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';

Map<String, Object?> _providerJson({
  required String id,
  required String label,
  required String kind,
  required String model,
  bool available = true,
  bool configured = true,
  String? availabilityReason,
  bool active = false,
  bool selectedForNextCall = false,
  bool isFallback = false,
  bool playbackAlignment = true,
  List<Map<String, Object?>> unsupportedNotes = const <Map<String, Object?>>[],
}) => <String, Object?>{
  'id': id,
  'label': label,
  'kind': kind,
  'model': model,
  'voice': 'alfred',
  'configured': configured,
  'available': available,
  'availabilityReason': availabilityReason,
  'capabilities': <String, Object?>{
    'pcmFormat': <String, Object?>{
      'encoding': 'pcm16',
      'sampleRateHz': 16000,
      'channels': 1,
      'frameMs': 20,
    },
    'fullDuplex': !isFallback,
    'bargeIn': !isFallback,
    'partialTranscripts': true,
    'playbackAlignment': playbackAlignment,
    'contextRefresh': !isFallback,
    'verbatimDelivery': true,
    'languages': <String>['auto', 'en', 'it'],
    'unsupportedNotes': unsupportedNotes,
  },
  'active': active,
  'selectedForNextCall': selectedForNextCall,
  'isFallback': isFallback,
};

void main() {
  Future<void> pumpSection(
    WidgetTester tester, {
    required Size size,
    required ProfileClient profiles,
    Future<void> Function(Uint8List)? playAudio,
  }) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            padding: const EdgeInsets.all(16),
            child: VoiceProviderSettingsSection(
              key: ValueKey<Object>(profiles),
              profiles: profiles,
              token: 'owner-token',
              language: VoiceLanguage.english,
              playAudio: playAudio,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  for (final ({String label, Size size}) viewport
      in <({String label, Size size})>[
        (label: 'desktop 1280x800', size: const Size(1280, 800)),
        (label: 'iPhone 390x844', size: const Size(390, 844)),
      ]) {
    testWidgets(
      'switches, tests with audio playback, explains unsupported features, and rolls back on ${viewport.label}',
      (WidgetTester tester) async {
        String selected = 'openai-realtime';
        String? previous;
        final List<Uint8List> playedWav = <Uint8List>[];

        final ProfileClient profiles = ProfileClient(
          Uri.parse('http://127.0.0.1:8080'),
          MockClient((http.Request req) async {
            Map<String, Object?> payload() => <String, Object?>{
              'canManage': true,
              'selectedProviderId': selected,
              'activeSessionProviderId': selected == 'local-pcm'
                  ? 'openai-realtime'
                  : null,
              'activeSessionCount': selected == 'local-pcm' ? 1 : 0,
              'selectionAppliesImmediately': selected != 'local-pcm',
              'previousProviderId': previous,
              'fallbackProviderId': 'classic-asr-tts',
              'lastError': null,
              'providers': <Map<String, Object?>>[
                _providerJson(
                  id: 'openai-realtime',
                  label: 'OpenAI Realtime (Local)',
                  kind: 'openai-realtime',
                  model: 'oa-rt-local',
                  active:
                      selected == 'openai-realtime' || selected == 'local-pcm',
                  selectedForNextCall: selected == 'openai-realtime',
                ),
                _providerJson(
                  id: 'local-pcm',
                  label: 'Local PCM Realtime',
                  kind: 'local-pcm',
                  model: 'sophon-4b',
                  selectedForNextCall: selected == 'local-pcm',
                  playbackAlignment: false,
                  unsupportedNotes: <Map<String, Object?>>[
                    <String, Object?>{
                      'capability': 'playbackAlignment',
                      'supported': false,
                      'explanation': 'Turn-level completion only.',
                    },
                  ],
                ),
                _providerJson(
                  id: 'classic-asr-tts',
                  label: 'Classic ASR + TTS',
                  kind: 'classic-asr-tts',
                  model: 'turn-based',
                  isFallback: true,
                  playbackAlignment: false,
                  selectedForNextCall: selected == 'classic-asr-tts',
                ),
              ],
            };

            if (req.url.path == '/voice/providers' && req.method == 'GET') {
              return http.Response(jsonEncode(payload()), 200);
            }
            if (req.url.path == '/voice/providers/select' &&
                req.method == 'POST') {
              final Map<String, Object?> body =
                  jsonDecode(req.body) as Map<String, Object?>;
              previous = selected;
              selected = body['providerId']! as String;
              return http.Response(jsonEncode(payload()), 200);
            }
            if (req.url.path == '/voice/providers/rollback' &&
                req.method == 'POST') {
              final String? next = previous;
              previous = selected;
              if (next != null) selected = next;
              return http.Response(jsonEncode(payload()), 200);
            }
            if (req.url.path == '/voice/providers/test' &&
                req.method == 'POST') {
              return http.Response(
                jsonEncode(<String, Object?>{
                  'providerId': selected,
                  'label': 'Local PCM Realtime',
                  'ok': true,
                  'language': 'en',
                  'prompt': 'Hello Alfred, voice check.',
                  'replyText': 'Local PCM engine verified.',
                  'transcript': 'Hello Alfred, voice check.',
                  'latencyMs': 28,
                  'audioBase64': base64Encode(
                    Uint8List.fromList(<int>[1, 2, 3]),
                  ),
                  'durationMs': 180,
                  'fallbackAvailable': true,
                  'fallbackProviderId': 'classic-asr-tts',
                  'error': null,
                  'unsupportedCapabilities': <Object>[],
                }),
                200,
              );
            }
            return http.Response('{}', 404);
          }),
        );

        await pumpSection(
          tester,
          size: viewport.size,
          profiles: profiles,
          playAudio: (Uint8List wav) async => playedWav.add(wav),
        );

        expect(find.text('OpenAI Realtime (Local)'), findsOneWidget);
        expect(find.text('Local PCM Realtime'), findsOneWidget);

        // Select second local engine while a call is active -> shows next-call notice & unsupported note.
        await tester.tap(find.text('Local PCM Realtime'));
        await tester.pumpAndSettle();

        expect(
          find.textContaining('changes take effect on the next call'),
          findsOneWidget,
        );
        expect(
          find.textContaining('Turn-level completion only.'),
          findsOneWidget,
        );

        // Run test exchange -> verifies audio playback & result banner.
        await tester.ensureVisible(find.text('Test exchange'));
        await tester.tap(find.text('Test exchange'));
        await tester.pumpAndSettle();
        expect(playedWav, hasLength(1));
        expect(
          find.textContaining('Local PCM engine verified.'),
          findsOneWidget,
        );

        // Roll back to openai-realtime.
        await tester.ensureVisible(find.text('Roll back'));
        await tester.tap(find.text('Roll back'));
        await tester.pumpAndSettle();
        expect(find.text('Roll back'), findsOneWidget);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets(
    'shows explicit fallback button when selected provider is unavailable and restricts non-Owner controls',
    (WidgetTester tester) async {
      bool fallbackSelected = false;
      final ProfileClient profiles = ProfileClient(
        Uri.parse('http://127.0.0.1:8080'),
        MockClient((http.Request req) async {
          if (req.url.path == '/voice/providers/select') {
            fallbackSelected = true;
          }
          return http.Response(
            jsonEncode(<String, Object?>{
              'canManage': true,
              'selectedProviderId': fallbackSelected
                  ? 'classic-asr-tts'
                  : 'broken-local',
              'activeSessionProviderId': null,
              'activeSessionCount': 0,
              'selectionAppliesImmediately': true,
              'previousProviderId': fallbackSelected ? 'broken-local' : null,
              'fallbackProviderId': 'classic-asr-tts',
              'lastError': null,
              'providers': <Map<String, Object?>>[
                _providerJson(
                  id: 'broken-local',
                  label: 'Broken Local',
                  kind: 'local-pcm',
                  model: 'broken',
                  available: false,
                  availabilityReason:
                      'Broken Local endpoint is unset on the host.',
                  selectedForNextCall: !fallbackSelected,
                ),
                _providerJson(
                  id: 'classic-asr-tts',
                  label: 'Classic ASR + TTS',
                  kind: 'classic-asr-tts',
                  model: 'turn-based',
                  isFallback: true,
                  selectedForNextCall: fallbackSelected,
                ),
              ],
            }),
            200,
          );
        }),
      );

      await pumpSection(tester, size: const Size(390, 844), profiles: profiles);
      expect(
        find.text('Broken Local endpoint is unset on the host.'),
        findsOneWidget,
      );
      expect(find.text('Use fallback engine'), findsOneWidget);
      await tester.tap(find.text('Use fallback engine'));
      await tester.pumpAndSettle();
      expect(fallbackSelected, isTrue);

      // Non-Owner read-only view hides switch/test buttons.
      final ProfileClient memberClient = ProfileClient(
        Uri.parse('http://127.0.0.1:8080'),
        MockClient(
          (_) async => http.Response(
            jsonEncode(<String, Object?>{
              'canManage': false,
              'selectedProviderId': 'classic-asr-tts',
              'activeSessionProviderId': null,
              'activeSessionCount': 0,
              'selectionAppliesImmediately': true,
              'previousProviderId': null,
              'fallbackProviderId': 'classic-asr-tts',
              'lastError': null,
              'providers': <Map<String, Object?>>[],
            }),
            200,
          ),
        ),
      );
      await pumpSection(
        tester,
        size: const Size(390, 844),
        profiles: memberClient,
      );
      expect(find.textContaining('configured by the Owner'), findsOneWidget);
      expect(find.text('Test exchange'), findsNothing);
    },
  );
}
