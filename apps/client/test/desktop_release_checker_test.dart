import 'dart:convert';
import 'dart:io';

import 'package:alfred_client/desktop_updates.dart';
import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const String _fileName = 'Alfred-Setup-2.0.0-windows-x64.exe';
const String _releaseAssetBase =
    'https://github.com/TrentiStefano/Alfred/releases/download/v2.0.0';
const String _packageUrl = '$_releaseAssetBase/$_fileName';
const String _manifestUrl = '$_releaseAssetBase/release-manifest.json';
const String _signatureUrl = '$_releaseAssetBase/release-manifest.sig';
const String _releaseUrl =
    'https://api.github.com/repos/TrentiStefano/Alfred/releases/latest';
const List<int> _spkiPrefix = <int>[
  0x30,
  0x2a,
  0x30,
  0x05,
  0x06,
  0x03,
  0x2b,
  0x65,
  0x70,
  0x03,
  0x21,
  0x00,
];

final class _Launcher implements DesktopInstallerLauncher {
  String? launched;
  @override
  Future<void> launch(String path) async => launched = path;
}

Future<void> main() async {
  final Ed25519 algorithm = Ed25519();
  final KeyPair pair = await algorithm.newKeyPairFromSeed(
    List<int>.filled(32, 7),
  );
  final SimplePublicKey publicKey =
      await pair.extractPublicKey() as SimplePublicKey;
  final String publicKeyDer = base64Encode(<int>[
    ..._spkiPrefix,
    ...publicKey.bytes,
  ]);
  final List<int> packageBytes = utf8.encode('verified desktop installer');
  final List<int> packageDigest = (await Sha256().hash(packageBytes)).bytes;
  final String digest = packageDigest
      .map((int value) => value.toRadixString(16).padLeft(2, '0'))
      .join();
  final String manifest = jsonEncode(<String, Object>{
    'schemaVersion': 1,
    'version': '2.0.0',
    'artifacts': <Object>[
      <String, Object>{
        'kind': 'desktop',
        'platform': 'windows',
        'architecture': 'x64',
        'fileName': _fileName,
        'size': packageBytes.length,
        'sha256': digest,
      },
    ],
  });
  final Signature signature = await algorithm.sign(
    utf8.encode(manifest),
    keyPair: pair,
  );
  final String signatureText = base64Encode(signature.bytes);
  final String releaseJson = jsonEncode(<String, Object>{
    'tag_name': 'v2.0.0',
    'prerelease': false,
    'draft': false,
    'body': 'A verified release.',
    'assets': <Object>[
      <String, String>{
        'name': 'release-manifest.json',
        'browser_download_url': _manifestUrl,
      },
      <String, String>{
        'name': 'release-manifest.sig',
        'browser_download_url': _signatureUrl,
      },
      <String, String>{'name': _fileName, 'browser_download_url': _packageUrl},
    ],
  });

  http.Response response(
    http.Request request, {
    bool corruptPackage = false,
    bool duplicateAsset = false,
  }) {
    if (request.url.toString() == _releaseUrl) {
      final String body = duplicateAsset
          ? releaseJson.replaceFirst(
              '"name":"$_fileName"',
              '"name":"$_fileName","browser_download_url":"$_packageUrl"},{"name":"$_fileName"',
            )
          : releaseJson;
      return http.Response(body, 200);
    }
    if (request.url.toString() == _manifestUrl) {
      return http.Response(manifest, 200);
    }
    if (request.url.toString() == _signatureUrl) {
      return http.Response(signatureText, 200);
    }
    return http.Response.bytes(
      corruptPackage ? utf8.encode('modified') : packageBytes,
      200,
    );
  }

  test('verifies the signed manifest and installer before handoff', () async {
    final Directory directory = await Directory.systemTemp.createTemp(
      'alfred-update-test-',
    );
    addTearDown(() => directory.delete(recursive: true));
    final _Launcher launcher = _Launcher();
    final GitHubDesktopReleaseChecker checker = GitHubDesktopReleaseChecker(
      client: MockClient((http.Request request) async => response(request)),
      launcher: launcher,
      applicationSupportDirectory: directory,
      platform: 'windows',
      architecture: 'x64',
      publicKey: publicKeyDer,
    );
    final DesktopRelease release = await checker.check();
    await checker.downloadAndLaunch(release);
    expect(launcher.launched, isNotNull);
    expect(await File(launcher.launched!).readAsBytes(), packageBytes);
  });

  test('rejects a modified download without launching it', () async {
    final Directory directory = await Directory.systemTemp.createTemp(
      'alfred-update-test-',
    );
    addTearDown(() => directory.delete(recursive: true));
    final _Launcher launcher = _Launcher();
    final GitHubDesktopReleaseChecker checker = GitHubDesktopReleaseChecker(
      client: MockClient(
        (http.Request request) async => response(request, corruptPackage: true),
      ),
      launcher: launcher,
      applicationSupportDirectory: directory,
      platform: 'windows',
      architecture: 'x64',
      publicKey: publicKeyDer,
    );
    final DesktopRelease release = await checker.check();
    await expectLater(
      checker.downloadAndLaunch(release),
      throwsA(isA<DesktopUpdateException>()),
    );
    expect(launcher.launched, isNull);
  });

  test('rejects an ambiguous duplicate installer asset', () async {
    final _Launcher launcher = _Launcher();
    final GitHubDesktopReleaseChecker checker = GitHubDesktopReleaseChecker(
      client: MockClient(
        (http.Request request) async => response(request, duplicateAsset: true),
      ),
      launcher: launcher,
      applicationSupportDirectory: Directory.systemTemp,
      platform: 'windows',
      architecture: 'x64',
      publicKey: publicKeyDer,
    );
    await expectLater(checker.check(), throwsA(isA<DesktopUpdateException>()));
    expect(launcher.launched, isNull);
  });
}
