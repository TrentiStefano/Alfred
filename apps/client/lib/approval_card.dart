import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'ws_protocol.dart';

/// A Thread's waiting Tool call: what will run, with Approve and Reject.
///
/// The Profile answers exactly what is shown; there is no way to edit the
/// call. Reject can carry a note that the Agent receives.
class ApprovalCard extends StatelessWidget {
  const ApprovalCard({
    super.key,
    required this.approval,
    required this.answering,
    required this.onAnswer,
  });

  final Approval approval;

  /// True while an answer is on its way to the daemon.
  final bool answering;
  final void Function(ApprovalDecision decision, {String? note}) onAnswer;

  /// What a screen reader announces for the card, ahead of its buttons.
  static String spokenSummary(Approval approval, String arguments) =>
      'Waiting for your Approval. ${approval.agentName} wants to: '
      '${approval.toolLabel}. Risk level: ${riskLabel(approval.risk)}. '
      'Details: $arguments';

  static String riskLabel(ApprovalRisk risk) => switch (risk) {
    ApprovalRisk.write => 'Write: changes data',
    ApprovalRisk.destructive => 'Destructive: hard to undo',
  };

  Future<void> _reject(BuildContext context) async {
    final String? note = await showDialog<String>(
      context: context,
      builder: (BuildContext context) =>
          _RejectDialog(agentName: approval.agentName),
    );
    if (note != null) onAnswer(ApprovalDecision.reject, note: note);
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    final bool destructive = approval.risk == ApprovalRisk.destructive;
    final String arguments = const JsonEncoder.withIndent('  ')
        .convert(approval.arguments);
    return Card(
      key: ValueKey<String>('approval-${approval.id}'),
      margin: EdgeInsets.zero,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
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
              label: spokenSummary(approval, arguments),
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
                    Text(
                      '${approval.agentName} wants to: ${approval.toolLabel}',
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
                        borderRadius: BorderRadius.circular(8),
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
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              alignment: WrapAlignment.end,
              children: <Widget>[
                OutlinedButton(
                  onPressed: answering ? null : () => _reject(context),
                  child: const Text('Reject'),
                ),
                FilledButton(
                  onPressed: answering
                      ? null
                      : () => onAnswer(ApprovalDecision.approve),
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
      content: TextField(
        controller: _note,
        maxLength: 500,
        maxLines: 3,
        minLines: 1,
        decoration: InputDecoration(
          labelText: 'Note for ${widget.agentName} (optional)',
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
