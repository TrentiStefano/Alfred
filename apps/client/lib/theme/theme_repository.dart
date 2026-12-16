import 'dart:convert';

import 'package:flutter/services.dart';

import 'theme_spec.dart';

/// In-memory registry of built-in, bundled, and per-user custom [ThemeSpec]s.
class ThemeRepository {
  ThemeRepository() {
    _registerBuiltIns();
  }

  final Map<String, ThemeSpec> _bundledThemes = <String, ThemeSpec>{};
  final Map<String, ThemeSpec> _customThemes = <String, ThemeSpec>{};

  void _registerBuiltIns() {
    _bundledThemes['alfred-light'] = ThemeSpec(
      schemaVersion: 1,
      id: 'alfred-light',
      name: 'Alfred Light',
      author: 'Alfred',
      variant: 'light',
    );
    _bundledThemes['alfred-dark'] = ThemeSpec(
      schemaVersion: 1,
      id: 'alfred-dark',
      name: 'Alfred Dark',
      author: 'Alfred',
      variant: 'dark',
    );
  }

  /// Loads bundled themes from `assets/themes/*.json` (excluding `*.schema.json`).
  Future<void> loadBundledAssets([AssetBundle? bundle]) async {
    final assetBundle = bundle ?? rootBundle;
    try {
      final manifest = await AssetManifest.loadFromAssetBundle(assetBundle);
      final themeAssets =
          manifest
              .listAssets()
              .where(
                (key) =>
                    key.startsWith('assets/themes/') &&
                    key.endsWith('.json') &&
                    !key.endsWith('schema.json'),
              )
              .toList()
            ..sort();
      for (final assetPath in themeAssets) {
        try {
          final jsonStr = await assetBundle.loadString(assetPath);
          final decoded = jsonDecode(jsonStr);
          if (decoded is Map<String, dynamic>) {
            final spec = ThemeSpec.fromJson(decoded);
            _bundledThemes[spec.id] = spec;
          }
        } catch (_) {
          // Ignore malformed bundled theme asset.
        }
      }
    } catch (_) {
      // AssetManifest may be unavailable in minimal widget tests; built-ins remain.
    }
  }

  /// Replaces the per-user custom themes synced from the daemon.
  void setCustomThemes(Iterable<ThemeSpec> themes) {
    _customThemes
      ..clear()
      ..addEntries(themes.map((t) => MapEntry<String, ThemeSpec>(t.id, t)));
  }

  bool isCustomTheme(String id) => _customThemes.containsKey(id);

  Map<String, ThemeSpec> get _allRaw => <String, ThemeSpec>{
    ..._bundledThemes,
    ..._customThemes,
  };

  List<ThemeSpec> get availableThemes {
    final ids = _allRaw.keys.toList();
    final resolved = <ThemeSpec>[];
    for (final id in ids) {
      final spec = getTheme(id);
      if (spec != null) resolved.add(spec);
    }
    resolved.sort((a, b) {
      if (a.id == 'alfred-light') return -1;
      if (b.id == 'alfred-light') return 1;
      if (a.id == 'alfred-dark') return -1;
      if (b.id == 'alfred-dark') return 1;
      return a.name.toLowerCase().compareTo(b.name.toLowerCase());
    });
    return resolved;
  }

  ThemeSpec? getTheme(String id) {
    final raw = _allRaw[id];
    if (raw == null) return null;
    return _resolveTheme(raw, <String>{}, 0);
  }

  ThemeSpec _resolveTheme(ThemeSpec spec, Set<String> visited, int depth) {
    if (spec.extendsTheme == null || spec.extendsTheme!.isEmpty) {
      return spec;
    }

    if (depth >= 3) {
      spec.diagnostics.add(
        'Theme "${spec.id}" exceeded max inheritance depth (3). Aborting extends "${spec.extendsTheme}".',
      );
      return spec;
    }

    if (visited.contains(spec.id)) {
      spec.diagnostics.add(
        'Circular inheritance detected in theme "${spec.id}". Aborting extends "${spec.extendsTheme}".',
      );
      return spec;
    }

    final newVisited = Set<String>.from(visited)..add(spec.id);
    final parentRaw = _allRaw[spec.extendsTheme!];
    if (parentRaw == null) {
      spec.diagnostics.add(
        'Theme "${spec.id}" extends missing theme "${spec.extendsTheme}". Falling back to alfred-dark.',
      );
      final fallback = _allRaw['alfred-dark'] ?? _bundledThemes['alfred-dark']!;
      return fallback.merge(spec);
    }

    final resolvedParent = _resolveTheme(parentRaw, newVisited, depth + 1);
    return resolvedParent.merge(spec);
  }
}
