import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'agent_appearance.dart';
import 'approval_card.dart';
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
    this.agentOf = _unknown,
  });

  static bool _never(Approval _) => false;
  static AgentAppearance? _unknown(Approval _) => null;

  /// How the Agent that asked for [Approval] looks to the Profile, if known.
  final AgentAppearance? Function(Approval approval) agentOf;

  final AlfredWsClient client;
  final VoidCallback onBack;
  final VoidCallback onShowAll;
  final String? focusId;

  /// Whether to offer "Approve and allow from now on" on [Approval]'s card.
  final bool Function(Approval approval) canAllowFromNowOn;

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
                      child: Text(
                        'Your answer was not accepted: ${client.approvalErrorMessage!}',
                        style: TextStyle(
                          color: Theme.of(context).colorScheme.error,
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
                        agent: agentOf(approval),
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
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 48),
      child: Column(
        children: <Widget>[
          const Icon(PhosphorIconsLight.checkCircle, size: 40),
          const SizedBox(height: 12),
          Text(message, textAlign: TextAlign.center),
          if (onShowAll != null) ...<Widget>[
            const SizedBox(height: 12),
            OutlinedButton(
              onPressed: onShowAll,
              child: const Text('Show all Approvals'),
            ),
          ],
        ],
      ),
    );
  }
}
