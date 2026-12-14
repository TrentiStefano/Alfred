import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'triggers.dart';
import 'ws_protocol.dart'
    show
        FollowUp,
        TriggerEventItem,
        TriggerNoteCard,
        TriggerResultCard,
        TriggerRunCard;

/// The card that starts a run in a Trigger's Thread: when it ran, why, and
/// how the run is going. [run] is the run's entry in the Trigger's runs list,
/// or null while that has not been read yet.
class TriggerRunCardView extends StatelessWidget {
  const TriggerRunCardView({
    super.key,
    required this.card,
    required this.startedAt,
    required this.run,
    this.clock = DateTime.now,
  });

  final TriggerRunCard card;

  /// When the card's message was created, as an ISO-8601 timestamp.
  final String startedAt;
  final TriggerRun? run;
  final DateTime Function() clock;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme colors = theme.colorScheme;
    final DateTime started = DateTime.tryParse(startedAt) ?? clock();
    final String why = describeRunReason(
      card.reason,
      scheduledFor: card.scheduledFor,
      startedAt: started,
      event: card.event,
    );
    final String when = describeMoment(started, now: clock());
    final TriggerRun? known = run;
    final (String, IconData, Color)? status = known == null
        ? null
        : switch (known.status) {
            'running' => (
              'Running',
              PhosphorIconsLight.hourglass,
              colors.onSurfaceVariant,
            ),
            'waiting_approval' => (
              'Waiting for Approval',
              PhosphorIconsLight.handPalm,
              colors.tertiary,
            ),
            'failed' => (
              'Failed',
              PhosphorIconsLight.warningCircle,
              colors.error,
            ),
            'skipped' => (
              'Skipped',
              PhosphorIconsLight.skipForward,
              colors.onSurfaceVariant,
            ),
            _ => ('Done', PhosphorIconsLight.checkCircle, colors.primary),
          };
    return Semantics(
      container: true,
      label:
          'Run of ${card.triggerName}: $why, $when'
          '${status == null ? '' : ', ${status.$1}'}',
      excludeSemantics: true,
      child: Card(
        key: ValueKey<String>('run-card-${card.runId}'),
        margin: EdgeInsets.zero,
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                card.triggerName,
                style: theme.textTheme.titleSmall,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              const SizedBox(height: 2),
              Text('$why, $when', style: theme.textTheme.bodySmall),
              if (card.event case final event? when event.items.isNotEmpty)
                Padding(
                  key: ValueKey<String>('run-items-${card.runId}'),
                  padding: const EdgeInsets.only(top: 6),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      for (final TriggerEventItem item in event.items)
                        Text(
                          item.at == null
                              ? item.title
                              : '${item.title}, ${describeMoment(DateTime.parse(item.at!), now: clock())}',
                          style: theme.textTheme.bodyMedium,
                        ),
                    ],
                  ),
                ),
              if (status != null) ...<Widget>[
                const SizedBox(height: 6),
                Row(
                  children: <Widget>[
                    Icon(status.$2, size: 16, color: status.$3),
                    const SizedBox(width: 6),
                    Text(
                      status.$1,
                      style: theme.textTheme.labelLarge?.copyWith(
                        color: status.$3,
                      ),
                    ),
                  ],
                ),
                if (known!.failed && known.error != null) ...<Widget>[
                  const SizedBox(height: 4),
                  Text(
                    known.error!,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: colors.error,
                    ),
                  ),
                ],
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// The card for a due time that did not run, in a Trigger's Thread. A missed
/// one asks "Run now / Skip" while its [run] is still `missed`; afterwards it
/// says how it was answered. A skipped one (the previous run was still going)
/// only says so. [run] is null while the runs list has not been read yet.
class TriggerNoteCardView extends StatelessWidget {
  const TriggerNoteCardView({
    super.key,
    required this.card,
    required this.run,
    this.onRunNow,
    this.onSkip,
  });

  final TriggerNoteCard card;
  final TriggerRun? run;
  final VoidCallback? onRunNow;
  final VoidCallback? onSkip;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme colors = theme.colorScheme;
    final TriggerRun? known = run;
    final bool open = card.missed && known != null && known.missed;
    final String? answer = !card.missed
        ? 'Skipped'
        : known == null || known.missed
        ? null
        : known.skipped
        ? 'Skipped'
        : 'Run now';
    return Semantics(
      container: true,
      label: '${card.text}${answer == null ? '' : ' $answer'}',
      excludeSemantics: !open,
      child: Card(
        key: ValueKey<String>('note-card-${card.runId}'),
        margin: EdgeInsets.zero,
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Icon(
                    card.missed
                        ? PhosphorIconsLight.warningCircle
                        : PhosphorIconsLight.hourglass,
                    size: 18,
                    color: card.missed
                        ? colors.tertiary
                        : colors.onSurfaceVariant,
                  ),
                  const SizedBox(width: 8),
                  Expanded(child: Text(card.text)),
                ],
              ),
              if (answer != null) ...<Widget>[
                const SizedBox(height: 6),
                Text(
                  answer,
                  key: ValueKey<String>('note-answer-${card.runId}'),
                  style: theme.textTheme.labelLarge?.copyWith(
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ],
              if (open) ...<Widget>[
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: <Widget>[
                    FilledButton(
                      key: ValueKey<String>('note-run-${card.runId}'),
                      onPressed: onRunNow,
                      child: const Text('Run now'),
                    ),
                    OutlinedButton(
                      key: ValueKey<String>('note-skip-${card.runId}'),
                      onPressed: onSkip,
                      child: const Text('Skip'),
                    ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// Heads a Trigger's Thread: what it is, with Run now, Edit, Pause or Resume,
/// and Delete.
class TriggerHeader extends StatelessWidget {
  const TriggerHeader({
    super.key,
    required this.trigger,
    required this.onRunNow,
    required this.onDelete,
    required this.onEdit,
    required this.onTogglePause,
    this.onRegenerateToken,
  });

  final Trigger trigger;

  /// Replaces a webhook Trigger's token; the button shows only for one.
  final VoidCallback? onRegenerateToken;
  final VoidCallback onRunNow;
  final VoidCallback onDelete;
  final VoidCallback onEdit;

  /// Pauses the Trigger, or resumes it when it is paused.
  final VoidCallback onTogglePause;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              const Icon(PhosphorIconsLight.clock, size: 18),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  '${trigger.name}: ${trigger.agentName}, ${describeSource(trigger)}'
                  '${trigger.paused ? ' (paused${trigger.pausedReason == null ? '' : ': ${trigger.pausedReason}'})' : ''}',
                  style: theme.textTheme.labelLarge,
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Wrap(
            spacing: 8,
            children: <Widget>[
              OutlinedButton(
                key: const ValueKey<String>('trigger-run-now'),
                onPressed: trigger.paused ? null : onRunNow,
                child: const Text('Run now'),
              ),
              OutlinedButton(
                key: const ValueKey<String>('trigger-edit'),
                onPressed: onEdit,
                child: const Text('Edit'),
              ),
              OutlinedButton(
                key: const ValueKey<String>('trigger-pause'),
                onPressed: onTogglePause,
                child: Text(trigger.paused ? 'Resume' : 'Pause'),
              ),
              if (trigger.isWebhook && onRegenerateToken != null)
                OutlinedButton(
                  key: const ValueKey<String>('trigger-regenerate-token'),
                  onPressed: onRegenerateToken,
                  child: const Text('New token'),
                ),
              TextButton(
                key: const ValueKey<String>('trigger-delete'),
                onPressed: onDelete,
                child: const Text('Delete'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// Stands in for the composer in a Trigger's Thread.
class TriggerThreadNote extends StatelessWidget {
  const TriggerThreadNote({super.key});

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      top: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
        child: Text(
          'Read-only: the runs of this Trigger and the Agent\'s replies.',
          style: Theme.of(context).textTheme.bodySmall,
          textAlign: TextAlign.center,
        ),
      ),
    );
  }
}

/// A finished Trigger run's card posted in the Main Agent's Thread, linking
/// back to the Trigger's Thread.
class TriggerResultCardView extends StatelessWidget {
  const TriggerResultCardView({super.key, required this.card, this.onOpen});

  final TriggerResultCard card;
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme colors = theme.colorScheme;
    final DateTime? finished = DateTime.tryParse(card.finishedAt)?.toLocal();
    final String title = finished == null
        ? card.triggerName
        : '${card.triggerName} · ${formatClock(finished.hour, finished.minute)}';
    final bool failed = card.status == 'failed';
    return Card(
      key: ValueKey<String>('trigger-result-card-${card.runId}'),
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(
                  failed
                      ? PhosphorIconsLight.warningCircle
                      : PhosphorIconsLight.clock,
                  size: 16,
                  color: failed ? colors.error : colors.primary,
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    title,
                    style: theme.textTheme.titleSmall,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ],
            ),
            if (card.text.isNotEmpty) ...<Widget>[
              const SizedBox(height: 6),
              Text(
                card.text,
                style: failed
                    ? theme.textTheme.bodyMedium?.copyWith(color: colors.error)
                    : theme.textTheme.bodyMedium,
              ),
            ],
            if (onOpen != null) ...<Widget>[
              const SizedBox(height: 4),
              TextButton(
                key: ValueKey<String>('trigger-card-open-${card.runId}'),
                onPressed: onOpen,
                child: const Text('Open Trigger'),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// Pending Follow-ups scheduled in the open Thread, each with a Cancel button.
class PendingFollowUpsBar extends StatelessWidget {
  const PendingFollowUpsBar({
    super.key,
    required this.followUps,
    required this.onCancel,
    this.clock = DateTime.now,
  });

  final List<FollowUp> followUps;
  final ValueChanged<FollowUp> onCancel;
  final DateTime Function() clock;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final DateTime now = clock();
    return Column(
      key: const ValueKey<String>('pending-follow-ups'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        for (final FollowUp item in followUps) ...<Widget>[
          Card(
            key: ValueKey<String>('follow-up-${item.id}'),
            margin: const EdgeInsets.only(bottom: 8),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(
                children: <Widget>[
                  const Icon(PhosphorIconsLight.clock, size: 16),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          'Follow-up: ${describeMoment(DateTime.parse(item.dueAt), now: now)}',
                          style: theme.textTheme.labelMedium,
                        ),
                        Text(
                          item.note,
                          style: theme.textTheme.bodySmall,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                    ),
                  ),
                  TextButton(
                    key: ValueKey<String>('follow-up-cancel-${item.id}'),
                    onPressed: () => onCancel(item),
                    child: const Text('Cancel'),
                  ),
                ],
              ),
            ),
          ),
        ],
      ],
    );
  }
}
