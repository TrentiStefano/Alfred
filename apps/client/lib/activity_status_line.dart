import 'package:material_ui/material_ui.dart';

import 'agent_appearance.dart';
import 'text_shimmer.dart';

/// The live line saying what an Agent is doing, such as "Thinking…", tinted
/// with the acting Agent's ink. During a Delegation it shows the Subagent's
/// small icon in the Subagent's ink, and [onOpen] opens its delegated Thread.
class ActivityStatusLine extends StatelessWidget {
  const ActivityStatusLine({
    super.key,
    required this.label,
    required this.agent,
    this.delegatedTo,
    this.onOpen,
  });

  final String label;

  /// The acting Agent's look, which tints the line without a Delegation.
  final AgentAppearance agent;

  /// The Subagent asked, during a Delegation.
  final AgentAppearance? delegatedTo;
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    final AgentAppearance tint = delegatedTo ?? agent;
    // Black ink follows the theme, so the line stays readable when dark.
    final Color color = tint.ink == AgentInk.black
        ? Theme.of(context).colorScheme.onSurface
        : tint.ink.color;
    final AgentAppearance? subagent = delegatedTo;
    final Widget line = Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
      child: Row(
        children: <Widget>[
          if (subagent != null) ...<Widget>[
            AgentAvatarImage(
              avatar: subagent.avatar,
              ink: subagent.ink,
              size: 18,
            ),
            const SizedBox(width: 8),
          ],
          Flexible(
            child: TextShimmer(
              text: label,
              color: color,
              style: Theme.of(context).textTheme.labelLarge,
            ),
          ),
        ],
      ),
    );
    return Semantics(
      liveRegion: true,
      button: onOpen != null,
      child: onOpen == null ? line : InkWell(onTap: onOpen, child: line),
    );
  }
}
