/// Ready-made Triggers: "Start from a template" in the Add form.
library;

import 'package:material_ui/material_ui.dart';

import 'triggers.dart';

/// What a template fills into the Trigger form; the Profile can change all of it.
class TriggerTemplate {
  const TriggerTemplate({
    required this.id,
    required this.label,
    required this.name,
    required this.instructions,
    required this.schedule,
    required this.notify,
  });

  final String id;

  /// The button's text.
  final String label;
  final String name;
  final String instructions;
  final TriggerSchedule schedule;

  /// `always` or `agent`.
  final String notify;
}

/// The morning Briefing: daily, the reply is the notification.
const TriggerTemplate morningBriefingTemplate = TriggerTemplate(
  id: 'morning-briefing',
  label: 'Morning Briefing',
  name: 'Morning Briefing',
  instructions:
      'Prepare my morning Briefing. Cover today\'s calendar events, my open '
      'to-dos that are due or need attention, and any new documents since '
      'the last Briefing. Use the Connectors available to you, render an '
      'interactive Surface checklist, table, or summary with ui_render when '
      'helpful, keep it short and in plain sentences, and say so when a source '
      'has nothing new.',
  schedule: TriggerSchedule(kind: 'daily', time: '07:30'),
  notify: 'always',
);

/// The check-in: every few hours, it speaks up only when something needs me.
const TriggerTemplate checkInTemplate = TriggerTemplate(
  id: 'check-in',
  label: 'Check-in every N hours',
  name: 'Check-in',
  instructions:
      'Look at what my Connectors show right now: upcoming calendar events, '
      'open to-dos and new documents. If something needs my attention soon, '
      'render a concise interactive Surface summary or checklist with '
      'ui_render if helpful and call the notify tool with one short message '
      'saying what and why. If nothing does, do not call notify and reply with '
      'a one-line summary.',
  schedule: TriggerSchedule(kind: 'hourly', every: 4),
  notify: 'agent',
);

const List<TriggerTemplate> triggerTemplates = <TriggerTemplate>[
  morningBriefingTemplate,
  checkInTemplate,
];

/// The "Start from a template" row above the Add form's fields.
class TriggerTemplatePicker extends StatelessWidget {
  const TriggerTemplatePicker({super.key, required this.onPicked});

  final ValueChanged<TriggerTemplate> onPicked;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          'Start from a template',
          style: Theme.of(context).textTheme.labelLarge,
        ),
        const SizedBox(height: 4),
        Wrap(
          spacing: 8,
          runSpacing: 4,
          children: <Widget>[
            for (final TriggerTemplate template in triggerTemplates)
              ActionChip(
                key: ValueKey<String>('trigger-template-${template.id}'),
                label: Text(template.label),
                onPressed: () => onPicked(template),
              ),
          ],
        ),
      ],
    );
  }
}
