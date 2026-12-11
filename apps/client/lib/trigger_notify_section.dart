/// The "Notify me" part of the Trigger form.
library;

import 'package:material_ui/material_ui.dart';

/// What a Trigger's notification choices are, as the form words them.
const Map<String, String> notifyChoices = <String, String>{
  'always': 'Every time it runs',
  'agent': 'Only when the Agent decides',
  'never': 'Never',
};

/// "Notify me" and "Show the content in the notification", as their own
/// section of the form.
class TriggerNotifySection extends StatelessWidget {
  const TriggerNotifySection({
    super.key,
    required this.notify,
    required this.showContent,
    required this.onNotify,
    required this.onShowContent,
  });

  /// `always`, `agent` or `never`.
  final String notify;
  final bool showContent;
  final ValueChanged<String> onNotify;
  final ValueChanged<bool> onShowContent;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        DropdownButtonFormField<String>(
          key: const ValueKey<String>('trigger-notify'),
          initialValue: notify,
          isExpanded: true,
          decoration: const InputDecoration(labelText: 'Notify me'),
          items: <DropdownMenuItem<String>>[
            for (final MapEntry<String, String> choice in notifyChoices.entries)
              DropdownMenuItem<String>(
                value: choice.key,
                child: Text(choice.value),
              ),
          ],
          onChanged: (String? value) {
            if (value != null) onNotify(value);
          },
        ),
        SwitchListTile(
          key: const ValueKey<String>('trigger-show-content'),
          contentPadding: EdgeInsets.zero,
          title: const Text('Show the content in the notification'),
          subtitle: const Text(
            'Off: it only says the Trigger is ready, so nothing private '
            'shows on the lock screen.',
          ),
          value: showContent,
          onChanged: notify == 'never' ? null : onShowContent,
        ),
      ],
    );
  }
}
