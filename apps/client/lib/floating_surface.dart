import 'dart:ui' show ImageFilter;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:material_ui/material_ui.dart';

/// Performance-safe floating control surface.
///
/// Uses live [BackdropFilter] blur on native Desktop, semi-opaque tinted
/// `surfaceContainerLow` without blur on Web, and a solid 100% opaque surface
/// when [MediaQuery.highContrastOf] is enabled.
class FloatingSurface extends StatelessWidget {
  const FloatingSurface({
    super.key,
    this.child,
    this.borderRadius = BorderRadius.zero,
    this.border,
    this.color,
    this.blurSigma = 16,
    this.desktopOpacity = 0.84,
    this.webOpacity = 0.92,
    this.isWeb = kIsWeb,
  });

  final Widget? child;
  final BorderRadiusGeometry borderRadius;
  final BoxBorder? border;
  final Color? color;
  final double blurSigma;
  final double desktopOpacity;
  final double webOpacity;
  final bool isWeb;

  /// The soft hairline between floating chrome and the content beneath it,
  /// drawn at full strength under high contrast.
  static Color hairline(BuildContext context) =>
      Theme.of(context).colorScheme.outlineVariant
          .withValues(alpha: MediaQuery.highContrastOf(context) ? 1 : 0.6);

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final bool highContrast = MediaQuery.highContrastOf(context);
    final Color baseColor = color ?? colors.surfaceContainerLow;
    final BoxBorder effectiveBorder =
        border ?? Border.all(color: colors.outlineVariant);

    final double alpha = highContrast
        ? 1.0
        : isWeb
        ? webOpacity
        : desktopOpacity;

    final Widget surface = DecoratedBox(
      decoration: BoxDecoration(
        color: baseColor.withValues(alpha: alpha),
        borderRadius: borderRadius == BorderRadius.zero ? null : borderRadius,
        border: effectiveBorder,
      ),
      child: child ?? const SizedBox.expand(),
    );

    if (highContrast || isWeb) {
      if (borderRadius == BorderRadius.zero) {
        return surface;
      }
      return ClipRRect(borderRadius: borderRadius, child: surface);
    }

    return ClipRRect(
      borderRadius: borderRadius,
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: blurSigma, sigmaY: blurSigma),
        child: surface,
      ),
    );
  }
}
