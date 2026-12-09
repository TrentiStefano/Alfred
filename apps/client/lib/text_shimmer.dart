import 'package:material_ui/material_ui.dart';

/// Text with a soft highlight sweeping across it, over and over, so it reads
/// as live. Under reduced motion it stays still and renders as plain text.
class TextShimmer extends StatefulWidget {
  const TextShimmer({
    super.key,
    required this.text,
    required this.color,
    this.style,
    this.period = const Duration(seconds: 2),
  });

  final String text;

  /// The highlight's color; the rest of the text is a fainter shade of it.
  final Color color;
  final TextStyle? style;

  /// How long one sweep takes.
  final Duration period;

  @override
  State<TextShimmer> createState() => _TextShimmerState();
}

class _TextShimmerState extends State<TextShimmer>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: widget.period,
  );

  bool get _reducedMotion => MediaQuery.disableAnimationsOf(context);

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_reducedMotion) {
      _controller.stop();
    } else if (!_controller.isAnimating) {
      _controller.repeat();
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final Text text = Text(
      widget.text,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: (widget.style ?? const TextStyle()).copyWith(color: widget.color),
    );
    if (_reducedMotion) return text;
    final Color base = widget.color.withValues(alpha: 0.45);
    return AnimatedBuilder(
      animation: _controller,
      builder: (BuildContext context, Widget? child) => ShaderMask(
        // Keeps only the glyphs, painted with the sweeping gradient.
        blendMode: BlendMode.srcIn,
        shaderCallback: (Rect bounds) => LinearGradient(
          colors: <Color>[base, widget.color, base],
          stops: const <double>[0.35, 0.5, 0.65],
          // From one text width before the text to one after it.
          transform: _Slide(bounds.width * (_controller.value * 3 - 1)),
        ).createShader(bounds),
        child: child,
      ),
      child: text,
    );
  }
}

class _Slide extends GradientTransform {
  const _Slide(this.dx);

  final double dx;

  @override
  Matrix4 transform(Rect bounds, {TextDirection? textDirection}) =>
      Matrix4.translationValues(dx, 0, 0);
}
