import 'package:material_ui/material_ui.dart';

import '../profile_client.dart';
import 'theme_chrome.dart';
import 'theme_repository.dart';
import 'theme_spec.dart';
import 'vscode_theme_converter.dart';

/// Holds Alfred's active [ThemeData], bundled/custom themes, and syncs per-Profile
/// theme state across all devices of the signed-in Profile.
class ThemeController extends ChangeNotifier {
  ThemeController({ThemeRepository? repository})
    : _repository = repository ?? ThemeRepository() {
    _rebuildActiveTheme();
  }

  final ThemeRepository _repository;

  ThemeSettingsData _settings = const ThemeSettingsData(
    activeThemeId: 'alfred-light',
    defaultDarkThemeId: 'alfred-dark',
    defaultLightThemeId: 'alfred-light',
    useSystemTheme: false,
  );
  Brightness _platformBrightness = Brightness.light;
  ProfileClient? _client;
  String? _token;
  bool _initialized = false;
  bool _busy = false;
  String? _error;

  late ThemeSpec _activeSpec;
  late ThemeData _activeThemeData;

  ThemeRepository get repository => _repository;
  ThemeSettingsData get settings => _settings;
  ThemeSpec get activeSpec => _activeSpec;
  ThemeData get themeData => _activeThemeData;
  Brightness get brightness =>
      _activeSpec.variant == 'light' ? Brightness.light : Brightness.dark;
  bool get busy => _busy;
  String? get error => _error;
  bool get canSync => _client != null && _token != null;
  List<ThemeSpec> get availableThemes => _repository.availableThemes;
  List<String> get diagnostics => _activeSpec.diagnostics;

  Future<void> initialize() async {
    if (_initialized) return;
    _initialized = true;
    await _repository.loadBundledAssets();
    _rebuildActiveTheme();
    notifyListeners();
  }

  /// Binds the current Profile session (or `null` when signed out) and loads
  /// that Profile's synced theme settings and custom themes from the daemon.
  Future<void> bindSession(ProfileClient? client, String? token) async {
    if (identical(_client, client) && _token == token) return;
    _client = client;
    _token = token;
    _error = null;
    if (client == null || token == null) {
      _repository.setCustomThemes(const <ThemeSpec>[]);
      _settings = const ThemeSettingsData(
        activeThemeId: 'alfred-light',
        defaultDarkThemeId: 'alfred-dark',
        defaultLightThemeId: 'alfred-light',
        useSystemTheme: false,
      );
      _rebuildActiveTheme();
      notifyListeners();
      return;
    }
    await syncFromDaemon();
  }

  /// Re-fetches `/auth/theme` from the daemon (e.g. after `theme_changed` WS event).
  Future<void> syncFromDaemon() async {
    final client = _client;
    final token = _token;
    if (client == null || token == null) return;
    try {
      final state = await client.loadThemeState(token);
      _applyDaemonState(state);
    } catch (e) {
      _error = 'Could not load theme settings: $e';
      notifyListeners();
    }
  }

  void onPlatformBrightnessChanged(Brightness brightness) {
    if (_platformBrightness == brightness) return;
    _platformBrightness = brightness;
    if (_settings.useSystemTheme) {
      _rebuildActiveTheme();
      notifyListeners();
    }
  }

  Future<void> toggleLightDark() async {
    final targetId = brightness == Brightness.dark
        ? _settings.defaultLightThemeId
        : _settings.defaultDarkThemeId;
    await _updateSettings(
      _settings.copyWith(activeThemeId: targetId, useSystemTheme: false),
    );
  }

  Future<void> selectTheme(String themeId) async {
    final selected = _repository.getTheme(themeId);
    final isLight = selected?.variant == 'light';
    await _updateSettings(
      _settings.copyWith(
        activeThemeId: themeId,
        defaultLightThemeId: selected != null && isLight
            ? themeId
            : _settings.defaultLightThemeId,
        defaultDarkThemeId: selected != null && !isLight
            ? themeId
            : _settings.defaultDarkThemeId,
        useSystemTheme: false,
      ),
    );
  }

  Future<void> setUseSystemTheme(bool useSystem) async {
    await _updateSettings(_settings.copyWith(useSystemTheme: useSystem));
  }

  Future<void> setDefaultDarkTheme(String themeId) async {
    await _updateSettings(_settings.copyWith(defaultDarkThemeId: themeId));
  }

  Future<void> setDefaultLightTheme(String themeId) async {
    await _updateSettings(_settings.copyWith(defaultLightThemeId: themeId));
  }

  /// Parses a PiFrame or VS Code theme JSON/JSONC string, saves it to the
  /// signed-in Profile on the daemon, and applies it across all devices.
  Future<ThemeSpec> importThemeJson(
    String jsonString, {
    bool activate = true,
  }) async {
    final spec = VsCodeThemeConverter.parseAnyThemeJson(jsonString);
    await saveCustomTheme(spec, activate: activate);
    return spec;
  }

  Future<void> saveCustomTheme(ThemeSpec spec, {bool activate = true}) async {
    final client = _client;
    final token = _token;
    _busy = true;
    _error = null;
    notifyListeners();
    try {
      if (client != null && token != null) {
        final state = await client.saveCustomTheme(
          token,
          id: spec.id,
          name: spec.name,
          variant: spec.variant == 'light' ? 'light' : 'dark',
          json: spec.toJson(),
          activate: activate,
        );
        _applyDaemonState(state);
      } else {
        _repository.setCustomThemes(<ThemeSpec>[
          ..._repository.availableThemes.where(
            (t) => _repository.isCustomTheme(t.id) && t.id != spec.id,
          ),
          spec,
        ]);
        if (activate) {
          final isLight = spec.variant == 'light';
          _settings = _settings.copyWith(
            activeThemeId: spec.id,
            defaultLightThemeId: isLight
                ? spec.id
                : _settings.defaultLightThemeId,
            defaultDarkThemeId: !isLight
                ? spec.id
                : _settings.defaultDarkThemeId,
            useSystemTheme: false,
          );
        }
        _rebuildActiveTheme();
      }
    } catch (e) {
      _error = 'Could not save theme: $e';
      rethrow;
    } finally {
      _busy = false;
      notifyListeners();
    }
  }

  Future<void> deleteCustomTheme(String themeId) async {
    final client = _client;
    final token = _token;
    _busy = true;
    _error = null;
    notifyListeners();
    try {
      if (client != null && token != null) {
        final state = await client.deleteCustomTheme(token, themeId);
        _applyDaemonState(state);
      }
    } catch (e) {
      _error = 'Could not delete theme: $e';
      rethrow;
    } finally {
      _busy = false;
      notifyListeners();
    }
  }

  Future<void> _updateSettings(ThemeSettingsData next) async {
    _settings = next;
    _error = null;
    _rebuildActiveTheme();
    notifyListeners();

    final client = _client;
    final token = _token;
    if (client == null || token == null) return;
    try {
      final state = await client.saveThemeSettings(token, next);
      _applyDaemonState(state);
    } catch (e) {
      _error = 'Could not sync theme settings: $e';
      notifyListeners();
    }
  }

  void _applyDaemonState(ProfileThemeStateData state) {
    final customSpecs = state.customThemes
        .map(
          (entry) => ThemeSpec.fromJson(<String, dynamic>{
            ...entry.json,
            'id': entry.id,
            'name': entry.name,
            'variant': entry.variant,
          }),
        )
        .toList(growable: false);
    _repository.setCustomThemes(customSpecs);
    _settings = state.settings;
    _error = null;
    _rebuildActiveTheme();
    notifyListeners();
  }

  void _rebuildActiveTheme() {
    final String targetId;
    if (_settings.useSystemTheme) {
      targetId = _platformBrightness == Brightness.dark
          ? _settings.defaultDarkThemeId
          : _settings.defaultLightThemeId;
    } else {
      targetId = _settings.activeThemeId;
    }

    _activeSpec =
        _repository.getTheme(targetId) ?? _repository.getTheme('alfred-light')!;
    _activeThemeData = _activeSpec.toThemeData();
    updateSystemThemeChrome(
      _activeThemeData.scaffoldBackgroundColor,
      brightness,
    );
  }
}
