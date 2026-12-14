import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'profile_client.dart';
import 'trigger_schedule_fields.dart';
import 'trigger_templates.dart';
import 'trigger_notify_section.dart';
import 'trigger_alfred_event_fields.dart';
import 'trigger_event_picker.dart';
import 'trigger_webhook_section.dart';
import 'triggers.dart';

/// Triggers: the Profile's Agents working on instructions on a schedule.
/// Lists each with its next run and last result; tapping one opens its Thread.
class TriggersScreen extends StatefulWidget {
  const TriggersScreen({
    super.key,
    required this.profiles,
    required this.token,
    required this.onBack,
    required this.onOpen,
    this.clock = DateTime.now,
  });

  final ProfileClient profiles;
  final String token;
  final VoidCallback onBack;

  /// Opens a Trigger's Thread.
  final ValueChanged<Trigger> onOpen;

  /// The current time, for "Next: today 07:30".
  final DateTime Function() clock;

  @override
  State<TriggersScreen> createState() => _TriggersScreenState();
}

class _TriggersScreenState extends State<TriggersScreen> {
  List<Trigger>? _triggers;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    try {
      final List<Trigger> triggers = await widget.profiles.loadTriggers(
        widget.token,
      );
      if (mounted) {
        setState(() {
          _triggers = triggers;
          _error = null;
        });
      }
    } on Object {
      if (mounted) setState(() => _error = 'Could not load the Triggers.');
    }
  }

  Future<void> _add() async {
    final Trigger? created = await showDialog<Trigger>(
      context: context,
      builder: (BuildContext dialog) =>
          TriggerForm(profiles: widget.profiles, token: widget.token),
    );
    if (created != null) await _load();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      key: const ValueKey<String>('triggers-page'),
      appBar: AppBar(
        leading: IconButton(
          tooltip: 'Back',
          icon: const Icon(PhosphorIconsLight.arrowLeft),
          onPressed: widget.onBack,
        ),
        title: const Text('Triggers'),
        actions: <Widget>[
          IconButton(
            key: const ValueKey<String>('trigger-add'),
            tooltip: 'Add Trigger',
            icon: const Icon(PhosphorIconsLight.plus),
            onPressed: () => unawaited(_add()),
          ),
        ],
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 720),
          child: _body(context),
        ),
      ),
    );
  }

  Widget _body(BuildContext context) {
    final List<Trigger>? triggers = _triggers;
    if (triggers == null) {
      if (_error == null) {
        return const Center(child: CircularProgressIndicator());
      }
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text(_error!),
            const SizedBox(height: 12),
            OutlinedButton(
              onPressed: () {
                setState(() => _error = null);
                unawaited(_load());
              },
              child: const Text('Retry'),
            ),
          ],
        ),
      );
    }
    if (triggers.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                'No Triggers yet',
                style: Theme.of(context).textTheme.titleMedium,
              ),
              const SizedBox(height: 8),
              const Text(
                'A Trigger has an Agent work on your instructions on a schedule '
                'you choose, or when something happens in a Connector, such as '
                'an event about to start.',
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 16),
              FilledButton(
                onPressed: () => unawaited(_add()),
                child: const Text('Add a Trigger'),
              ),
            ],
          ),
        ),
      );
    }
    final DateTime now = widget.clock();
    final ThemeData theme = Theme.of(context);
    return ListView(
      padding: const EdgeInsets.all(16),
      children: <Widget>[
        for (final Trigger trigger in triggers)
          Card(
            child: ListTile(
              key: ValueKey<String>('trigger-${trigger.id}'),
              title: Text(trigger.name),
              subtitle: Text(
                '${trigger.agentName}, ${describeSource(trigger)}\n'
                '${describeNextRun(trigger, now: now)}'
                '${trigger.pausedReason == null ? '' : '\n${trigger.pausedReason}'}',
              ),
              isThreeLine: true,
              trailing: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.end,
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  Text(
                    describeLastResult(trigger),
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: trigger.lastRun?.failed ?? false
                          ? theme.colorScheme.error
                          : theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                  if (trigger.paused)
                    Text(
                      'Paused',
                      style: theme.textTheme.labelMedium?.copyWith(
                        color: theme.colorScheme.primary,
                      ),
                    ),
                  if (trigger.finished)
                    Text('Finished', style: theme.textTheme.labelMedium),
                ],
              ),
              onTap: () => widget.onOpen(trigger),
            ),
          ),
      ],
    );
  }
}

/// Adds a Trigger, or changes [trigger]: name, Agent, instructions and a
/// schedule of any kind. Pops the saved Trigger.
class TriggerForm extends StatefulWidget {
  const TriggerForm({
    super.key,
    required this.profiles,
    required this.token,
    this.trigger,
  });

  final ProfileClient profiles;
  final String token;

  /// The Trigger being edited; null when adding one.
  final Trigger? trigger;

  @override
  State<TriggerForm> createState() => _TriggerFormState();
}

class _TriggerFormState extends State<TriggerForm> {
  late final TextEditingController _name = TextEditingController(
    text: widget.trigger?.name,
  );
  late final TextEditingController _instructions = TextEditingController(
    text: widget.trigger?.instructions,
  );
  List<AgentSummary> _agents = const <AgentSummary>[];
  late String? _agentId = widget.trigger?.agentId;
  late TriggerSchedule? _schedule =
      widget.trigger?.schedule ??
      const TriggerSchedule(kind: 'daily', time: '08:00');
  late String _notify = widget.trigger?.notify ?? 'always';
  late bool _showContent = widget.trigger?.showContent ?? false;

  /// Whether the Trigger waits for a Connector event rather than a schedule,
  /// and the event picked so far.
  late bool _onEvent =
      widget.trigger?.event != null || widget.trigger?.alfredEvent != null;

  /// Whether the Trigger waits for a call to its webhook address.
  late bool _onWebhook = widget.trigger?.isWebhook ?? false;

  /// Which source the form is set to, as the source chips name it.
  String get _source => _onWebhook
      ? 'webhook'
      : _onAlfred
      ? 'alfred'
      : _onEvent
      ? 'event'
      : 'schedule';
  TriggerEventChoice? _event;

  /// Whether the Trigger waits for one of Alfred's own events (New
  /// Attachment), and the choice made.
  late bool _onAlfred = widget.trigger?.alfredEvent != null;
  TriggerAlfredEventChoice _alfredEvent = const TriggerAlfredEventChoice();
  late bool _postInMainChat = widget.trigger?.postInMainChat ?? false;

  /// Bumped when a template replaces the schedule, so its fields start over.
  int _scheduleEpoch = 0;
  bool _submitted = false;
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_loadAgents());
  }

  @override
  void dispose() {
    _name.dispose();
    _instructions.dispose();
    super.dispose();
  }

  void _applyTemplate(TriggerTemplate template) {
    setState(() {
      _name.text = template.name;
      _instructions.text = template.instructions;
      _onEvent = false;
      _onWebhook = false;
      _schedule = template.schedule;
      _notify = template.notify;
      _showContent = false;
      _scheduleEpoch++;
    });
  }

  Future<void> _loadAgents() async {
    try {
      final List<AgentSummary> agents = await widget.profiles.loadAgents(
        widget.token,
      );
      if (mounted) setState(() => _agents = agents);
    } on Object {
      if (mounted) setState(() => _error = 'Could not load your Agents.');
    }
  }

  bool get _valid =>
      _name.text.trim().isNotEmpty &&
      _instructions.text.trim().isNotEmpty &&
      _agentId != null &&
      (_onWebhook ||
          (_onEvent
              ? (widget.trigger != null || _onAlfred || _event != null)
              : _schedule != null));

  Future<void> _save() async {
    setState(() {
      _submitted = true;
      _error = null;
    });
    if (!_valid) return;
    setState(() => _busy = true);
    try {
      final Trigger? editing = widget.trigger;
      final Trigger saved = editing == null
          ? await widget.profiles.createTrigger(
              widget.token,
              name: _name.text.trim(),
              agentId: _agentId!,
              instructions: _instructions.text.trim(),
              schedule: _onEvent || _onWebhook ? null : _schedule,
              event: _onEvent && !_onAlfred && !_onWebhook ? _event : null,
              alfredEvent: _onAlfred && !_onWebhook ? _alfredEvent : null,
              webhook: _onWebhook,
              notify: _notify,
              showContent: _showContent,
              postInMainChat: _postInMainChat,
            )
          : await widget.profiles.updateTrigger(
              widget.token,
              editing.id,
              name: _name.text.trim(),
              agentId: _agentId,
              instructions: _instructions.text.trim(),
              schedule: _onEvent || _onWebhook ? null : _schedule,
              notify: _notify,
              showContent: _showContent,
              postInMainChat: _postInMainChat,
            );
      // A new webhook Trigger's address and token are shown once, here.
      if (editing == null &&
          saved.webhookPath != null &&
          saved.webhookToken != null &&
          mounted) {
        await showWebhookTokenDialog(
          context,
          url: widget.profiles.webhookUrl(saved.webhookPath!),
          token: saved.webhookToken!,
        );
      }
      if (mounted) Navigator.of(context).pop(saved);
    } on ProfileRequestFailure catch (failure) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = switch (failure.code) {
          'unknown_agent' => 'That Agent is not one of yours any more.',
          'connector_not_available' =>
            'That Connector is not available to you or to that Agent.',
          'unknown_event' ||
          'invalid_parameter' ||
          'invalid_minutes' => 'That event is not available. Pick it again.',
          'trigger_limit' =>
            'You have reached the limit of 50 Triggers. Delete one '
                'before adding another.',
          'invalid_request' =>
            'The Trigger was not accepted. Check the name (up to 80 '
                'characters) and the instructions (up to 4000).',
          _ => 'Could not save the Trigger.',
        };
      });
    } on Object {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = 'Could not save the Trigger.';
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(widget.trigger == null ? 'Add Trigger' : 'Edit Trigger'),
      content: SizedBox(
        width: 480,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              if (widget.trigger == null) ...<Widget>[
                TriggerTemplatePicker(onPicked: _applyTemplate),
                const SizedBox(height: 12),
              ],
              TextField(
                key: const ValueKey<String>('trigger-name'),
                controller: _name,
                decoration: InputDecoration(
                  labelText: 'Name',
                  errorText: _submitted && _name.text.trim().isEmpty
                      ? 'Give the Trigger a name.'
                      : null,
                ),
                onChanged: (_) => setState(() {}),
              ),
              const SizedBox(height: 12),
              // An edited Trigger's Agent shows once the Agents are known.
              if (widget.trigger == null || _agents.isNotEmpty)
                DropdownButtonFormField<String>(
                  key: const ValueKey<String>('trigger-agent'),
                  initialValue: _agentId,
                  isExpanded: true,
                  decoration: InputDecoration(
                    labelText: 'Agent',
                    errorText: _submitted && _agentId == null
                        ? 'Choose an Agent.'
                        : null,
                  ),
                  items: <DropdownMenuItem<String>>[
                    for (final AgentSummary agent in _agents)
                      DropdownMenuItem<String>(
                        value: agent.id,
                        child: Text(agent.appearance.name),
                      ),
                  ],
                  onChanged: (String? id) => setState(() => _agentId = id),
                ),
              const SizedBox(height: 12),
              TextField(
                key: const ValueKey<String>('trigger-instructions'),
                controller: _instructions,
                minLines: 3,
                maxLines: 8,
                decoration: InputDecoration(
                  labelText: 'Instructions',
                  alignLabelWithHint: true,
                  errorText: _submitted && _instructions.text.trim().isEmpty
                      ? 'Write what the Agent should do.'
                      : null,
                ),
                onChanged: (_) => setState(() {}),
              ),
              const SizedBox(height: 12),
              if (widget.trigger == null) ...<Widget>[
                // Chips wrap onto a second line on a phone, where four segments don't fit.
                Wrap(
                  key: const ValueKey<String>('trigger-source'),
                  spacing: 8,
                  runSpacing: 8,
                  children: <Widget>[
                    for (final (String value, String label)
                        in const <(String, String)>[
                          ('schedule', 'Schedule'),
                          ('event', 'Connector event'),
                          ('alfred', 'New Attachment'),
                          ('webhook', 'Webhook'),
                        ])
                      ChoiceChip(
                        key: ValueKey<String>('trigger-source-$value'),
                        label: Text(label),
                        selected: _source == value,
                        onSelected: (_) => setState(() {
                          _onAlfred = value == 'alfred';
                          _onEvent = value == 'event' || _onAlfred;
                          _onWebhook = value == 'webhook';
                        }),
                      ),
                  ],
                ),
                const SizedBox(height: 12),
              ],
              if (_onWebhook) ...<Widget>[
                if (widget.trigger == null) const TriggerWebhookNote(),
              ] else if (!_onEvent)
                TriggerScheduleFields(
                  key: ValueKey<String>('schedule-$_scheduleEpoch'),
                  initial: _scheduleEpoch == 0
                      ? widget.trigger?.schedule
                      : _schedule,
                  showErrors: _submitted,
                  onChanged: (TriggerSchedule? schedule) =>
                      setState(() => _schedule = schedule),
                )
              else if (_onAlfred)
                TriggerAttachmentFilterField(
                  key: const ValueKey<String>('trigger-attachment-filter'),
                  filter:
                      widget.trigger?.alfredEvent?.filter ??
                      _alfredEvent.filter,
                  enabled: widget.trigger == null,
                  onChanged: (String filter) => setState(
                    () =>
                        _alfredEvent = TriggerAlfredEventChoice(filter: filter),
                  ),
                )
              else if (widget.trigger == null)
                TriggerEventPicker(
                  profiles: widget.profiles,
                  token: widget.token,
                  onChanged: (TriggerEventChoice? event) =>
                      setState(() => _event = event),
                ),
              const SizedBox(height: 16),
              TriggerNotifySection(
                key: ValueKey<String>('notify-$_scheduleEpoch'),
                notify: _notify,
                showContent: _showContent,
                onNotify: (String value) => setState(() => _notify = value),
                onShowContent: (bool value) =>
                    setState(() => _showContent = value),
              ),
              const SizedBox(height: 8),
              SwitchListTile(
                key: const ValueKey<String>('trigger-post-main-chat'),
                contentPadding: EdgeInsets.zero,
                title: const Text('Also post in the main chat'),
                value: _postInMainChat,
                onChanged: (bool value) =>
                    setState(() => _postInMainChat = value),
              ),
              if (_error case final String error) ...<Widget>[
                const SizedBox(height: 12),
                Text(
                  error,
                  key: const ValueKey<String>('trigger-error'),
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ],
            ],
          ),
        ),
      ),
      actions: <Widget>[
        TextButton(
          onPressed: _busy ? null : () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
        FilledButton(
          key: const ValueKey<String>('trigger-save'),
          onPressed: _busy ? null : () => unawaited(_save()),
          child: Text(widget.trigger == null ? 'Add' : 'Save'),
        ),
      ],
    );
  }
}
