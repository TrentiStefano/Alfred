import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'agent_appearance.dart';
import 'alfred_theme.dart';
import 'attachment_opener.dart';
import 'attachments.dart';
import 'ws_protocol.dart';

/// A Thread's waiting Tool call: what will run, with Approve and Reject.
///
/// The Profile answers exactly what is shown; there is no way to edit the
/// call. Reject can carry a note that the Agent receives. Approving a
/// destructive call asks for the Profile's password first. Where the rules
/// allow it, the Profile can also approve and grant its Standing Approval for
/// the Tool in one step.
class ApprovalCard extends StatelessWidget {
  const ApprovalCard({
    super.key,
    required this.approval,
    required this.answering,
    required this.onAnswer,
    this.canAllowFromNowOn = false,
    this.agent,
    this.attachmentClient,
    this.attachmentOpener = openAttachmentFile,
  });

  final Approval approval;

  /// Fetches the photos of [Approval.attachments]; without it they are not
  /// shown.
  final AttachmentClient? attachmentClient;
  final AttachmentOpener attachmentOpener;

  /// How the requesting Agent looks to the Profile, when it is known: the card
  /// names it so and shows its avatar in its ink, so a Subagent's call is
  /// told apart from the Main Agent's at a glance.
  final AgentAppearance? agent;

  /// True while an answer is on its way to the daemon.
  final bool answering;
  final void Function(
    ApprovalDecision decision, {
    String? note,
    String? password,
    bool allowFromNowOn,
  })
  onAnswer;

  /// Whether to offer "Approve and allow from now on": only for a `write` call
  /// from the answering Profile's own Agent, where the Owner allows Standing
  /// Approval for the Tool. The daemon checks the same rules.
  final bool canAllowFromNowOn;

  /// What a screen reader announces for the card, ahead of its buttons.
  static String spokenSummary(
    Approval approval,
    String arguments, {
    AgentAppearance? agent,
  }) =>
      'Waiting for your Approval. ${_asker(approval, agent)} wants to: '
      '${approval.toolLabel}. Risk level: ${riskLabel(approval.risk)}. '
      'Details: $arguments';

  /// Who is asking: the Agent, and whose it is when the Approval was routed
  /// here from another Profile.
  static String _asker(Approval approval, AgentAppearance? agent) {
    final String name = agent?.name ?? approval.agentName;
    return switch (approval.requestedBy) {
      final String requestedBy => '$name (for $requestedBy)',
      null => name,
    };
  }

  static String riskLabel(ApprovalRisk risk) => switch (risk) {
    ApprovalRisk.write => 'Write: changes data',
    ApprovalRisk.destructive => 'Destructive: hard to undo',
  };

  Future<void> _reject(BuildContext context) async {
    final String? note = await showDialog<String>(
      context: context,
      builder: (BuildContext context) =>
          _RejectDialog(agentName: agent?.name ?? approval.agentName),
    );
    if (note != null) onAnswer(ApprovalDecision.reject, note: note);
  }

  Future<void> _approve(BuildContext context) async {
    if (approval.risk != ApprovalRisk.destructive) {
      onAnswer(ApprovalDecision.approve);
      return;
    }
    final String? password = await showDialog<String>(
      context: context,
      builder: (BuildContext context) =>
          _PasswordDialog(toolLabel: approval.toolLabel),
    );
    if (password != null && password.isNotEmpty) {
      onAnswer(ApprovalDecision.approve, password: password);
    }
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    final bool destructive = approval.risk == ApprovalRisk.destructive;
    final String arguments = const JsonEncoder.withIndent('  ')
        .convert(approval.arguments);
    final OutlinedBorder capsuleShape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(AlfredRadii.capsule),
    );
    return Card(
      key: ValueKey<String>('approval-${approval.id}'),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AlfredRadii.card),
        side: BorderSide(
          color: destructive ? colors.error : colors.outlineVariant,
        ),
      ),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            // Screen readers hear the whole call as one summary before the
            // buttons, rather than fragments of the layout.
            Semantics(
              container: true,
              label: spokenSummary(approval, arguments, agent: agent),
              child: ExcludeSemantics(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Icon(
                          PhosphorIconsLight.handPalm,
                          size: 20,
                          color: destructive ? colors.error : colors.primary,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            'Waiting for your Approval',
                            style: text.titleMedium,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: <Widget>[
                        if (agent case final AgentAppearance agent) ...<Widget>[
                          AgentAvatarImage(
                            avatar: agent.avatar,
                            ink: agent.ink,
                            size: 20,
                          ),
                          const SizedBox(width: 8),
                        ],
                        Expanded(
                          child: Text(
                            '${_asker(approval, agent)} wants to: '
                            '${approval.toolLabel}',
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'Risk level: ${riskLabel(approval.risk)}',
                      style: text.bodySmall?.copyWith(
                        color: destructive
                            ? colors.error
                            : colors.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 12),
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: colors.surfaceContainerHighest,
                        borderRadius: BorderRadius.circular(
                          AlfredRadii.innerBlock,
                        ),
                      ),
                      child: SelectableText(
                        arguments,
                        style: text.bodySmall?.copyWith(
                          fontFamily: 'monospace',
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            if (attachmentClient case final AttachmentClient attachments
                when approval.attachments.isNotEmpty) ...<Widget>[
              const SizedBox(height: 12),
              MessageAttachments(
                client: attachments,
                attachments: approval.attachments,
                opener: attachmentOpener,
              ),
            ],
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              alignment: WrapAlignment.end,
              children: <Widget>[
                OutlinedButton(
                  style: OutlinedButton.styleFrom(shape: capsuleShape),
                  onPressed: answering ? null : () => _reject(context),
                  child: const Text('Reject'),
                ),
                if (canAllowFromNowOn && !destructive)
                  OutlinedButton(
                    style: OutlinedButton.styleFrom(shape: capsuleShape),
                    onPressed: answering
                        ? null
                        : () => onAnswer(
                            ApprovalDecision.approve,
                            allowFromNowOn: true,
                          ),
                    child: const Text('Approve and allow from now on'),
                  ),
                FilledButton(
                  style: FilledButton.styleFrom(shape: capsuleShape),
                  onPressed: answering ? null : () => _approve(context),
                  child: const Text('Approve'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _RejectDialog extends StatefulWidget {
  const _RejectDialog({required this.agentName});

  final String agentName;

  @override
  State<_RejectDialog> createState() => _RejectDialogState();
}

class _RejectDialogState extends State<_RejectDialog> {
  final TextEditingController _note = TextEditingController();

  @override
  void dispose() {
    _note.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Reject this call?'),
      content: SizedBox(
        width: 400,
        child: TextField(
          controller: _note,
          maxLength: 500,
          maxLines: 3,
          minLines: 1,
          decoration: InputDecoration(
            labelText: 'Note for ${widget.agentName} (optional)',
          ),
        ),
      ),
      actions: <Widget>[
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
        FilledButton(
          onPressed: () => Navigator.of(context).pop(_note.text),
          child: const Text('Reject'),
        ),
      ],
    );
  }
}

/// Asks for the Profile's password before a destructive call is approved.
class _PasswordDialog extends StatefulWidget {
  const _PasswordDialog({required this.toolLabel});

  final String toolLabel;

  @override
  State<_PasswordDialog> createState() => _PasswordDialogState();
}

class _PasswordDialogState extends State<_PasswordDialog> {
  final TextEditingController _password = TextEditingController();

  @override
  void dispose() {
    _password.dispose();
    super.dispose();
  }

  void _submit() => Navigator.of(context).pop(_password.text);

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return AlertDialog(
      title: const Text('Approve a destructive call?'),
      content: SizedBox(
        width: 400,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: AlfredDecorations.innerBlock(colors),
              child: Text(
                '${widget.toolLabel} is hard to undo. Enter your password to '
                'approve it.',
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _password,
              obscureText: true,
              autofocus: true,
              autofillHints: const <String>[AutofillHints.password],
              onSubmitted: (String _) => _submit(),
              decoration: const InputDecoration(labelText: 'Password'),
            ),
          ],
        ),
      ),
      actions: <Widget>[
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
        FilledButton(onPressed: _submit, child: const Text('Approve')),
      ],
    );
  }
}
