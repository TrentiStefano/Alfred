import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:material_ui/material_ui.dart';

import 'agent_appearance.dart';
import 'voice_captions.dart';
import 'voice_input.dart';

/// What Voice mode is doing, as the Voice mode screen shows it.
enum VoicePhase {
  listening('Listening'),
  thinking('Thinking'),
  speaking('Speaking'),
  paused('Paused');

  const VoicePhase(this.label);

  final String label;
}

/// The phase [voice] is in.
VoicePhase voicePhaseOf(VoiceInput voice) {
  if (voice.paused || voice.approvalHeld) return VoicePhase.paused;
  if (voice.speaking) return VoicePhase.speaking;
  if (voice.thinking) return VoicePhase.thinking;
  return VoicePhase.listening;
}

/// The Voice mode screen: one animated shape in the Agent's ink color, the
/// phase below it, and Mute and End. It fills whatever room it is given, so
/// it is full screen on a phone and fills the Thread area on the desktop.
class VoiceModeScreen extends StatelessWidget {
  const VoiceModeScreen({
    super.key,
    required this.voice,
    required this.agent,
    required this.onEnd,
    this.activity,
    this.outputLevel,
    this.approvals,
  });

  final VoiceInput voice;

  /// The Agent being spoken with, whose ink colors the shape.
  final AgentAppearance agent;

  /// Ends Voice mode, from End or a swipe down.
  final VoidCallback onEnd;

  /// The current-action line of a running Tool, shown while Thinking.
  final Widget? activity;

  /// The level from 0 to 1 of the reply audio being played. Without it the
  /// shape pulses on a steady curve while Speaking.
  final ValueListenable<double>? outputLevel;

  /// The Approval cards waiting in the Thread, answered by tap only. While
  /// any show, Voice mode is paused and the microphone is closed.
  final Widget? approvals;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: voice,
      builder: (BuildContext context, Widget? _) {
        final ThemeData theme = Theme.of(context);
        final VoicePhase phase = voicePhaseOf(voice);
        final Color ink = agent.ink == AgentInk.black
            ? theme.colorScheme.onSurface
            : agent.ink.color;
        final String? error = voice.error;
        return Material(
          color: theme.scaffoldBackgroundColor,
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onVerticalDragEnd: (DragEndDetails details) {
              if ((details.primaryVelocity ?? 0) > 300) onEnd();
            },
            child: SafeArea(
              child: Column(
                children: <Widget>[
                  Expanded(
                    child: Center(
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.all(24),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            // Tapping the shape while Alfred speaks interrupts him;
                            // in any other phase `interrupt` does nothing.
                            GestureDetector(
                              key: const ValueKey<String>('voice-shape-tap'),
                              behavior: HitTestBehavior.opaque,
                              onTap: voice.interrupt,
                              child: VoiceShape(
                                phase: phase,
                                color: ink,
                                inputLevel: voice.level,
                                outputLevel: outputLevel,
                              ),
                            ),
                            const SizedBox(height: 32),
                            Text(
                              phase.label,
                              key: const ValueKey<String>('voice-phase'),
                              style: theme.textTheme.titleLarge?.copyWith(
                                color: phase == VoicePhase.paused
                                    ? theme.colorScheme.onSurfaceVariant
                                    : ink,
                              ),
                            ),
                            if (phase == VoicePhase.thinking &&
                                activity != null)
                              activity!,
                            VoiceCaptions(voice: voice),
                            if (error != null)
                              Padding(
                                padding: const EdgeInsets.only(top: 16),
                                child: Text(
                                  error,
                                  textAlign: TextAlign.center,
                                  style: theme.textTheme.bodyMedium?.copyWith(
                                    color: theme.colorScheme.error,
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                    ),
                  ),
                  if (approvals != null)
                    ConstrainedBox(
                      constraints: BoxConstraints(
                        maxWidth: 640,
                        maxHeight: MediaQuery.sizeOf(context).height * 0.5,
                      ),
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.symmetric(horizontal: 16),
                        child: approvals,
                      ),
                    ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(32, 16, 32, 32),
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: <Widget>[
                        IconButton.filledTonal(
                          tooltip: voice.muted ? 'Unmute' : 'Mute',
                          iconSize: 28,
                          onPressed: voice.muted ? voice.unmute : voice.mute,
                          icon: Icon(
                            voice.muted ? Icons.mic_off : Icons.mic_none,
                          ),
                        ),
                        IconButton.filled(
                          tooltip: 'End voice mode',
                          iconSize: 28,
                          onPressed: onEnd,
                          icon: const Icon(Icons.close),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }
}

/// The shape of Voice mode. It ripples with the microphone level while
/// Listening, breathes while Thinking, pulses with the output audio level
/// while Speaking, and is still when Paused. With reduce motion on it never
/// moves: [color] and the phase label mark the phase instead.
class VoiceShape extends StatefulWidget {
  const VoiceShape({
    super.key,
    required this.phase,
    required this.color,
    required this.inputLevel,
    this.outputLevel,
  });

  final VoicePhase phase;
  final Color color;
  final ValueListenable<double> inputLevel;
  final ValueListenable<double>? outputLevel;

  /// Whether this shape is moving: not when Paused, nor with reduce motion.
  bool animatedIn(BuildContext context) =>
      phase != VoicePhase.paused && !MediaQuery.disableAnimationsOf(context);

  @override
  State<VoiceShape> createState() => _VoiceShapeState();
}

class _VoiceShapeState extends State<VoiceShape>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(seconds: 4),
  );

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _sync();
  }

  @override
  void didUpdateWidget(VoiceShape oldWidget) {
    super.didUpdateWidget(oldWidget);
    _sync();
  }

  void _sync() {
    if (widget.animatedIn(context)) {
      if (!_controller.isAnimating) _controller.repeat();
    } else {
      _controller.stop();
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  /// How far the shape swells, from 0 to 1.
  double _swell() {
    if (!widget.animatedIn(context)) return 0;
    final double wave = 0.5 - 0.5 * math.cos(_controller.value * 2 * math.pi);
    return switch (widget.phase) {
      VoicePhase.listening => widget.inputLevel.value,
      VoicePhase.speaking => widget.outputLevel?.value ?? 0.3 + 0.7 * wave,
      VoicePhase.thinking => wave,
      VoicePhase.paused => 0,
    };
  }

  @override
  Widget build(BuildContext context) {
    final Color color = switch (widget.phase) {
      VoicePhase.paused => Theme.of(context).colorScheme.outline,
      VoicePhase.thinking => widget.color.withValues(alpha: 0.6),
      _ => widget.color,
    };
    return Semantics(
      label: '${widget.phase.label} shape',
      child: ExcludeSemantics(
        child: AnimatedBuilder(
          animation: Listenable.merge(<Listenable>[
            _controller,
            widget.inputLevel,
            ?widget.outputLevel,
          ]),
          builder: (BuildContext context, Widget? _) => CustomPaint(
            key: const ValueKey<String>('voice-shape'),
            size: const Size.square(240),
            painter: _ShapePainter(color: color, swell: _swell()),
          ),
        ),
      ),
    );
  }
}

class _ShapePainter extends CustomPainter {
  const _ShapePainter({required this.color, required this.swell});

  final Color color;
  final double swell;

  @override
  void paint(Canvas canvas, Size size) {
    final Offset center = size.center(Offset.zero);
    final double base = size.width * 0.32;
    for (int ring = 3; ring >= 1; ring--) {
      canvas.drawCircle(
        center,
        base + ring * swell * size.width * 0.06,
        Paint()..color = color.withValues(alpha: 0.12 * swell.clamp(0, 1)),
      );
    }
    canvas.drawCircle(
      center,
      base * (1 + swell * 0.15),
      Paint()..color = color,
    );
  }

  @override
  bool shouldRepaint(_ShapePainter oldDelegate) =>
      oldDelegate.color != color || oldDelegate.swell != swell;
}
