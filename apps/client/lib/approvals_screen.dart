import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'agent_appearance.dart';
import 'alfred_theme.dart';
import 'approval_card.dart';
import 'attachment_opener.dart';
import 'attachments.dart';
import 'ws_client.dart';
import 'ws_protocol.dart';

/// The Profile's Approvals inbox: every Approval waiting for it, each answered
/// on its own. With [focusId] it shows that one Approval, as a notification's
/// deep link opens it.
class ApprovalsScreen extends StatelessWidget {
  const ApprovalsScreen({
    super.key,
    required this.client,
    required this.onBack,
    required this.onShowAll,
    this.focusId,
    this.canAllowFromNowOn = _never,
    this.policyOf = _defaultPolicy,
    this.agentOf = _unknown,
    this.attachmentClient,
    this.attachmentOpener = openAttachmentFile,
  });

  /// Fetches the photos of the Attachments an Approval refers to.
  final AttachmentClient? attachmentClient;
  final AttachmentOpener attachmentOpener;

  static bool _never(Approval _) => false;
  static ApprovalPolicy? _defaultPolicy(Approval approval) => approval.policy;
  static AgentAppearance? _unknown(Approval _) => null;

  /// How the Agent that asked for [Approval] looks to the Profile, if known.
  final AgentAppearance? Function(Approval approval) agentOf;

  final AlfredWsClient client;
  final VoidCallback onBack;
  final VoidCallback onShowAll;
  final String? focusId;

  /// Whether to offer "Approve and allow from now on" on [Approval]'s card.
  final bool Function(Approval approval) canAllowFromNowOn;

  /// Live-updated [ApprovalPolicy] for [Approval] when available.
  final ApprovalPolicy? Function(Approval approval) policyOf;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: client,
      builder: (BuildContext context, Widget? _) {
        final List<Approval> waiting = client.pendingApprovals;
        final String? focus = focusId;
        final List<Approval> shown = focus == null
            ? waiting
            : waiting.where((Approval a) => a.id == focus).toList();
        return Scaffold(
          key: const ValueKey<String>('approvals-inbox'),
          appBar: AppBar(
            leading: IconButton(
              tooltip: 'Back to the Thread',
              icon: const Icon(PhosphorIconsLight.arrowLeft),
              onPressed: onBack,
            ),
            title: Text(focus == null ? 'Approvals inbox' : 'Approval'),
          ),
          body: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 720),
              child: ListView(
                padding: const EdgeInsets.all(16),
                children: <Widget>[
                  if (client.approvalErrorMessage != null)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: Container(
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: Theme.of(context).colorScheme.errorContainer
                              .withValues(alpha: 0.35),
                          borderRadius: BorderRadius.circular(AlfredRadii.card),
                          border: Border.all(
                            color: Theme.of(context).colorScheme.error,
                          ),
                        ),
                        child: Text(
                          'Your answer was not accepted: ${client.approvalErrorMessage!}',
                          style: TextStyle(
                            color: Theme.of(context).colorScheme.error,
                          ),
                        ),
                      ),
                    ),
                  if (shown.isEmpty)
                    _EmptyState(
                      message: focus == null
                          ? 'Nothing is waiting for your Approval.'
                          : 'This Approval was already answered or is no longer waiting.',
                      onShowAll: focus == null ? null : onShowAll,
                    ),
                  for (final Approval approval in shown)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: ApprovalCard(
                        approval: approval,
                        answering: client.isAnswering(approval.id),
                        canAllowFromNowOn: canAllowFromNowOn(approval),
                        policyOverride: policyOf(approval),
                        agent: agentOf(approval),
                        attachmentClient: attachmentClient,
                        attachmentOpener: attachmentOpener,
                        onAnswer:
                            (
                              ApprovalDecision decision, {
                              String? note,
                              String? password,
                              bool allowFromNowOn = false,
                            }) => client.answerApproval(
                              approval,
                              decision,
                              note: note,
                              password: password,
                              allowFromNowOn: allowFromNowOn,
                            ),
                        onAnswerWithPreference:
                            (
                              ApprovalDecision decision, {
                              String? note,
                              String? password,
                              ApprovalDecisionPreference? preference,
                            }) => client.answerApproval(
                              approval,
                              decision,
                              note: note,
                              password: password,
                              preference: preference,
                            ),
                      ),
                    ),
                  if (focus != null && shown.isNotEmpty && waiting.length > 1)
                    TextButton(
                      onPressed: onShowAll,
                      child: Text('Show all ${waiting.length} Approvals'),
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

class _EmptyState extends StatelessWidget {
  const _EmptyState({required this.message, this.onShowAll});

  final String message;
  final VoidCallback? onShowAll;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    return Card(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 36),
        child: Column(
          children: <Widget>[
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: colors.surfaceContainerLow,
                borderRadius: BorderRadius.circular(AlfredRadii.capsule),
              ),
              child: Icon(
                PhosphorIconsLight.checkCircle,
                size: 32,
                color: colors.primary,
              ),
            ),
            const SizedBox(height: 12),
            Text(message, textAlign: TextAlign.center, style: text.bodyLarge),
            if (onShowAll != null) ...<Widget>[
              const SizedBox(height: 16),
              OutlinedButton(
                onPressed: onShowAll,
                child: const Text('Show all Approvals'),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
