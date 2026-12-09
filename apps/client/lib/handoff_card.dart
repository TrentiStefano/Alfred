import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'agent_appearance.dart';

/// The Main Agent's suggestion to continue with a Subagent: the Subagent's
/// name, avatar and ink, and the brief the Main Agent wrote. Tapping it opens
/// the Subagent's direct Thread with the brief as an editable draft; nothing
/// is sent until the Profile sends it.
class HandoffCard extends StatelessWidget {
  const HandoffCard({
    super.key,
    required this.subagent,
    required this.brief,
    required this.onOpen,
  });

  /// How the Subagent looks.
  final AgentAppearance subagent;
  final String brief;

  /// Opens the Subagent's direct Thread with [brief] as the draft; null while
  /// the Subagent is not among the Profile's listed Agents.
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final Color ink = Theme.of(context).brightness == Brightness.dark
        ? colors.onSurface
        : subagent.ink.color;
    return Semantics(
      button: true,
      enabled: onOpen != null,
      label: 'Continue with ${subagent.name}. Brief: $brief',
      excludeSemantics: true,
      child: Align(
        alignment: Alignment.centerLeft,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 560),
          child: Material(
            color: colors.surfaceContainerHighest,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(5),
              side: BorderSide(color: subagent.ink.color, width: 1.5),
            ),
            clipBehavior: Clip.antiAlias,
            child: InkWell(
              onTap: onOpen,
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 14,
                  vertical: 12,
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        AgentAvatarImage(
                          avatar: subagent.avatar,
                          ink: subagent.ink,
                          size: 24,
                        ),
                        const SizedBox(width: 10),
                        Flexible(
                          child: Text(
                            'Continue with ${subagent.name}',
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              color: ink,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        Icon(
                          PhosphorIconsLight.arrowRight,
                          size: 16,
                          color: ink,
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Text(brief, style: TextStyle(color: colors.onSurface)),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
