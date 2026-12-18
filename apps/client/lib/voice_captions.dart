import 'package:material_ui/material_ui.dart';

import 'voice_input.dart';

/// How many of [words] are revealed [elapsed] into a clip of [duration].
///
/// Each word takes a share of the clip in proportion to its length, so long
/// words stay up longer. The first word shows when the clip starts, the last
/// at nine tenths of it, so the caption is whole as the voice ends. A clip
/// without duration shows everything.
int revealedWordCount(List<String> words, Duration elapsed, Duration duration) {
  if (words.isEmpty) return 0;
  if (duration <= Duration.zero || elapsed >= duration) return words.length;
  final double lead = words
      .take(words.length - 1)
      .fold<double>(0, (double sum, String word) => sum + word.length + 1);
  if (lead == 0) return words.length;
  final double fraction = elapsed.inMicroseconds / duration.inMicroseconds;
  double before = 0;
  int shown = 0;
  for (final String word in words) {
    if (0.9 * before / lead > fraction) break;
    shown++;
    before += word.length + 1;
  }
  return shown;
}

/// The caption area of the Voice mode screen. While the Profile speaks it
/// shows their live caption. While Alfred answers it shows his sentences: the
/// current one large, its words revealed at the pace of the audio from the
/// moment it starts playing, and the previous one faded above it.
class VoiceCaptions extends StatefulWidget {
  const VoiceCaptions({super.key, required this.voice, this.compact = false});

  final VoiceInput voice;
  final bool compact;

  @override
  State<VoiceCaptions> createState() => _VoiceCaptionsState();
}

class _VoiceCaptionsState extends State<VoiceCaptions>
    with SingleTickerProviderStateMixin {
  late final AnimationController _clock = AnimationController(vsync: this);
  VoiceSentence? _current;
  VoiceSentence? _previous;

  @override
  void initState() {
    super.initState();
    widget.voice.addListener(_voiceChanged);
    _voiceChanged();
  }

  @override
  void didUpdateWidget(VoiceCaptions oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.voice != widget.voice) {
      oldWidget.voice.removeListener(_voiceChanged);
      widget.voice.addListener(_voiceChanged);
      _voiceChanged();
    }
  }

  @override
  void dispose() {
    widget.voice.removeListener(_voiceChanged);
    _clock.dispose();
    super.dispose();
  }

  void _voiceChanged() {
    final VoiceSentence? next = widget.voice.currentSentence;
    if (identical(next, _current)) return;
    // Sentences are new objects per clip, so a repeated index is a new reply.
    _previous = next == null ? null : _current;
    _current = next;
    if (next == null) {
      _clock.stop();
    } else {
      _clock.duration = next.duration > Duration.zero ? next.duration : null;
      if (next.duration > Duration.zero) {
        _clock.forward(from: 0);
      } else {
        _clock.value = 1;
      }
    }
    if (mounted) setState(() {});
  }

  Widget _sentence(
    BuildContext context,
    VoiceSentence sentence, {
    required bool current,
  }) {
    final TextTheme text = Theme.of(context).textTheme;
    final Color color = Theme.of(context).colorScheme.onSurface;
    final List<String> words = sentence.text.split(RegExp(r'\s+'))
      ..removeWhere((String word) => word.isEmpty);
    if (!current) {
      return Text(
        sentence.text,
        key: const ValueKey<String>('voice-caption-previous'),
        textAlign: widget.compact ? TextAlign.start : TextAlign.center,
        style: (widget.compact ? text.bodySmall : text.bodyLarge)?.copyWith(
          color: color.withValues(alpha: 0.4),
        ),
      );
    }
    return AnimatedBuilder(
      animation: _clock,
      builder: (BuildContext context, Widget? _) {
        final int shown = revealedWordCount(
          words,
          sentence.duration * _clock.value,
          sentence.duration,
        );
        // Unrevealed words keep their room, so the layout does not jump.
        return Text.rich(
          TextSpan(
            children: <InlineSpan>[
              for (int i = 0; i < words.length; i++)
                TextSpan(
                  text: i == words.length - 1 ? words[i] : '${words[i]} ',
                  style: TextStyle(
                    color: i < shown ? color : const Color(0x00000000),
                  ),
                ),
            ],
          ),
          key: const ValueKey<String>('voice-caption-current'),
          textAlign: widget.compact ? TextAlign.start : TextAlign.center,
          style: widget.compact ? text.bodyMedium : text.headlineSmall,
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final VoiceInput voice = widget.voice;
    final VoiceSentence? current = _current;
    final Widget? child;
    if (current != null) {
      final VoiceSentence? previous = _previous;
      child = Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: widget.compact
            ? CrossAxisAlignment.start
            : CrossAxisAlignment.center,
        children: <Widget>[
          if (previous != null)
            // The finished sentence slides up out of the current line's place.
            TweenAnimationBuilder<double>(
              key: ValueKey<int>(previous.index),
              tween: Tween<double>(begin: 1, end: 0),
              duration: MediaQuery.disableAnimationsOf(context)
                  ? Duration.zero
                  : const Duration(milliseconds: 240),
              curve: Curves.easeOutCubic,
              builder: (BuildContext context, double t, Widget? child) =>
                  FractionalTranslation(
                    translation: Offset(0, t),
                    child: child,
                  ),
              child: Padding(
                padding: EdgeInsets.only(bottom: widget.compact ? 2 : 12),
                child: _sentence(context, previous, current: false),
              ),
            ),
          _sentence(context, current, current: true),
        ],
      );
    } else if (voice.preview.isNotEmpty &&
        !voice.paused &&
        !voice.thinking &&
        !(voice.spokenApproval?.captureStopped ?? false)) {
      child = Text(
        voice.preview,
        key: const ValueKey<String>('voice-caption-live'),
        textAlign: widget.compact ? TextAlign.start : TextAlign.center,
        style: widget.compact
            ? Theme.of(context).textTheme.bodySmall
            : Theme.of(context).textTheme.bodyLarge,
      );
    } else {
      child = null;
    }
    if (child == null) return const SizedBox.shrink();
    return Padding(
      padding: EdgeInsets.only(top: widget.compact ? 2 : 16),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 640),
        child: child,
      ),
    );
  }
}
