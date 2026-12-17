import 'package:material_ui/material_ui.dart';

import 'alfred_theme.dart';
import 'voice_input.dart';

/// Displays the active spoken-approval decision window or safety stop notice
/// alongside the touch Approval cards inside Voice mode.
class VoiceSpokenApprovalSection extends StatelessWidget {
  const VoiceSpokenApprovalSection({
    super.key,
    required this.voice,
    required this.child,
  });

  final VoiceInput voice;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: voice,
      builder: (BuildContext context, Widget? _) {
        final SpokenApprovalState? state = voice.spokenApproval;
        if (state == null) return child;
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            VoiceSpokenApprovalBanner(state: state),
            const SizedBox(height: 8),
            child,
          ],
        );
      },
    );
  }
}

class VoiceSpokenApprovalBanner extends StatelessWidget {
  const VoiceSpokenApprovalBanner({super.key, required this.state});

  final SpokenApprovalState state;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    final bool isPassword = state.phase == SpokenApprovalPhase.passwordRequired;
    final bool isDecisionWindow =
        state.phase == SpokenApprovalPhase.listeningForDecision ||
        state.phase == SpokenApprovalPhase.readingPrompt ||
        state.phase == SpokenApprovalPhase.checking ||
        state.phase == SpokenApprovalPhase.submittingDecision;

    final IconData icon = switch (state.phase) {
      SpokenApprovalPhase.passwordRequired => Icons.lock_outline,
      SpokenApprovalPhase.muted => Icons.mic_off,
      SpokenApprovalPhase.listeningForDecision => Icons.mic,
      SpokenApprovalPhase.readingPrompt => Icons.record_voice_over_outlined,
      SpokenApprovalPhase.multiplePending => Icons.filter_none,
      SpokenApprovalPhase.ownerOnly => Icons.admin_panel_settings_outlined,
      SpokenApprovalPhase.voiceDisabled => Icons.voice_over_off_outlined,
      _ => Icons.info_outline,
    };

    final String title = switch (state.phase) {
      SpokenApprovalPhase.checking => 'Checking voice approval…',
      SpokenApprovalPhase.readingPrompt => 'Reading pending action…',
      SpokenApprovalPhase.listeningForDecision =>
        'Decision window open — listening',
      SpokenApprovalPhase.submittingDecision => 'Submitting spoken decision…',
      SpokenApprovalPhase.accepted => 'Spoken decision accepted',
      SpokenApprovalPhase.clarify => 'Please repeat your decision',
      SpokenApprovalPhase.passwordRequired =>
        'Password required — voice capture stopped',
      SpokenApprovalPhase.ownerOnly =>
        'Owner approval required — voice capture paused',
      SpokenApprovalPhase.voiceDisabled =>
        'Voice approval disabled for this action',
      SpokenApprovalPhase.multiplePending =>
        'Multiple approvals waiting — tap one below',
      SpokenApprovalPhase.muted => 'Microphone muted — tap below or unmute',
      SpokenApprovalPhase.unavailable =>
        'Spoken decision unavailable — tap below',
    };

    final String body = switch (state.phase) {
      SpokenApprovalPhase.listeningForDecision =>
        state.message ??
            'Say "Approve" or "Reject" ("Approva" o "Rifiuta"), or tap below.',
      SpokenApprovalPhase.readingPrompt => 'Say "Approve" or "Reject" ("Approva" o "Rifiuta") after the prompt, or tap below.',
      _ =>
        state.message ??
            'Use the controls below to answer "${state.toolLabel}".',
    };

    final Color borderColor = isPassword
        ? colors.error
        : isDecisionWindow
        ? colors.primary
        : colors.outlineVariant;

    final Color backgroundColor = isPassword
        ? colors.errorContainer.withValues(alpha: 0.4)
        : isDecisionWindow
        ? colors.primaryContainer.withValues(alpha: 0.45)
        : colors.surfaceContainerHighest;

    return Semantics(
      key: const ValueKey<String>('voice-spoken-approval-banner'),
      container: true,
      liveRegion: true,
      label: '$title. $body',
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: backgroundColor,
          borderRadius: BorderRadius.circular(AlfredRadii.card),
          border: Border.all(color: borderColor),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Icon(
              icon,
              size: 20,
              color: isPassword
                  ? colors.error
                  : isDecisionWindow
                  ? colors.primary
                  : colors.onSurfaceVariant,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text(
                    title,
                    style: text.labelLarge?.copyWith(
                      color: isPassword ? colors.error : colors.onSurface,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    body,
                    style: text.bodySmall?.copyWith(
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
