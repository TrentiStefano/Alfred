import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

/// Design tokens for Alfred's custom theme system (ported from PiFrame's `FrameTokens`).
class AlfredTokens extends ThemeExtension<AlfredTokens> {
  const AlfredTokens({
    required this.background,
    required this.surface,
    required this.surfaceElevated,
    required this.overlay,
    required this.border,
    required this.borderStrong,
    required this.textPrimary,
    required this.textSecondary,
    required this.textMuted,
    required this.accent,
    required this.accentContrast,
    required this.focusRing,
    Color? inputBorder,
    required this.success,
    required this.warning,
    required this.danger,
    required this.info,
    required this.agentWorking,
    required this.agentRetrying,
    required this.agentCompacting,
    required this.agentSettled,
    required this.agentAwaitingUser,
    required this.agentError,
    required this.userBubble,
    required this.thinking,
    required this.diffAddedBg,
    required this.diffAddedFg,
    required this.diffRemovedBg,
    required this.diffRemovedFg,
    required this.diffContextFg,
    required this.syntaxKeyword,
    required this.syntaxString,
    required this.syntaxNumber,
    required this.syntaxComment,
    required this.syntaxFunction,
    required this.syntaxType,
    required this.syntaxVariable,
    required this.syntaxOperator,
    required this.syntaxPunctuation,
    required this.syntaxInvalid,
    this.radiusSm = 6.0,
    this.radiusMd = 10.0,
    this.radiusLg = 14.0,
    this.radiusPill = 999.0,
    this.uiFontFamily = 'Inter',
    this.monoFontFamily = 'SourceCodePro',
    this.headingFontFamily = 'Inter',
    required this.chassis,
    required this.displaySurface,
    required this.displayText,
    required this.signalWarning,
    required this.signalDanger,
    this.pressDuration = const Duration(milliseconds: 120),
    this.panelDuration = const Duration(milliseconds: 240),
    this.enterCurve = Curves.easeOutCubic,
    this.panelCurve = Curves.easeOutCubic,
  }) : inputBorder = inputBorder ?? borderStrong;

  final Color background;
  final Color surface;
  final Color surfaceElevated;
  final Color overlay;
  final Color border;
  final Color borderStrong;
  final Color textPrimary;
  final Color textSecondary;
  final Color textMuted;
  final Color accent;
  final Color accentContrast;
  final Color focusRing;
  final Color inputBorder;
  final Color success;
  final Color warning;
  final Color danger;
  final Color info;
  final Color agentWorking;
  final Color agentRetrying;
  final Color agentCompacting;
  final Color agentSettled;
  final Color agentAwaitingUser;
  final Color agentError;
  final Color userBubble;
  final Color thinking;

  final Color diffAddedBg;
  final Color diffAddedFg;
  final Color diffRemovedBg;
  final Color diffRemovedFg;
  final Color diffContextFg;

  final Color syntaxKeyword;
  final Color syntaxString;
  final Color syntaxNumber;
  final Color syntaxComment;
  final Color syntaxFunction;
  final Color syntaxType;
  final Color syntaxVariable;
  final Color syntaxOperator;
  final Color syntaxPunctuation;
  final Color syntaxInvalid;

  final double radiusSm;
  final double radiusMd;
  final double radiusLg;
  final double radiusPill;

  final String uiFontFamily;
  final String monoFontFamily;
  final String headingFontFamily;

  final Color chassis;
  final Color displaySurface;
  final Color displayText;
  final Color signalWarning;
  final Color signalDanger;
  final Duration pressDuration;
  final Duration panelDuration;
  final Curve enterCurve;
  final Curve panelCurve;

  static const AlfredTokens light = AlfredTokens(
    background: Color(0xfff1f3f7),
    surface: Color(0xffe6e9f0),
    surfaceElevated: Color(0xffffffff),
    overlay: Color(0xb3dce0e8),
    border: Color(0xffd3dae4),
    borderStrong: Color(0xff7d8aa0),
    textPrimary: Color(0xff0f172a),
    textSecondary: Color(0xff3d4a5c),
    textMuted: Color(0xff64748b),
    accent: Color(0xff24638a),
    accentContrast: Color(0xffffffff),
    focusRing: Color(0xff24638a),
    inputBorder: Color(0xff7d8aa0),
    success: Color(0xff15803d),
    warning: Color(0xffb45309),
    danger: Color(0xffb91c1c),
    info: Color(0xff24638a),
    agentWorking: Color(0xff15803d),
    agentRetrying: Color(0xffb45309),
    agentCompacting: Color(0xff24638a),
    agentSettled: Color(0xff15803d),
    agentAwaitingUser: Color(0xffb45309),
    agentError: Color(0xffb91c1c),
    userBubble: Color(0xffd6e1ef),
    thinking: Color(0xff3d4a5c),
    diffAddedBg: Color(0x2640a02b),
    diffAddedFg: Color(0xff0f172a),
    diffRemovedBg: Color(0x26d20f39),
    diffRemovedFg: Color(0xff0f172a),
    diffContextFg: Color(0xff3d4a5c),
    syntaxKeyword: Color(0xff8839ef),
    syntaxString: Color(0xff40a02b),
    syntaxNumber: Color(0xfffe640b),
    syntaxComment: Color(0xff6c6f85),
    syntaxFunction: Color(0xff1e66f5),
    syntaxType: Color(0xffdf8e1d),
    syntaxVariable: Color(0xff0f172a),
    syntaxOperator: Color(0xff04a5e5),
    syntaxPunctuation: Color(0xff3d4a5c),
    syntaxInvalid: Color(0xffd20f39),
    chassis: Color(0xffe6e9f0),
    displaySurface: Color(0xffffffff),
    displayText: Color(0xff0f172a),
    signalWarning: Color(0xffb45309),
    signalDanger: Color(0xffb91c1c),
  );

  static const AlfredTokens dark = AlfredTokens(
    background: Color(0xff161c27),
    surface: Color(0xff1c2432),
    surfaceElevated: Color(0xff242e40),
    overlay: Color(0xb3232634),
    border: Color(0xff2e3c53),
    borderStrong: Color(0xff627699),
    textPrimary: Color(0xfff1f5f9),
    textSecondary: Color(0xffa3b2c5),
    textMuted: Color(0xff7d8aa0),
    accent: Color(0xff5f9fc5),
    accentContrast: Color(0xff0b1118),
    focusRing: Color(0xff5f9fc5),
    inputBorder: Color(0xff627699),
    success: Color(0xff4ade80),
    warning: Color(0xfffbbf24),
    danger: Color(0xfff87171),
    info: Color(0xff5f9fc5),
    agentWorking: Color(0xff4ade80),
    agentRetrying: Color(0xfffbbf24),
    agentCompacting: Color(0xff5f9fc5),
    agentSettled: Color(0xff4ade80),
    agentAwaitingUser: Color(0xfffbbf24),
    agentError: Color(0xfff87171),
    userBubble: Color(0xff283a4f),
    thinking: Color(0xffa3b2c5),
    diffAddedBg: Color(0x26a6d189),
    diffAddedFg: Color(0xfff1f5f9),
    diffRemovedBg: Color(0x26e78284),
    diffRemovedFg: Color(0xfff1f5f9),
    diffContextFg: Color(0xffa3b2c5),
    syntaxKeyword: Color(0xffcba6f7),
    syntaxString: Color(0xffa6e3a1),
    syntaxNumber: Color(0xfffab387),
    syntaxComment: Color(0xff9399b2),
    syntaxFunction: Color(0xff89b4fa),
    syntaxType: Color(0xfff9e2af),
    syntaxVariable: Color(0xfff1f5f9),
    syntaxOperator: Color(0xff89dceb),
    syntaxPunctuation: Color(0xffa3b2c5),
    syntaxInvalid: Color(0xfff38ba8),
    chassis: Color(0xff1c2432),
    displaySurface: Color(0xff242e40),
    displayText: Color(0xfff1f5f9),
    signalWarning: Color(0xfffbbf24),
    signalDanger: Color(0xfff87171),
  );

  @override
  AlfredTokens copyWith({
    Color? background,
    Color? surface,
    Color? surfaceElevated,
    Color? overlay,
    Color? border,
    Color? borderStrong,
    Color? textPrimary,
    Color? textSecondary,
    Color? textMuted,
    Color? accent,
    Color? accentContrast,
    Color? focusRing,
    Color? inputBorder,
    Color? success,
    Color? warning,
    Color? danger,
    Color? info,
    Color? agentWorking,
    Color? agentRetrying,
    Color? agentCompacting,
    Color? agentSettled,
    Color? agentAwaitingUser,
    Color? agentError,
    Color? userBubble,
    Color? thinking,
    Color? diffAddedBg,
    Color? diffAddedFg,
    Color? diffRemovedBg,
    Color? diffRemovedFg,
    Color? diffContextFg,
    Color? syntaxKeyword,
    Color? syntaxString,
    Color? syntaxNumber,
    Color? syntaxComment,
    Color? syntaxFunction,
    Color? syntaxType,
    Color? syntaxVariable,
    Color? syntaxOperator,
    Color? syntaxPunctuation,
    Color? syntaxInvalid,
    double? radiusSm,
    double? radiusMd,
    double? radiusLg,
    double? radiusPill,
    String? uiFontFamily,
    String? monoFontFamily,
    String? headingFontFamily,
    Color? chassis,
    Color? displaySurface,
    Color? displayText,
    Color? signalWarning,
    Color? signalDanger,
    Duration? pressDuration,
    Duration? panelDuration,
    Curve? enterCurve,
    Curve? panelCurve,
  }) {
    return AlfredTokens(
      background: background ?? this.background,
      surface: surface ?? this.surface,
      surfaceElevated: surfaceElevated ?? this.surfaceElevated,
      overlay: overlay ?? this.overlay,
      border: border ?? this.border,
      borderStrong: borderStrong ?? this.borderStrong,
      textPrimary: textPrimary ?? this.textPrimary,
      textSecondary: textSecondary ?? this.textSecondary,
      textMuted: textMuted ?? this.textMuted,
      accent: accent ?? this.accent,
      accentContrast: accentContrast ?? this.accentContrast,
      focusRing: focusRing ?? this.focusRing,
      inputBorder: inputBorder ?? this.inputBorder,
      success: success ?? this.success,
      warning: warning ?? this.warning,
      danger: danger ?? this.danger,
      info: info ?? this.info,
      agentWorking: agentWorking ?? this.agentWorking,
      agentRetrying: agentRetrying ?? this.agentRetrying,
      agentCompacting: agentCompacting ?? this.agentCompacting,
      agentSettled: agentSettled ?? this.agentSettled,
      agentAwaitingUser: agentAwaitingUser ?? this.agentAwaitingUser,
      agentError: agentError ?? this.agentError,
      userBubble: userBubble ?? this.userBubble,
      thinking: thinking ?? this.thinking,
      diffAddedBg: diffAddedBg ?? this.diffAddedBg,
      diffAddedFg: diffAddedFg ?? this.diffAddedFg,
      diffRemovedBg: diffRemovedBg ?? this.diffRemovedBg,
      diffRemovedFg: diffRemovedFg ?? this.diffRemovedFg,
      diffContextFg: diffContextFg ?? this.diffContextFg,
      syntaxKeyword: syntaxKeyword ?? this.syntaxKeyword,
      syntaxString: syntaxString ?? this.syntaxString,
      syntaxNumber: syntaxNumber ?? this.syntaxNumber,
      syntaxComment: syntaxComment ?? this.syntaxComment,
      syntaxFunction: syntaxFunction ?? this.syntaxFunction,
      syntaxType: syntaxType ?? this.syntaxType,
      syntaxVariable: syntaxVariable ?? this.syntaxVariable,
      syntaxOperator: syntaxOperator ?? this.syntaxOperator,
      syntaxPunctuation: syntaxPunctuation ?? this.syntaxPunctuation,
      syntaxInvalid: syntaxInvalid ?? this.syntaxInvalid,
      radiusSm: radiusSm ?? this.radiusSm,
      radiusMd: radiusMd ?? this.radiusMd,
      radiusLg: radiusLg ?? this.radiusLg,
      radiusPill: radiusPill ?? this.radiusPill,
      uiFontFamily: uiFontFamily ?? this.uiFontFamily,
      monoFontFamily: monoFontFamily ?? this.monoFontFamily,
      headingFontFamily: headingFontFamily ?? this.headingFontFamily,
      chassis: chassis ?? this.chassis,
      displaySurface: displaySurface ?? this.displaySurface,
      displayText: displayText ?? this.displayText,
      signalWarning: signalWarning ?? this.signalWarning,
      signalDanger: signalDanger ?? this.signalDanger,
      pressDuration: pressDuration ?? this.pressDuration,
      panelDuration: panelDuration ?? this.panelDuration,
      enterCurve: enterCurve ?? this.enterCurve,
      panelCurve: panelCurve ?? this.panelCurve,
    );
  }

  @override
  AlfredTokens lerp(ThemeExtension<AlfredTokens>? other, double t) {
    if (other is! AlfredTokens) return this;
    return AlfredTokens(
      background: Color.lerp(background, other.background, t)!,
      surface: Color.lerp(surface, other.surface, t)!,
      surfaceElevated: Color.lerp(surfaceElevated, other.surfaceElevated, t)!,
      overlay: Color.lerp(overlay, other.overlay, t)!,
      border: Color.lerp(border, other.border, t)!,
      borderStrong: Color.lerp(borderStrong, other.borderStrong, t)!,
      textPrimary: Color.lerp(textPrimary, other.textPrimary, t)!,
      textSecondary: Color.lerp(textSecondary, other.textSecondary, t)!,
      textMuted: Color.lerp(textMuted, other.textMuted, t)!,
      accent: Color.lerp(accent, other.accent, t)!,
      accentContrast: Color.lerp(accentContrast, other.accentContrast, t)!,
      focusRing: Color.lerp(focusRing, other.focusRing, t)!,
      inputBorder: Color.lerp(inputBorder, other.inputBorder, t)!,
      success: Color.lerp(success, other.success, t)!,
      warning: Color.lerp(warning, other.warning, t)!,
      danger: Color.lerp(danger, other.danger, t)!,
      info: Color.lerp(info, other.info, t)!,
      agentWorking: Color.lerp(agentWorking, other.agentWorking, t)!,
      agentRetrying: Color.lerp(agentRetrying, other.agentRetrying, t)!,
      agentCompacting: Color.lerp(agentCompacting, other.agentCompacting, t)!,
      agentSettled: Color.lerp(agentSettled, other.agentSettled, t)!,
      agentAwaitingUser: Color.lerp(
        agentAwaitingUser,
        other.agentAwaitingUser,
        t,
      )!,
      agentError: Color.lerp(agentError, other.agentError, t)!,
      userBubble: Color.lerp(userBubble, other.userBubble, t)!,
      thinking: Color.lerp(thinking, other.thinking, t)!,
      diffAddedBg: Color.lerp(diffAddedBg, other.diffAddedBg, t)!,
      diffAddedFg: Color.lerp(diffAddedFg, other.diffAddedFg, t)!,
      diffRemovedBg: Color.lerp(diffRemovedBg, other.diffRemovedBg, t)!,
      diffRemovedFg: Color.lerp(diffRemovedFg, other.diffRemovedFg, t)!,
      diffContextFg: Color.lerp(diffContextFg, other.diffContextFg, t)!,
      syntaxKeyword: Color.lerp(syntaxKeyword, other.syntaxKeyword, t)!,
      syntaxString: Color.lerp(syntaxString, other.syntaxString, t)!,
      syntaxNumber: Color.lerp(syntaxNumber, other.syntaxNumber, t)!,
      syntaxComment: Color.lerp(syntaxComment, other.syntaxComment, t)!,
      syntaxFunction: Color.lerp(syntaxFunction, other.syntaxFunction, t)!,
      syntaxType: Color.lerp(syntaxType, other.syntaxType, t)!,
      syntaxVariable: Color.lerp(syntaxVariable, other.syntaxVariable, t)!,
      syntaxOperator: Color.lerp(syntaxOperator, other.syntaxOperator, t)!,
      syntaxPunctuation: Color.lerp(
        syntaxPunctuation,
        other.syntaxPunctuation,
        t,
      )!,
      syntaxInvalid: Color.lerp(syntaxInvalid, other.syntaxInvalid, t)!,
      radiusSm: radiusSm + (other.radiusSm - radiusSm) * t,
      radiusMd: radiusMd + (other.radiusMd - radiusMd) * t,
      radiusLg: radiusLg + (other.radiusLg - radiusLg) * t,
      radiusPill: radiusPill + (other.radiusPill - radiusPill) * t,
      uiFontFamily: t < 0.5 ? uiFontFamily : other.uiFontFamily,
      monoFontFamily: t < 0.5 ? monoFontFamily : other.monoFontFamily,
      headingFontFamily: t < 0.5 ? headingFontFamily : other.headingFontFamily,
      chassis: Color.lerp(chassis, other.chassis, t)!,
      displaySurface: Color.lerp(displaySurface, other.displaySurface, t)!,
      displayText: Color.lerp(displayText, other.displayText, t)!,
      signalWarning: Color.lerp(signalWarning, other.signalWarning, t)!,
      signalDanger: Color.lerp(signalDanger, other.signalDanger, t)!,
      pressDuration: t < 0.5 ? pressDuration : other.pressDuration,
      panelDuration: t < 0.5 ? panelDuration : other.panelDuration,
      enterCurve: t < 0.5 ? enterCurve : other.enterCurve,
      panelCurve: t < 0.5 ? panelCurve : other.panelCurve,
    );
  }
}

/// WCAG relative contrast ratio between two opaque colors (1.0 to 21.0).
double alfredContrastRatio(Color a, Color b) {
  final la = a.computeLuminance();
  final lb = b.computeLuminance();
  final hi = math.max(la, lb);
  final lo = math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

extension AlfredTokensExtension on BuildContext {
  AlfredTokens get tokens =>
      Theme.of(this).extension<AlfredTokens>() ?? AlfredTokens.light;
}
