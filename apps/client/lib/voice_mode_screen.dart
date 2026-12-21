import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:material_ui/material_ui.dart';

import 'a2ui/a2ui_surface_view.dart';
import 'agent_appearance.dart';
import 'floating_surface.dart';
import 'theme/theme_tokens.dart';
import 'voice_captions.dart';
import 'voice_input.dart';
import 'voice_surface_view.dart';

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

/// A live A2UI Surface available inside [VoiceModeScreen], ordered most
/// recent first.
class VoiceSurfaceEntry {
  const VoiceSurfaceEntry({
    required this.id,
    required this.title,
    required this.controller,
    this.onAction,
  });

  final String id;
  final String title;
  final A2uiSurfaceController controller;
  final void Function(String actionName, Map<String, Object?> dataModel)?
  onAction;
}

/// The Voice mode screen: one animated shape in the Agent's ink color, the
/// phase below it, and Mute and End. When live Surfaces are active in the
/// Thread, it docks the orb, phase, captions, and controls into a compact strip
/// below an interactive Surface viewport. It fills whatever room it is given,
/// so it is full screen on a phone and fills the Thread area on the desktop.
class VoiceModeScreen extends StatefulWidget {
  const VoiceModeScreen({
    super.key,
    required this.voice,
    required this.agent,
    required this.onEnd,
    this.activity,
    this.approvals,
    this.surfaces = const <VoiceSurfaceEntry>[],
  });

  final VoiceInput voice;

  /// The Agent being spoken with, whose ink colors the shape.
  final AgentAppearance agent;

  /// Ends Voice mode, from End or a swipe down.
  final VoidCallback onEnd;

  /// The current-action line of a running Tool, shown while Thinking.
  final Widget? activity;

  /// The Approval cards waiting in the Thread, answered by tap only. While
  /// any show, Voice mode is paused and the microphone is closed.
  final Widget? approvals;

  /// Recent live A2UI Surfaces in the active Thread (newest first).
  final List<VoiceSurfaceEntry> surfaces;

  @override
  State<VoiceModeScreen> createState() => _VoiceModeScreenState();
}

class _VoiceModeScreenState extends State<VoiceModeScreen> {
  String? _selectedSurfaceId;
  bool _surfaceDismissed = false;
  Set<String> _knownSurfaceIds = <String>{};
  List<A2uiSurfaceController> _watched = <A2uiSurfaceController>[];

  @override
  void initState() {
    super.initState();
    _watchControllers();
    _knownSurfaceIds = <String>{
      for (final VoiceSurfaceEntry entry in widget.surfaces) entry.id,
    };
    if (widget.surfaces.isNotEmpty) {
      _selectedSurfaceId = widget.surfaces.first.id;
    }
  }

  @override
  void didUpdateWidget(VoiceModeScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    final Set<String> currentIds = <String>{
      for (final VoiceSurfaceEntry entry in widget.surfaces) entry.id,
    };
    final List<String> addedIds = <String>[
      for (final VoiceSurfaceEntry entry in widget.surfaces)
        if (!_knownSurfaceIds.contains(entry.id)) entry.id,
    ];
    if (addedIds.isNotEmpty) {
      // A brand-new Surface (new surfaceId) opens automatically, while
      // ui_update deltas on an already-dismissed Surface keep it hidden.
      _selectedSurfaceId = addedIds.first;
      _surfaceDismissed = false;
    } else if (currentIds.isEmpty) {
      _selectedSurfaceId = null;
      _surfaceDismissed = false;
    } else if (_selectedSurfaceId == null ||
        !currentIds.contains(_selectedSurfaceId)) {
      _selectedSurfaceId = widget.surfaces.first.id;
    }
    _knownSurfaceIds = currentIds;
    _watchControllers();
  }

  @override
  void dispose() {
    for (final A2uiSurfaceController controller in _watched) {
      controller.removeListener(_scheduleReport);
    }
    super.dispose();
  }

  /// Reports again whenever a docked Surface changes its tab, sort, filter or
  /// selection on this device.
  void _watchControllers() {
    for (final A2uiSurfaceController controller in _watched) {
      controller.removeListener(_scheduleReport);
    }
    _watched = <A2uiSurfaceController>[
      for (final VoiceSurfaceEntry entry in widget.surfaces) entry.controller,
    ];
    for (final A2uiSurfaceController controller in _watched) {
      controller.addListener(_scheduleReport);
    }
  }

  void _scheduleReport() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _reportVisibleSurface();
    });
  }

  /// Tells a realtime call what this device shows, so "the second one" means
  /// what is on this screen. Dismissed or absent Surfaces report none.
  void _reportVisibleSurface() {
    final VoiceSurfaceEntry? active = _activeSurface();
    final Map<String, Object?>? shown = active == null || _surfaceDismissed
        ? null
        : isLocalSurfaceId(active.id)
        ? localSurfaceView(active.id)
        : buildVoiceSurfaceView(active.controller);
    widget.voice.reportSurfaceView(shown);
  }

  VoiceSurfaceEntry? _activeSurface() {
    if (widget.surfaces.isEmpty) return null;
    final String? selected = _selectedSurfaceId;
    if (selected != null) {
      for (final VoiceSurfaceEntry entry in widget.surfaces) {
        if (entry.id == selected) return entry;
      }
    }
    return widget.surfaces.first;
  }

  Color _inkColor(ThemeData theme) => widget.agent.ink == AgentInk.black
      ? theme.colorScheme.onSurface
      : widget.agent.ink.color;

  @override
  Widget build(BuildContext context) {
    _scheduleReport();
    final ThemeData theme = Theme.of(context);
    final VoiceSurfaceEntry? activeSurface = _activeSurface();
    final bool showDockedSurface = activeSurface != null && !_surfaceDismissed;
    final double keyboardInset = MediaQuery.viewInsetsOf(context).bottom;

    return Material(
      color: theme.scaffoldBackgroundColor,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onVerticalDragEnd: (DragEndDetails details) {
          if ((details.primaryVelocity ?? 0) > 300) widget.onEnd();
        },
        child: Padding(
          padding: EdgeInsets.only(bottom: keyboardInset),
          child: SafeArea(
            child: showDockedSurface
                ? _buildDockedLayout(context, theme, activeSurface)
                : _buildCenteredLayout(context, theme, activeSurface),
          ),
        ),
      ),
    );
  }

  Widget _buildCenteredLayout(
    BuildContext context,
    ThemeData theme,
    VoiceSurfaceEntry? dismissedSurface,
  ) {
    return ListenableBuilder(
      listenable: widget.voice,
      builder: (BuildContext context, Widget? _) {
        final VoicePhase phase = voicePhaseOf(widget.voice);
        final Color ink = _inkColor(theme);
        final String? error = widget.voice.error;
        return Column(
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
                        onTap: widget.voice.interrupt,
                        child: VoiceShape(
                          phase: phase,
                          color: ink,
                          inputLevel: widget.voice.level,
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
                      const SizedBox(height: 8),
                      Chip(
                        key: const ValueKey<String>('voice-mic-state'),
                        label: Text(widget.voice.microphoneStateLabel),
                        visualDensity: VisualDensity.compact,
                      ),
                      if (widget.voice.safetyPaused) ...<Widget>[
                        const SizedBox(height: 12),
                        FilledButton.tonalIcon(
                          key: const ValueKey<String>('voice-safety-resume'),
                          onPressed: () =>
                              unawaited(widget.voice.resumeFromSafety()),
                          icon: const Icon(Icons.mic),
                          label: const Text('Resume voice'),
                        ),
                      ],
                      if (phase == VoicePhase.thinking &&
                          widget.activity != null)
                        widget.activity!,
                      VoiceCaptions(voice: widget.voice),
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
            if (widget.approvals != null)
              ConstrainedBox(
                constraints: BoxConstraints(
                  maxWidth: 640,
                  maxHeight: MediaQuery.sizeOf(context).height * 0.5,
                ),
                child: SingleChildScrollView(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  child: widget.approvals,
                ),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(32, 16, 32, 32),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: <Widget>[
                  IconButton.filledTonal(
                    tooltip: widget.voice.muted ? 'Unmute' : 'Mute',
                    iconSize: 28,
                    onPressed: widget.voice.muted
                        ? widget.voice.unmute
                        : widget.voice.mute,
                    icon: Icon(
                      widget.voice.muted ? Icons.mic_off : Icons.mic_none,
                    ),
                  ),
                  if (dismissedSurface != null)
                    Flexible(
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        child: OutlinedButton.icon(
                          key: const ValueKey<String>('voice-surface-reopen'),
                          onPressed: () =>
                              setState(() => _surfaceDismissed = false),
                          icon: const Icon(Icons.layers_outlined, size: 18),
                          label: Text(
                            widget.surfaces.length > 1
                                ? 'Show ${dismissedSurface.title} (${widget.surfaces.length})'
                                : 'Show ${dismissedSurface.title}',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      ),
                    ),
                  IconButton.filled(
                    tooltip: 'End voice mode',
                    iconSize: 28,
                    onPressed: widget.onEnd,
                    icon: const Icon(Icons.close),
                  ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }

  Widget _buildDockedLayout(
    BuildContext context,
    ThemeData theme,
    VoiceSurfaceEntry activeSurface,
  ) {
    final Color ink = _inkColor(theme);
    return LayoutBuilder(
      builder: (BuildContext context, BoxConstraints constraints) {
        final double maxHeight = constraints.maxHeight.isFinite
            ? constraints.maxHeight
            : MediaQuery.sizeOf(context).height;
        return Column(
          children: <Widget>[
            Expanded(
              child: _DockedSurfaceViewport(
                key: const ValueKey<String>('voice-surface-viewport'),
                surfaces: widget.surfaces,
                active: activeSurface,
                onSelect: (String id) =>
                    setState(() => _selectedSurfaceId = id),
                onDismiss: () => setState(() => _surfaceDismissed = true),
              ),
            ),
            if (widget.approvals != null)
              ConstrainedBox(
                constraints: BoxConstraints(
                  maxWidth: 640,
                  maxHeight: math.max(
                    96,
                    math.min(maxHeight * 0.48, maxHeight - 160),
                  ),
                ),
                child: SingleChildScrollView(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
                  child: widget.approvals,
                ),
              ),
            _DockedVoiceStrip(
              key: const ValueKey<String>('voice-docked-bar'),
              voice: widget.voice,
              ink: ink,
              maxHeight: math.max(72, maxHeight * 0.32),
              activity: widget.activity,
              onEnd: widget.onEnd,
            ),
          ],
        );
      },
    );
  }
}

class _DockedSurfaceViewport extends StatelessWidget {
  const _DockedSurfaceViewport({
    super.key,
    required this.surfaces,
    required this.active,
    required this.onSelect,
    required this.onDismiss,
  });

  final List<VoiceSurfaceEntry> surfaces;
  final VoiceSurfaceEntry active;
  final ValueChanged<String> onSelect;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 820),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            Container(
              padding: const EdgeInsets.fromLTRB(16, 8, 8, 8),
              decoration: BoxDecoration(
                color: tokens.surface,
                border: Border(bottom: BorderSide(color: tokens.border)),
              ),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: surfaces.length > 1
                        ? SingleChildScrollView(
                            scrollDirection: Axis.horizontal,
                            child: Row(
                              children: <Widget>[
                                for (
                                  int i = 0;
                                  i < surfaces.length;
                                  i++
                                ) ...<Widget>[
                                  if (i > 0) const SizedBox(width: 6),
                                  ChoiceChip(
                                    key: ValueKey<String>(
                                      'voice-surface-tab-${surfaces[i].id}',
                                    ),
                                    visualDensity: VisualDensity.compact,
                                    labelPadding: const EdgeInsets.symmetric(
                                      horizontal: 6,
                                    ),
                                    label: ConstrainedBox(
                                      constraints: const BoxConstraints(
                                        maxWidth: 140,
                                      ),
                                      child: Text(
                                        surfaces[i].title,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                    ),
                                    selected: surfaces[i].id == active.id,
                                    selectedColor: tokens.accent.withValues(
                                      alpha: 0.18,
                                    ),
                                    backgroundColor: tokens.surfaceElevated,
                                    side: BorderSide(
                                      color: surfaces[i].id == active.id
                                          ? tokens.accent
                                          : tokens.border,
                                    ),
                                    labelStyle: textTheme.labelMedium?.copyWith(
                                      color: surfaces[i].id == active.id
                                          ? tokens.accent
                                          : tokens.textSecondary,
                                      fontWeight: FontWeight.w600,
                                    ),
                                    showCheckmark: false,
                                    onSelected: (_) => onSelect(surfaces[i].id),
                                  ),
                                ],
                              ],
                            ),
                          )
                        : Text(
                            active.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: textTheme.titleSmall?.copyWith(
                              color: tokens.textPrimary,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                  ),
                  IconButton(
                    key: const ValueKey<String>('voice-surface-dismiss'),
                    tooltip: 'Hide surface',
                    icon: const Icon(Icons.keyboard_arrow_down),
                    onPressed: onDismiss,
                  ),
                ],
              ),
            ),
            Expanded(
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(16),
                child: ListenableBuilder(
                  listenable: active.controller,
                  builder: (BuildContext context, Widget? _) {
                    return A2uiSurfaceView(
                      key: ValueKey<String>('voice-surface-${active.id}'),
                      surface: active.controller.surface,
                      controller: active.controller,
                      isExpanded: true,
                      onAction: active.onAction,
                    );
                  },
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _DockedVoiceStrip extends StatelessWidget {
  const _DockedVoiceStrip({
    super.key,
    required this.voice,
    required this.ink,
    required this.maxHeight,
    required this.onEnd,
    this.activity,
  });

  final VoiceInput voice;
  final Color ink;
  final double maxHeight;
  final Widget? activity;
  final VoidCallback onEnd;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    return ListenableBuilder(
      listenable: voice,
      builder: (BuildContext context, Widget? _) {
        final VoicePhase phase = voicePhaseOf(voice);
        final String? error = voice.error;
        return Container(
          decoration: BoxDecoration(
            color: theme.colorScheme.surfaceContainerLow,
            border: Border(
              top: BorderSide(color: FloatingSurface.hairline(context)),
            ),
          ),
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 820),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(12, 8, 12, 10),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: <Widget>[
                    GestureDetector(
                      key: const ValueKey<String>('voice-shape-tap'),
                      behavior: HitTestBehavior.opaque,
                      onTap: voice.interrupt,
                      child: VoiceShape(
                        phase: phase,
                        color: ink,
                        inputLevel: voice.level,
                        size: 44,
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: ConstrainedBox(
                        constraints: BoxConstraints(maxHeight: maxHeight),
                        child: SingleChildScrollView(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              Wrap(
                                spacing: 8,
                                crossAxisAlignment: WrapCrossAlignment.center,
                                children: <Widget>[
                                  Text(
                                    phase.label,
                                    key: const ValueKey<String>('voice-phase'),
                                    style: theme.textTheme.labelLarge?.copyWith(
                                      color: phase == VoicePhase.paused
                                          ? theme.colorScheme.onSurfaceVariant
                                          : ink,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                  Text(
                                    voice.microphoneStateLabel,
                                    key: const ValueKey<String>(
                                      'voice-mic-state',
                                    ),
                                    style: theme.textTheme.labelSmall?.copyWith(
                                      color: voice.safetyPaused || voice.muted
                                          ? theme.colorScheme.error
                                          : theme.colorScheme.onSurfaceVariant,
                                    ),
                                  ),
                                ],
                              ),
                              if (voice.safetyPaused)
                                Padding(
                                  padding: const EdgeInsets.only(top: 4),
                                  child: FilledButton.tonalIcon(
                                    key: const ValueKey<String>(
                                      'voice-safety-resume',
                                    ),
                                    onPressed: () =>
                                        unawaited(voice.resumeFromSafety()),
                                    icon: const Icon(Icons.mic, size: 16),
                                    label: const Text('Resume voice'),
                                  ),
                                ),
                              if (phase == VoicePhase.thinking &&
                                  activity != null)
                                Padding(
                                  padding: const EdgeInsets.only(top: 2),
                                  child: activity!,
                                ),
                              VoiceCaptions(voice: voice, compact: true),
                              if (error != null)
                                Padding(
                                  padding: const EdgeInsets.only(top: 4),
                                  child: Text(
                                    error,
                                    style: theme.textTheme.bodySmall?.copyWith(
                                      color: theme.colorScheme.error,
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    IconButton.filledTonal(
                      tooltip: voice.muted ? 'Unmute' : 'Mute',
                      iconSize: 22,
                      onPressed: voice.muted ? voice.unmute : voice.mute,
                      icon: Icon(voice.muted ? Icons.mic_off : Icons.mic_none),
                    ),
                    const SizedBox(width: 8),
                    IconButton.filled(
                      tooltip: 'End voice mode',
                      iconSize: 22,
                      onPressed: onEnd,
                      icon: const Icon(Icons.close),
                    ),
                  ],
                ),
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
    this.size = 240,
  });

  final VoicePhase phase;
  final Color color;
  final ValueListenable<double> inputLevel;
  final double size;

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
      // No output level is available, so Speaking pulses on a steady curve.
      VoicePhase.speaking => 0.3 + 0.7 * wave,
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
          ]),
          builder: (BuildContext context, Widget? _) => CustomPaint(
            key: const ValueKey<String>('voice-shape'),
            size: Size.square(widget.size),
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
