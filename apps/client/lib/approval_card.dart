import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'agent_appearance.dart';
import 'alfred_theme.dart';
import 'attachment_opener.dart';
import 'attachments.dart';
import 'ws_protocol.dart';

/// Human-readable label for an [EffectiveRuleSource].
String effectiveRuleSourceLabel(EffectiveRuleSource source) => switch (source) {
  EffectiveRuleSource.ownerBaseline => 'Owner baseline',
  EffectiveRuleSource.profileRisk => 'Stricter Profile risk level',
  EffectiveRuleSource.ownerExplicit => 'Owner explicit rule',
  EffectiveRuleSource.alwaysAsk => 'Always ask',
  EffectiveRuleSource.scopedStanding => 'Scoped Standing Approval',
  EffectiveRuleSource.broaderStanding => 'Broader Standing Approval',
};

/// Human-readable summary of what an [EffectiveRuleSummary] does.
String effectiveRuleDescription(EffectiveRuleSummary rule) =>
    switch (rule.effect) {
      EffectiveRuleEffect.allow => 'Runs without asking (${rule.risk})',
      EffectiveRuleEffect.askOwner =>
        rule.passwordRequired
            ? 'Asks Owner (${rule.risk}, password required)'
            : 'Asks Owner (${rule.risk})',
      EffectiveRuleEffect.ask =>
        rule.passwordRequired
            ? 'Asks you (${rule.risk}, password required)'
            : 'Asks you (${rule.risk})',
    };

/// Formats a scalar or JSON value cleanly for scope summaries.
String formatScopeValue(Object? value) =>
    value is String ? value : jsonEncode(value);

/// Formats the target identifier and material conditions of [scope].
List<String> formatActionScopeDetails(ActionPreferenceScope scope) => <String>[
  'Agent: ${scope.agentName}',
  'Source: ${scope.source?.name ?? 'Built-in'}',
  'Action: ${scope.toolLabel}',
  if (scope.target case final ActionTarget target)
    'Target: ${target.key} = ${formatScopeValue(target.value)}'
  else
    'Target: No target identifier',
  if (scope.conditions.isNotEmpty)
    'Conditions: ${scope.conditions.entries.map((MapEntry<String, Object?> e) => '${e.key}=${formatScopeValue(e.value)}').join(', ')}',
];

/// A Thread's waiting Tool call: what will run, with Approve and Reject.
///
/// The Profile answers exactly what is shown; there is no way to edit the
/// call. Reject can carry a note that the Agent receives. Approving a
/// destructive call asks for the Profile's password first. Where the rules
/// allow it, the Profile can also approve and remember the scoped action or
/// set Always ask / Use default in one step.
class ApprovalCard extends StatefulWidget {
  const ApprovalCard({
    super.key,
    required this.approval,
    required this.answering,
    required this.onAnswer,
    this.onAnswerWithPreference,
    this.policyOverride,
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

  /// Optional preference-aware answer callback used when [ApprovalPolicy] is
  /// shown on the card.
  final void Function(
    ApprovalDecision decision, {
    String? note,
    String? password,
    ApprovalDecisionPreference? preference,
  })?
  onAnswerWithPreference;

  /// Optional live-refreshed [ApprovalPolicy] overriding [Approval.policy].
  final ApprovalPolicy? policyOverride;

  /// Whether to offer "Approve and allow from now on" when no [ApprovalPolicy]
  /// is attached: only for a `write` call from the answering Profile's own
  /// Agent, where the Owner allows Standing Approval for the Tool.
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

  @override
  State<ApprovalCard> createState() => _ApprovalCardState();
}

class _ApprovalCardState extends State<ApprovalCard> {
  ActionPreferenceChoice? _selectedChoice;

  @override
  void didUpdateWidget(covariant ApprovalCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.approval.id != widget.approval.id) {
      _selectedChoice = null;
    }
  }

  ApprovalPolicy? get _policy =>
      widget.policyOverride ?? widget.approval.policy;

  void _submitDecision(
    ApprovalDecision decision, {
    String? note,
    String? password,
    ApprovalDecisionPreference? preference,
  }) {
    if (widget.onAnswerWithPreference case final cb?) {
      cb(decision, note: note, password: password, preference: preference);
      return;
    }
    widget.onAnswer(decision, note: note, password: password);
  }

  ApprovalDecisionPreference? get _selectedPreference => _selectedChoice == null
      ? null
      : ApprovalDecisionPreference(choice: _selectedChoice!);

  Future<void> _reject(BuildContext context) async {
    final String? note = await showDialog<String>(
      context: context,
      builder: (BuildContext context) => _RejectDialog(
        agentName: widget.agent?.name ?? widget.approval.agentName,
      ),
    );
    if (note != null) {
      _submitDecision(
        ApprovalDecision.reject,
        note: note,
        preference: _selectedPreference,
      );
    }
  }

  Future<void> _approve(BuildContext context) async {
    if (widget.approval.risk != ApprovalRisk.destructive) {
      _submitDecision(
        ApprovalDecision.approve,
        preference: _selectedPreference,
      );
      return;
    }
    final String? password = await showDialog<String>(
      context: context,
      builder: (BuildContext context) =>
          _PasswordDialog(toolLabel: widget.approval.toolLabel),
    );
    if (password != null && password.isNotEmpty) {
      _submitDecision(
        ApprovalDecision.approve,
        password: password,
        preference: _selectedPreference,
      );
    }
  }

  void _approveAndRemember() {
    _submitDecision(
      ApprovalDecision.approve,
      preference: const ApprovalDecisionPreference(
        choice: ActionPreferenceChoice.remember,
        unattended: false,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final Approval approval = widget.approval;
    final AgentAppearance? agent = widget.agent;
    final ApprovalPolicy? policy = _policy;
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
              label: ApprovalCard.spokenSummary(
                approval,
                arguments,
                agent: agent,
              ),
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
                            '${ApprovalCard._asker(approval, agent)} wants to: '
                            '${approval.toolLabel}',
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'Risk level: ${ApprovalCard.riskLabel(approval.risk)}',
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
            if (widget.attachmentClient case final AttachmentClient attachments
                when approval.attachments.isNotEmpty) ...<Widget>[
              const SizedBox(height: 12),
              MessageAttachments(
                client: attachments,
                attachments: approval.attachments,
                opener: widget.attachmentOpener,
              ),
            ],
            if (policy != null) ...<Widget>[
              const SizedBox(height: 12),
              _PolicyPanel(
                approvalId: approval.id,
                policy: policy,
                selectedChoice: _selectedChoice,
                answering: widget.answering,
                onSelectChoice: (ActionPreferenceChoice? choice) =>
                    setState(() => _selectedChoice = choice),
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
                  onPressed: widget.answering ? null : () => _reject(context),
                  child: const Text('Reject'),
                ),
                if (policy == null && widget.canAllowFromNowOn && !destructive)
                  OutlinedButton(
                    style: OutlinedButton.styleFrom(shape: capsuleShape),
                    onPressed: widget.answering
                        ? null
                        : () => widget.onAnswer(
                            ApprovalDecision.approve,
                            allowFromNowOn: true,
                          ),
                    child: const Text('Approve and allow from now on'),
                  ),
                if (policy != null && policy.canRemember && !destructive)
                  OutlinedButton(
                    key: ValueKey<String>('approve-remember-${approval.id}'),
                    style: OutlinedButton.styleFrom(shape: capsuleShape),
                    onPressed: widget.answering ? null : _approveAndRemember,
                    child: const Text('Approve and remember'),
                  ),
                FilledButton(
                  style: FilledButton.styleFrom(shape: capsuleShape),
                  onPressed: widget.answering ? null : () => _approve(context),
                  child: Text(policy == null ? 'Approve' : 'Approve once'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _PolicyPanel extends StatelessWidget {
  const _PolicyPanel({
    required this.approvalId,
    required this.policy,
    required this.selectedChoice,
    required this.answering,
    required this.onSelectChoice,
  });

  final String approvalId;
  final ApprovalPolicy policy;
  final ActionPreferenceChoice? selectedChoice;
  final bool answering;
  final ValueChanged<ActionPreferenceChoice?> onSelectChoice;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    final List<String> scopeLines = formatActionScopeDetails(policy.scope);
    return Container(
      key: ValueKey<String>('approval-policy-$approvalId'),
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: AlfredDecorations.innerBlock(colors),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'Effective rule: ${effectiveRuleDescription(policy.effectiveRule)} · '
            '${effectiveRuleSourceLabel(policy.effectiveRule.source)}',
            style: text.bodyMedium?.copyWith(fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 4),
          Text(
            'Remember scope: ${scopeLines.join(' · ')} · '
            'Excludes Triggers and Follow-ups by default',
            style: text.bodySmall?.copyWith(color: colors.onSurfaceVariant),
          ),
          if (policy.preference
              case final ActionPreferenceMode mode) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              'Saved preference: ${mode == ActionPreferenceMode.alwaysAsk ? 'Always ask' : 'Remembered'}',
              style: text.bodySmall,
            ),
            Text(
              'Default if reset: ${effectiveRuleDescription(policy.defaultRule)} · '
              '${effectiveRuleSourceLabel(policy.defaultRule.source)}',
              style: text.bodySmall?.copyWith(color: colors.onSurfaceVariant),
            ),
          ],
          if (!policy.canRemember &&
              policy.rememberUnavailableReason != null) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              policy.rememberUnavailableReason!,
              style: text.bodySmall?.copyWith(color: colors.onSurfaceVariant),
            ),
          ],
          if (policy.canAlwaysAsk || policy.preference != null) ...<Widget>[
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              runSpacing: 6,
              children: <Widget>[
                ChoiceChip(
                  key: ValueKey<String>('pref-once-$approvalId'),
                  label: const Text('This time only'),
                  selected: selectedChoice == null,
                  onSelected: answering
                      ? null
                      : (bool selected) {
                          if (selected) onSelectChoice(null);
                        },
                ),
                if (policy.canAlwaysAsk)
                  ChoiceChip(
                    key: ValueKey<String>('pref-always-ask-$approvalId'),
                    label: const Text('Always ask'),
                    selected:
                        selectedChoice == ActionPreferenceChoice.alwaysAsk,
                    onSelected: answering
                        ? null
                        : (bool selected) => onSelectChoice(
                            selected ? ActionPreferenceChoice.alwaysAsk : null,
                          ),
                  ),
                if (policy.preference != null)
                  ChoiceChip(
                    key: ValueKey<String>('pref-use-default-$approvalId'),
                    label: const Text('Use default'),
                    selected:
                        selectedChoice == ActionPreferenceChoice.useDefault,
                    onSelected: answering
                        ? null
                        : (bool selected) => onSelectChoice(
                            selected ? ActionPreferenceChoice.useDefault : null,
                          ),
                  ),
              ],
            ),
          ],
          if (selectedChoice == ActionPreferenceChoice.useDefault) ...<Widget>[
            const SizedBox(height: 6),
            Text(
              'Next rule after Use default: '
              '${effectiveRuleDescription(policy.defaultRule)} · '
              '${effectiveRuleSourceLabel(policy.defaultRule.source)}',
              style: text.bodySmall?.copyWith(color: colors.primary),
            ),
          ],
          if (selectedChoice == ActionPreferenceChoice.alwaysAsk) ...<Widget>[
            const SizedBox(height: 6),
            Text(
              'Future matching calls will ask you even if a broader Standing Approval exists.',
              style: text.bodySmall?.copyWith(color: colors.primary),
            ),
          ],
        ],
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
