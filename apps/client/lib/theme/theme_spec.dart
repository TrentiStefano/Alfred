import 'package:material_ui/material_ui.dart';

import 'theme_tokens.dart';

Color _deriveInputBorder(Color surface, Color borderStrong, Color textPrimary) {
  for (var step = 0; step <= 20; step++) {
    final candidate = Color.lerp(borderStrong, textPrimary, step / 20)!;
    if (alfredContrastRatio(candidate, surface) >= 3.0) return candidate;
  }
  return textPrimary;
}

Color? parseHexColor(
  dynamic hex, {
  Color? fallback,
  String? fieldName,
  List<String>? diagnostics,
}) {
  if (hex == null || hex is! String) {
    return fallback;
  }
  final clean = hex.trim();
  if (!clean.startsWith('#')) {
    diagnostics?.add(
      'Invalid color format for "$fieldName": "$hex". Expected "#RRGGBB" or "#RRGGBBAA". Using fallback.',
    );
    return fallback;
  }
  try {
    if (clean.length == 7) {
      final val = int.parse(clean.substring(1), radix: 16);
      return Color(0xFF000000 | val);
    }
    if (clean.length == 9) {
      final r = int.parse(clean.substring(1, 3), radix: 16);
      final g = int.parse(clean.substring(3, 5), radix: 16);
      final b = int.parse(clean.substring(5, 7), radix: 16);
      final a = int.parse(clean.substring(7, 9), radix: 16);
      return Color.fromARGB(a, r, g, b);
    }
    diagnostics?.add(
      'Invalid color length for "$fieldName": "$hex". Expected 7 or 9 chars. Using fallback.',
    );
    return fallback;
  } catch (e) {
    diagnostics?.add(
      'Malformed color hex for "$fieldName": "$hex" ($e). Using fallback.',
    );
    return fallback;
  }
}

/// JSON-serializable theme specification compatible with PiFrame and converted VS Code themes.
class ThemeSpec {
  ThemeSpec({
    this.schemaVersion = 1,
    required this.id,
    required this.name,
    this.author = '',
    this.version = '1.0.0',
    this.variant = 'dark',
    this.extendsTheme,
    this.rawColors = const <String, dynamic>{},
    this.rawSyntax = const <String, dynamic>{},
    this.rawTypography = const <String, dynamic>{},
    this.rawSpacing = const <String, dynamic>{},
    this.rawRadii = const <String, dynamic>{},
    this.rawElevation = const <String, dynamic>{},
    this.rawMotion = const <String, dynamic>{},
    this.rawComponents = const <String, dynamic>{},
    List<String>? diagnostics,
  }) : diagnostics = diagnostics ?? <String>[];

  factory ThemeSpec.fromJson(Map<String, dynamic> json) {
    final diagnostics = <String>[];

    const knownKeys = <String>{
      '\$schema',
      'schemaVersion',
      'id',
      'name',
      'author',
      'version',
      'variant',
      'extends',
      'colors',
      'syntax',
      'typography',
      'spacing',
      'radii',
      'elevation',
      'motion',
      'components',
    };

    for (final key in json.keys) {
      if (!knownKeys.contains(key)) {
        diagnostics.add('Unknown theme property ignored: "$key"');
      }
    }

    final schemaVer = json['schemaVersion'] is int
        ? json['schemaVersion'] as int
        : 1;
    final id = json['id'] is String ? json['id'] as String : 'unknown-theme';
    final name = json['name'] is String ? json['name'] as String : id;
    final author = json['author'] is String ? json['author'] as String : '';
    final version = json['version'] is String
        ? json['version'] as String
        : '1.0.0';
    final variant = json['variant'] == 'light' ? 'light' : 'dark';
    final extendsTheme = json['extends'] is String
        ? json['extends'] as String
        : null;

    Map<String, dynamic> toMap(dynamic val) => (val is Map<String, dynamic>)
        ? val
        : (val is Map)
        ? Map<String, dynamic>.from(val)
        : <String, dynamic>{};

    return ThemeSpec(
      schemaVersion: schemaVer,
      id: id,
      name: name,
      author: author,
      version: version,
      variant: variant,
      extendsTheme: extendsTheme,
      rawColors: toMap(json['colors']),
      rawSyntax: toMap(json['syntax']),
      rawTypography: toMap(json['typography']),
      rawSpacing: toMap(json['spacing']),
      rawRadii: toMap(json['radii']),
      rawElevation: toMap(json['elevation']),
      rawMotion: toMap(json['motion']),
      rawComponents: toMap(json['components']),
      diagnostics: diagnostics,
    );
  }

  final int schemaVersion;
  final String id;
  final String name;
  final String author;
  final String version;
  final String variant;
  final String? extendsTheme;
  final Map<String, dynamic> rawColors;
  final Map<String, dynamic> rawSyntax;
  final Map<String, dynamic> rawTypography;
  final Map<String, dynamic> rawSpacing;
  final Map<String, dynamic> rawRadii;
  final Map<String, dynamic> rawElevation;
  final Map<String, dynamic> rawMotion;
  final Map<String, dynamic> rawComponents;
  final List<String> diagnostics;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'schemaVersion': schemaVersion,
    'id': id,
    'name': name,
    if (author.isNotEmpty) 'author': author,
    'version': version,
    'variant': variant,
    if (extendsTheme != null) 'extends': extendsTheme,
    'colors': rawColors,
    'syntax': rawSyntax,
    'typography': rawTypography,
    'spacing': rawSpacing,
    'radii': rawRadii,
    'elevation': rawElevation,
    'motion': rawMotion,
    'components': rawComponents,
  };

  ThemeSpec merge(ThemeSpec child) {
    return ThemeSpec(
      schemaVersion: child.schemaVersion,
      id: child.id,
      name: child.name,
      author: child.author.isNotEmpty ? child.author : author,
      version: child.version,
      variant: child.variant,
      extendsTheme: child.extendsTheme,
      rawColors: <String, dynamic>{...rawColors, ...child.rawColors},
      rawSyntax: <String, dynamic>{...rawSyntax, ...child.rawSyntax},
      rawTypography: <String, dynamic>{
        ...rawTypography,
        ...child.rawTypography,
      },
      rawSpacing: <String, dynamic>{...rawSpacing, ...child.rawSpacing},
      rawRadii: <String, dynamic>{...rawRadii, ...child.rawRadii},
      rawElevation: <String, dynamic>{...rawElevation, ...child.rawElevation},
      rawMotion: <String, dynamic>{...rawMotion, ...child.rawMotion},
      rawComponents: <String, dynamic>{
        ...rawComponents,
        ...child.rawComponents,
      },
      diagnostics: <String>[...diagnostics, ...child.diagnostics],
    );
  }

  ThemeSpec copyWith({
    int? schemaVersion,
    String? id,
    String? name,
    String? author,
    String? version,
    String? variant,
    String? extendsTheme,
    Map<String, dynamic>? rawColors,
    Map<String, dynamic>? rawSyntax,
    Map<String, dynamic>? rawTypography,
    Map<String, dynamic>? rawSpacing,
    Map<String, dynamic>? rawRadii,
    Map<String, dynamic>? rawElevation,
    Map<String, dynamic>? rawMotion,
    Map<String, dynamic>? rawComponents,
    List<String>? diagnostics,
  }) {
    return ThemeSpec(
      schemaVersion: schemaVersion ?? this.schemaVersion,
      id: id ?? this.id,
      name: name ?? this.name,
      author: author ?? this.author,
      version: version ?? this.version,
      variant: variant ?? this.variant,
      extendsTheme: extendsTheme ?? this.extendsTheme,
      rawColors: rawColors ?? this.rawColors,
      rawSyntax: rawSyntax ?? this.rawSyntax,
      rawTypography: rawTypography ?? this.rawTypography,
      rawSpacing: rawSpacing ?? this.rawSpacing,
      rawRadii: rawRadii ?? this.rawRadii,
      rawElevation: rawElevation ?? this.rawElevation,
      rawMotion: rawMotion ?? this.rawMotion,
      rawComponents: rawComponents ?? this.rawComponents,
      diagnostics: diagnostics ?? List<String>.from(this.diagnostics),
    );
  }

  AlfredTokens toTokens() {
    final base = variant == 'light' ? AlfredTokens.light : AlfredTokens.dark;
    final diags = List<String>.from(diagnostics);

    Color c(String key, Color fallback) {
      if (!rawColors.containsKey(key)) return fallback;
      return parseHexColor(
            rawColors[key],
            fallback: fallback,
            fieldName: 'colors.$key',
            diagnostics: diags,
          ) ??
          fallback;
    }

    Color s(String key, Color fallback) {
      if (!rawSyntax.containsKey(key)) return fallback;
      return parseHexColor(
            rawSyntax[key],
            fallback: fallback,
            fieldName: 'syntax.$key',
            diagnostics: diags,
          ) ??
          fallback;
    }

    double r(String key, double fallback) {
      final val = rawRadii[key];
      if (val is num) return val.toDouble();
      return fallback;
    }

    String t(String key, String fallback) {
      final val = rawTypography[key];
      if (val is String && val.isNotEmpty) return val;
      return fallback;
    }

    Duration m(String key, Duration fallback) {
      final val = rawMotion[key];
      if (val is num) {
        return Duration(milliseconds: val.toInt().clamp(0, 300));
      }
      return fallback;
    }

    final surfaceColor = c('surface', base.surface);
    final borderStrongColor = c('borderStrong', base.borderStrong);
    final textPrimaryColor = c('textPrimary', base.textPrimary);
    final derivedInputBorder = _deriveInputBorder(
      surfaceColor,
      borderStrongColor,
      textPrimaryColor,
    );

    return AlfredTokens(
      background: c('background', base.background),
      surface: surfaceColor,
      surfaceElevated: c('surfaceElevated', base.surfaceElevated),
      overlay: c('overlay', base.overlay),
      border: c('border', base.border),
      borderStrong: borderStrongColor,
      textPrimary: textPrimaryColor,
      textSecondary: c('textSecondary', base.textSecondary),
      textMuted: c('textMuted', base.textMuted),
      accent: c('accent', base.accent),
      accentContrast: c('accentContrast', base.accentContrast),
      focusRing: c('focusRing', base.focusRing),
      inputBorder: c('inputBorder', derivedInputBorder),
      success: c('success', base.success),
      warning: c('warning', base.warning),
      danger: c('danger', base.danger),
      info: c('info', base.info),
      agentWorking: c('agentWorking', base.agentWorking),
      agentRetrying: c('agentRetrying', base.agentRetrying),
      agentCompacting: c('agentCompacting', base.agentCompacting),
      agentSettled: c('agentSettled', base.agentSettled),
      agentAwaitingUser: c('agentAwaitingUser', base.agentAwaitingUser),
      agentError: c('agentError', base.agentError),
      userBubble: c('userBubble', base.userBubble),
      thinking: c('thinking', base.thinking),
      diffAddedBg: c('diffAddedBg', base.diffAddedBg),
      diffAddedFg: c('diffAddedFg', base.diffAddedFg),
      diffRemovedBg: c('diffRemovedBg', base.diffRemovedBg),
      diffRemovedFg: c('diffRemovedFg', base.diffRemovedFg),
      diffContextFg: c('diffContextFg', base.diffContextFg),
      syntaxKeyword: s('keyword', base.syntaxKeyword),
      syntaxString: s('string', base.syntaxString),
      syntaxNumber: s('number', base.syntaxNumber),
      syntaxComment: s('comment', base.syntaxComment),
      syntaxFunction: s('function', base.syntaxFunction),
      syntaxType: s('type', base.syntaxType),
      syntaxVariable: s('variable', base.syntaxVariable),
      syntaxOperator: s('operator', base.syntaxOperator),
      syntaxPunctuation: s('punctuation', base.syntaxPunctuation),
      syntaxInvalid: s('invalid', base.syntaxInvalid),
      radiusSm: r('sm', base.radiusSm),
      radiusMd: r('md', base.radiusMd),
      radiusLg: r('lg', base.radiusLg),
      radiusPill: r('pill', base.radiusPill),
      uiFontFamily: t('uiFontFamily', base.uiFontFamily),
      monoFontFamily: t('monoFontFamily', base.monoFontFamily),
      headingFontFamily: t('headingFontFamily', base.headingFontFamily),
      chassis: c('chassis', base.chassis),
      displaySurface: c('displaySurface', base.displaySurface),
      displayText: c('displayText', base.displayText),
      signalWarning: c('signalWarning', base.signalWarning),
      signalDanger: c('signalDanger', base.signalDanger),
      pressDuration: m('fast', base.pressDuration),
      panelDuration: m('normal', base.panelDuration),
    );
  }

  ThemeData toThemeData() {
    final tokens = toTokens();
    final isDark = variant != 'light';
    final brightness = isDark ? Brightness.dark : Brightness.light;
    final colors =
        ColorScheme.fromSeed(
          seedColor: tokens.accent,
          brightness: brightness,
        ).copyWith(
          primary: tokens.accent,
          onPrimary: tokens.accentContrast,
          primaryContainer: Color.lerp(
            tokens.surfaceElevated,
            tokens.accent,
            0.22,
          ),
          onPrimaryContainer: tokens.textPrimary,
          secondary: tokens.accent,
          onSecondary: tokens.accentContrast,
          secondaryContainer: tokens.userBubble,
          onSecondaryContainer: tokens.textPrimary,
          error: tokens.danger,
          onError: tokens.accentContrast,
          surface: tokens.background,
          surfaceContainerLow: tokens.surface,
          surfaceContainerHighest: tokens.surfaceElevated,
          onSurface: tokens.textPrimary,
          onSurfaceVariant: tokens.textSecondary,
          outline: tokens.borderStrong,
          outlineVariant: tokens.border,
        );

    const double cardRadius = 16;
    const double dialogRadius = 24;
    const double controlRadius = 12;
    const double capsuleRadius = 999;

    final RoundedRectangleBorder buttonShape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(controlRadius),
    );
    final OutlineInputBorder inputBorder = OutlineInputBorder(
      borderRadius: BorderRadius.circular(controlRadius),
      borderSide: BorderSide(color: colors.outline),
    );

    return ThemeData(
      useMaterial3: true,
      brightness: brightness,
      colorScheme: colors,
      fontFamily: 'Inter',
      scaffoldBackgroundColor: tokens.background,
      appBarTheme: AppBarThemeData(
        backgroundColor: tokens.surface,
        foregroundColor: tokens.textPrimary,
        centerTitle: false,
        toolbarHeight: 49,
        scrolledUnderElevation: 0,
        shape: Border(bottom: BorderSide(color: tokens.border)),
        titleTextStyle: TextStyle(
          color: tokens.textPrimary,
          fontFamily: 'Inter',
          fontSize: 15,
          fontWeight: FontWeight.w600,
        ),
      ),
      cardTheme: CardThemeData(
        color: tokens.surfaceElevated,
        margin: EdgeInsets.zero,
        elevation: 0,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(cardRadius),
          side: BorderSide(color: tokens.border),
        ),
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: tokens.surfaceElevated,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(dialogRadius),
        ),
      ),
      bottomSheetTheme: BottomSheetThemeData(
        backgroundColor: tokens.surfaceElevated,
        shape: const RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(
            top: Radius.circular(dialogRadius),
          ),
        ),
      ),
      popupMenuTheme: PopupMenuThemeData(
        color: tokens.surfaceElevated,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(cardRadius),
          side: BorderSide(color: tokens.border),
        ),
      ),
      chipTheme: ChipThemeData(
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(capsuleRadius),
        ),
      ),
      dividerTheme: DividerThemeData(color: tokens.border, thickness: 1),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(shape: buttonShape),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(shape: buttonShape),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(shape: buttonShape),
      ),
      iconButtonTheme: IconButtonThemeData(
        style: IconButton.styleFrom(shape: buttonShape),
      ),
      inputDecorationTheme: InputDecorationThemeData(
        filled: true,
        fillColor: tokens.surfaceElevated,
        border: inputBorder,
        enabledBorder: inputBorder,
        focusedBorder: inputBorder.copyWith(
          borderSide: BorderSide(color: tokens.accent, width: 2),
        ),
        contentPadding: const EdgeInsets.symmetric(
          horizontal: 12,
          vertical: 12,
        ),
      ),
      extensions: <ThemeExtension<dynamic>>[tokens],
    );
  }
}
