import 'dart:convert';
import 'dart:io';
import 'dart:ffi';
import 'dart:async';

import 'package:crypto/crypto.dart';
import 'package:cryptography/cryptography.dart';
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';

import 'alfred_theme.dart';

import 'package:path_provider/path_provider.dart';

import 'desktop_updates_stub.dart'
    if (dart.library.io) 'desktop_updates_io.dart'
    as desktop;

const String _releaseRepository = 'TrentiStefano/Alfred';
const String _manifestName = 'release-manifest.json';
const String _signatureName = 'release-manifest.sig';
const String _releasePublicKey = String.fromEnvironment(
  'ALFRED_RELEASE_PUBLIC_KEY',
);
const String kDesktopReleaseVersion = String.fromEnvironment(
  'ALFRED_RELEASE_VERSION',
  defaultValue: '0.0.0',
);

abstract interface class DesktopUpdateStorage {
  Future<bool> automaticChecksEnabled();
  Future<void> setAutomaticChecksEnabled(bool enabled);
  Future<String?> dismissedVersion();
  Future<void> dismissVersion(String version);
  Future<DateTime?> lastCheck();
  Future<void> setLastCheck(DateTime time);
}

abstract interface class DesktopInstallerLauncher {
  Future<void> launch(String path);
}

abstract interface class DesktopReleaseChecker {
  Future<DesktopRelease> check();
  Future<void> downloadAndLaunch(DesktopRelease release);
}

final class DesktopRelease {
  const DesktopRelease({
    required this.version,
    required this.notes,
    required this.downloadUrl,
    required this.fileName,
    required this.sha256,
    required this.size,
  });

  final String version;
  final String notes;
  final Uri downloadUrl;
  final String fileName;
  final String sha256;
  final int size;
}

final class GitHubDesktopReleaseChecker implements DesktopReleaseChecker {
  GitHubDesktopReleaseChecker({
    http.Client? client,
    required this._launcher,
    required this.applicationSupportDirectory,
    required this.platform,
    required this.architecture,
    this.publicKey = _releasePublicKey,
  }) : _ownsClient = client == null,
       _client = client ?? http.Client();

  final http.Client _client;
  final bool _ownsClient;
  final DesktopInstallerLauncher _launcher;
  final Directory applicationSupportDirectory;
  final String platform;
  final String architecture;
  final String publicKey;

  void close() {
    if (_ownsClient) _client.close();
  }

  /// Every failure becomes a [DesktopUpdateException] whose message Settings
  /// can show as it is.
  @override
  Future<DesktopRelease> check() async {
    try {
      return await _checkRelease();
    } on DesktopUpdateException {
      rethrow;
    } on TimeoutException {
      throw const DesktopUpdateException(_unreachable);
    } on http.ClientException {
      throw const DesktopUpdateException(_unreachable);
    } on SocketException {
      throw const DesktopUpdateException(_unreachable);
    } on Object {
      throw const DesktopUpdateException(
        'The Alfred release response is invalid.',
      );
    }
  }

  static const String _unreachable =
      'Alfred could not reach GitHub to check for updates. Check your connection and try again.';

  Future<DesktopRelease> _checkRelease() async {
    if (platform == 'unsupported') {
      throw const DesktopUpdateException(
        'Updates are unavailable on this platform.',
      );
    }
    final Uri api = Uri.https(
      'api.github.com',
      '/repos/$_releaseRepository/releases/latest',
    );
    final http.Response releaseResponse = await _client
        .get(api, headers: const {'Accept': 'application/vnd.github+json'})
        .timeout(const Duration(seconds: 15));
    if (releaseResponse.statusCode != 200) {
      throw const DesktopUpdateException(
        'Could not find a stable Alfred release. Check your connection and try again.',
      );
    }
    final Map<String, Object?> release = _object(
      jsonDecode(releaseResponse.body),
    );
    final String version =
        (release['tag_name'] as String?)?.replaceFirst(RegExp(r'^v'), '') ?? '';
    final String tagName = release['tag_name']! as String;
    if (!RegExp(r'^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')
            .hasMatch(version) ||
        release['prerelease'] == true ||
        release['draft'] == true) {
      throw const DesktopUpdateException(
        'The latest GitHub release is not a stable Alfred version.',
      );
    }
    final List<Object?> assets = release['assets']! as List<Object?>;
    Uri asset(String name) {
      final List<Map<String, Object?>> matches = assets
          .cast<Map<String, Object?>>()
          .where((Map<String, Object?> item) => item['name'] == name)
          .toList();
      if (matches.length != 1) {
        throw const DesktopUpdateException('The stable release is incomplete.');
      }
      final Uri url = Uri.parse(
        matches.single['browser_download_url']! as String,
      );
      final Uri expected = Uri.https(
        'github.com',
        '/$_releaseRepository/releases/download/$tagName/$name',
      );
      if (url != expected) {
        throw const DesktopUpdateException(
          'The stable release contains an unexpected download link.',
        );
      }
      return url;
    }

    final http.Response manifestResponse = await _client
        .get(asset(_manifestName))
        .timeout(const Duration(seconds: 15));
    final http.Response signatureResponse = await _client
        .get(asset(_signatureName))
        .timeout(const Duration(seconds: 15));
    if (manifestResponse.statusCode != 200 ||
        signatureResponse.statusCode != 200) {
      throw const DesktopUpdateException(
        'Could not download Alfred’s signed release details.',
      );
    }
    final List<int> spki = base64Decode(publicKey);
    if (spki.length < 32) {
      throw const DesktopUpdateException(
        'This Alfred build has no valid release verification key.',
      );
    }
    final SimplePublicKey key = SimplePublicKey(
      spki.sublist(spki.length - 32),
      type: KeyPairType.ed25519,
    );
    final Signature signature = Signature(
      base64Decode(utf8.decode(signatureResponse.bodyBytes).trim()),
      publicKey: key,
    );
    if (!await Ed25519().verify(
      manifestResponse.bodyBytes,
      signature: signature,
    )) {
      throw const DesktopUpdateException(
        'The Alfred release signature is invalid.',
      );
    }
    final Map<String, Object?> manifest = _object(
      jsonDecode(utf8.decode(manifestResponse.bodyBytes)),
    );
    if (manifest['schemaVersion'] != 1 || manifest['version'] != version) {
      throw const DesktopUpdateException(
        'The signed Alfred release details do not match the release.',
      );
    }
    final String fileName = switch ((platform, architecture)) {
      ('windows', 'x64') => 'Alfred-Setup-$version-windows-x64.exe',
      ('macos', 'arm64') => 'Alfred-$version-macos-arm64.dmg',
      ('macos', 'x64') => 'Alfred-$version-macos-x64.dmg',
      ('linux', 'amd64') => 'Alfred-$version-linux-amd64.deb',
      _ => throw const DesktopUpdateException(
        'This device does not have a supported Alfred installer.',
      ),
    };
    final List<Object?> artifacts = manifest['artifacts']! as List<Object?>;
    final List<Map<String, Object?>> matches = artifacts
        .cast<Map<String, Object?>>()
        .where((Map<String, Object?> item) => item['fileName'] == fileName)
        .toList();
    if (matches.length != 1) {
      throw const DesktopUpdateException(
        'The signed release has a missing or ambiguous installer for this device.',
      );
    }
    final Map<String, Object?> artifact = matches.single;
    if (artifact['kind'] != 'desktop' ||
        artifact['platform'] != platform ||
        artifact['architecture'] != architecture ||
        artifact['size'] is! int ||
        (artifact['size']! as int) <= 0 ||
        artifact['sha256'] is! String ||
        !RegExp(r'^[a-f0-9]{64}$').hasMatch(artifact['sha256']! as String)) {
      throw const DesktopUpdateException(
        'The stable release has no verified installer for this device.',
      );
    }
    return DesktopRelease(
      version: version,
      notes: release['body'] as String? ?? 'No release notes were provided.',
      downloadUrl: asset(fileName),
      fileName: fileName,
      sha256: artifact['sha256']! as String,
      size: artifact['size']! as int,
    );
  }

  @override
  Future<void> downloadAndLaunch(DesktopRelease release) async {
    final Directory downloadDirectory = await Directory(
      '${applicationSupportDirectory.path}${Platform.pathSeparator}updates',
    ).create(recursive: true);
    final Directory uniqueDirectory = await downloadDirectory.createTemp(
      'desktop-',
    );
    final File installer = File(
      '${uniqueDirectory.path}${Platform.pathSeparator}${release.fileName}',
    );
    var verified = false;
    try {
      await _downloadVerified(release, installer);
      verified = true;
      await _launcher.launch(installer.path);
    } on Object catch (error) {
      if (!verified) await uniqueDirectory.delete(recursive: true);
      if (error is DesktopUpdateException) rethrow;
      throw DesktopUpdateException(
        verified
            ? 'Alfred could not open the installer. Open ${installer.path} to update Alfred.'
            : 'Alfred could not download the installer. Check your connection and try again.',
      );
    }
  }

  Future<void> _downloadVerified(DesktopRelease release, File installer) async {
    final http.StreamedResponse response = await _client
        .send(http.Request('GET', release.downloadUrl))
        .timeout(const Duration(seconds: 30));
    if (response.statusCode != 200) {
      throw const DesktopUpdateException(
        'Alfred could not download the installer. Check your connection and try again.',
      );
    }
    final _DigestCollector result = _DigestCollector();
    final ByteConversionSink hasher = sha256.startChunkedConversion(result);
    final IOSink fileSink = installer.openWrite();
    final DateTime deadline = DateTime.now().add(const Duration(minutes: 5));
    var bytesWritten = 0;
    try {
      await for (final List<int> chunk in response.stream.timeout(
        const Duration(seconds: 15),
      )) {
        if (DateTime.now().isAfter(deadline)) {
          throw const DesktopUpdateException(
            'The installer download took too long. Check your connection and try again.',
          );
        }
        bytesWritten += chunk.length;
        if (bytesWritten > release.size) {
          throw const DesktopUpdateException(
            'The installer download exceeded its signed size.',
          );
        }
        fileSink.add(chunk);
        hasher.add(chunk);
      }
      hasher.close();
      await fileSink.flush();
    } finally {
      await fileSink.close();
    }
    if (bytesWritten != release.size ||
        result.value?.toString() != release.sha256) {
      throw const DesktopUpdateException(
        'The downloaded installer failed its integrity check.',
      );
    }
    if (!await installer.exists()) {
      throw const DesktopUpdateException(
        'The verified installer could not be saved.',
      );
    }
  }
}

final class DesktopUpdateException implements Exception {
  const DesktopUpdateException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// Device-local update preferences and weekly check timestamp.
final class FileDesktopUpdateStorage implements DesktopUpdateStorage {
  Future<File> get _file async => File(
    '${(await getApplicationSupportDirectory()).path}${Platform.pathSeparator}desktop-updates.json',
  );
  Future<Map<String, Object?>> _read() async {
    try {
      final Object? decoded = jsonDecode(await (await _file).readAsString());
      return decoded is Map<String, Object?> ? decoded : <String, Object?>{};
    } on FileSystemException {
      return <String, Object?>{};
    } on FormatException {
      return <String, Object?>{};
    }
  }

  Future<void> _write(Map<String, Object?> values) async {
    final File file = await _file;
    await file.parent.create(recursive: true);
    await file.writeAsString(jsonEncode(values), flush: true);
  }

  @override
  Future<bool> automaticChecksEnabled() async =>
      (await _read())['enabled'] == true;
  @override
  Future<void> setAutomaticChecksEnabled(bool enabled) async =>
      _write(<String, Object?>{...await _read(), 'enabled': enabled});
  @override
  Future<String?> dismissedVersion() async =>
      (await _read())['dismissedVersion'] as String?;
  @override
  Future<void> dismissVersion(String version) async =>
      _write(<String, Object?>{...await _read(), 'dismissedVersion': version});
  @override
  Future<DateTime?> lastCheck() async {
    final String? value = (await _read())['lastCheck'] as String?;
    return value == null ? null : DateTime.tryParse(value);
  }

  @override
  Future<void> setLastCheck(DateTime time) async => _write(<String, Object?>{
    ...await _read(),
    'lastCheck': time.toUtc().toIso8601String(),
  });
}

/// Owns the one persisted schedule and current verified release for this device.
final class DesktopUpdateController extends ChangeNotifier {
  DesktopUpdateController({
    required this.checker,
    required this.storage,
    DateTime Function()? now,
  }) : _now = now ?? DateTime.now;
  final DesktopReleaseChecker checker;
  final DesktopUpdateStorage storage;
  final DateTime Function() _now;
  bool enabled = false;
  bool loading = false;
  String? message;
  String? dismissedVersion;
  DesktopRelease? release;
  Timer? _timer;
  bool _started = false;
  bool _checking = false;

  void start({bool scheduleWeeklyChecks = false}) {
    if (!_started) {
      _started = true;
      unawaited(_loadPreferences());
    }
    if (scheduleWeeklyChecks && _timer == null) {
      _timer = Timer.periodic(
        const Duration(days: 1),
        (Timer _) => unawaited(_checkIfDue()),
      );
    }
  }

  void stopSchedule() {
    _timer?.cancel();
    _timer = null;
  }

  Future<void> _loadPreferences() async {
    try {
      enabled = await storage.automaticChecksEnabled();
      dismissedVersion = await storage.dismissedVersion();
      notifyListeners();
      if (enabled) await _checkIfDue();
    } on Object {
      message = 'Could not read the saved update preferences.';
      notifyListeners();
    }
  }

  Future<void> setEnabled(bool value) async {
    try {
      await storage.setAutomaticChecksEnabled(value);
      enabled = value;
      message = null;
      notifyListeners();
      if (value) await checkNow();
    } on Object {
      message = 'Could not save the update preference on this device.';
      notifyListeners();
    }
  }

  Future<void> _checkIfDue() async {
    if (!enabled || _checking) return;
    try {
      final DateTime? last = await storage.lastCheck();
      if (last == null || _now().difference(last) >= const Duration(days: 7)) {
        await _check();
      }
    } on Object {
      message = 'Could not read the saved update schedule.';
      notifyListeners();
    }
  }

  Future<void> checkNow() => _check();

  Future<void> _check() async {
    if (_checking) return;
    _checking = true;
    loading = true;
    message = null;
    notifyListeners();
    try {
      release = await checker.check();
      try {
        await storage.setLastCheck(_now());
      } on Object {
        message =
            'Updates were checked, but Alfred could not save the check time.';
      }
      if (_compareVersions(release!.version, kDesktopReleaseVersion) <= 0) {
        message = 'Alfred is up to date.';
      }
    } on Object catch (error) {
      message = error.toString();
    } finally {
      _checking = false;
      loading = false;
      notifyListeners();
    }
  }

  Future<void> dismiss(String version) async {
    try {
      await storage.dismissVersion(version);
      dismissedVersion = version;
      message = null;
    } on Object {
      message = 'Could not save the dismissed update on this device.';
    }
    notifyListeners();
  }

  Future<void> install() async {
    final DesktopRelease? available = release;
    if (available == null || loading) return;
    loading = true;
    message = null;
    notifyListeners();
    try {
      await checker.downloadAndLaunch(available);
      message = 'Installer opened. Follow its instructions to update Alfred.';
    } on Object catch (error) {
      message = error.toString();
    } finally {
      loading = false;
      notifyListeners();
    }
  }

  @override
  void dispose() {
    stopSchedule();
    super.dispose();
  }
}

/// Desktop Settings panel with manual check, release notes, and explicit install.
class DesktopUpdatesSettings extends StatefulWidget {
  const DesktopUpdatesSettings({super.key, required this.controller});
  final DesktopUpdateController controller;
  @override
  State<DesktopUpdatesSettings> createState() => _DesktopUpdatesSettingsState();
}

class _DesktopUpdatesSettingsState extends State<DesktopUpdatesSettings> {
  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_changed);
    widget.controller.start();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    widget.controller.removeListener(_changed);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final DesktopUpdateController updates = widget.controller;
    final DesktopRelease? release = updates.release;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            const Text(
              'Desktop updates',
              style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 8),
            Text('Installed version: $kDesktopReleaseVersion'),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Check for updates weekly'),
              value: updates.enabled,
              onChanged: updates.loading ? null : updates.setEnabled,
            ),
            if (release != null) ...<Widget>[
              Text(
                'Version ${release.version}',
                style: const TextStyle(fontWeight: FontWeight.w600),
              ),
              if (_compareVersions(release.version, kDesktopReleaseVersion) >
                  0) ...<Widget>[
                const SizedBox(height: 8),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(12),
                  decoration: AlfredDecorations.innerBlock(
                    Theme.of(context).colorScheme,
                  ),
                  child: Text(release.notes),
                ),
                const SizedBox(height: 8),
                FilledButton(
                  onPressed: updates.loading ? null : updates.install,
                  child: const Text('Download and install'),
                ),
              ],
            ],
            if (updates.message case final String message)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(message),
              ),
            const SizedBox(height: 8),
            OutlinedButton(
              onPressed: updates.loading ? null : updates.checkNow,
              child: Text(updates.loading ? 'Checking…' : 'Check now'),
            ),
          ],
        ),
      ),
    );
  }
}

/// Starts the shared controller at application startup and shows one dismissible
/// in-app notice for each available release, including while Settings is closed.
class DesktopUpdateMonitor extends StatefulWidget {
  const DesktopUpdateMonitor({super.key, required this.controller});
  final DesktopUpdateController controller;
  @override
  State<DesktopUpdateMonitor> createState() => _DesktopUpdateMonitorState();
}

class _DesktopUpdateMonitorState extends State<DesktopUpdateMonitor> {
  String? _noticedVersion;
  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_showNotice);
    widget.controller.start(scheduleWeeklyChecks: true);
  }

  @override
  void dispose() {
    widget.controller.removeListener(_showNotice);
    widget.controller.stopSchedule();
    super.dispose();
  }

  void _showNotice() {
    final DesktopRelease? release = widget.controller.release;
    if (!mounted ||
        release == null ||
        _compareVersions(release.version, kDesktopReleaseVersion) <= 0 ||
        release.version == widget.controller.dismissedVersion ||
        release.version == _noticedVersion) {
      return;
    }
    _noticedVersion = release.version;
    ScaffoldMessenger.maybeOf(context)?.showMaterialBanner(
      MaterialBanner(
        content: Text('Alfred ${release.version} is available.'),
        actions: <Widget>[
          TextButton(
            onPressed: () => _dismissNotice(release.version),
            child: const Text('Dismiss'),
          ),
          TextButton(
            onPressed: () => unawaited(_showReleaseNotes(release)),
            child: const Text('Release notes'),
          ),
        ],
      ),
    );
  }

  /// The person reads the release notes before choosing to download.
  Future<void> _showReleaseNotes(DesktopRelease release) async {
    final bool? install = await showDialog<bool>(
      context: context,
      builder: (BuildContext context) => AlertDialog(
        title: Text('Alfred ${release.version}'),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              const Text(
                'Release notes',
                style: TextStyle(fontWeight: FontWeight.w600),
              ),
              const SizedBox(height: 8),
              SelectableText(release.notes),
            ],
          ),
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('Not now'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('Download and install'),
          ),
        ],
      ),
    );
    if (install != true || !mounted) return;
    ScaffoldMessenger.maybeOf(context)?.hideCurrentMaterialBanner();
    await widget.controller.install();
  }

  Future<void> _dismissNotice(String version) async {
    await widget.controller.dismiss(version);
    if (mounted) {
      ScaffoldMessenger.maybeOf(context)?.hideCurrentMaterialBanner();
    }
  }

  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}

final class _DigestCollector implements Sink<Digest> {
  Digest? value;
  @override
  void add(Digest digest) => value = digest;
  @override
  void close() {}
}

DesktopReleaseChecker createDesktopReleaseChecker({http.Client? client}) =>
    GitHubDesktopReleaseChecker(
      client: client,
      launcher: desktop.createInstallerLauncher(),
      applicationSupportDirectory: Directory.systemTemp,
      platform: Platform.isWindows
          ? 'windows'
          : Platform.isMacOS
          ? 'macos'
          : Platform.isLinux
          ? 'linux'
          : 'unsupported',
      architecture:
          Abi.current() == Abi.windowsX64 ||
              Abi.current() == Abi.macosX64 ||
              Abi.current() == Abi.linuxX64
          ? (Platform.isLinux ? 'amd64' : 'x64')
          : Abi.current() == Abi.macosArm64
          ? 'arm64'
          : 'unsupported',
    );

Map<String, Object?> _object(Object? value) => value is Map<String, Object?>
    ? value
    : throw const DesktopUpdateException(
        'The Alfred release response is invalid.',
      );
int _compareVersions(String left, String right) {
  final List<int> leftParts = left.split('.').map(int.parse).toList();
  final List<int> rightParts = right.split('.').map(int.parse).toList();
  for (int index = 0; index < 3; index++) {
    final int comparison = leftParts[index].compareTo(rightParts[index]);
    if (comparison != 0) return comparison;
  }
  return 0;
}
