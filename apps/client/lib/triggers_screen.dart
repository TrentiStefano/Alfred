import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'profile_client.dart';
import 'trigger_notify_section.dart';
import 'triggers.dart';

/// Triggers: the Profile's Agents working on instructions at a daily time.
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
                'A Trigger has an Agent work on your instructions at a time '
                'you choose, every day.',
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
                '${trigger.agentName}, daily ${trigger.time}\n'
                '${describeNextRun(trigger, now: now)}',
              ),
              isThreeLine: true,
              trailing: Text(
                describeLastResult(trigger),
                style: theme.textTheme.bodySmall?.copyWith(
                  color: trigger.lastRun?.failed ?? false
                      ? theme.colorScheme.error
                      : theme.colorScheme.onSurfaceVariant,
                ),
              ),
              onTap: () => widget.onOpen(trigger),
            ),
          ),
      ],
    );
  }
}

/// Adds a Trigger: name, Agent, instructions and a daily time.
class TriggerForm extends StatefulWidget {
  const TriggerForm({super.key, required this.profiles, required this.token});

  final ProfileClient profiles;
  final String token;

  @override
  State<TriggerForm> createState() => _TriggerFormState();
}

class _TriggerFormState extends State<TriggerForm> {
  final TextEditingController _name = TextEditingController();
  final TextEditingController _instructions = TextEditingController();
  List<AgentSummary> _agents = const <AgentSummary>[];
  String? _agentId;
  TimeOfDay _time = const TimeOfDay(hour: 8, minute: 0);
  String _notify = 'always';
  bool _showContent = false;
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

  Future<void> _pickTime() async {
    final TimeOfDay? picked = await showTimePicker(
      context: context,
      initialTime: _time,
    );
    if (picked != null) setState(() => _time = picked);
  }

  bool get _valid =>
      _name.text.trim().isNotEmpty &&
      _instructions.text.trim().isNotEmpty &&
      _agentId != null;

  Future<void> _save() async {
    setState(() {
      _submitted = true;
      _error = null;
    });
    if (!_valid) return;
    setState(() => _busy = true);
    try {
      final Trigger created = await widget.profiles.createTrigger(
        widget.token,
        name: _name.text.trim(),
        agentId: _agentId!,
        instructions: _instructions.text.trim(),
        time: formatClock(_time.hour, _time.minute),
        notify: _notify,
        showContent: _showContent,
      );
      if (mounted) Navigator.of(context).pop(created);
    } on ProfileRequestFailure catch (failure) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = switch (failure.code) {
          'unknown_agent' => 'That Agent is not one of yours any more.',
          'invalid_request' =>
            'The Trigger was not accepted. Check the name (up to 80 '
                'characters) and the instructions (up to 4000).',
          _ => 'Could not add the Trigger.',
        };
      });
    } on Object {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = 'Could not add the Trigger.';
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Add Trigger'),
      content: SizedBox(
        width: 480,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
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
              OutlinedButton.icon(
                key: const ValueKey<String>('trigger-time'),
                icon: const Icon(PhosphorIconsLight.clock),
                label: Text(
                  'Every day at ${formatClock(_time.hour, _time.minute)}',
                ),
                onPressed: () => unawaited(_pickTime()),
              ),
              const SizedBox(height: 16),
              TriggerNotifySection(
                notify: _notify,
                showContent: _showContent,
                onNotify: (String value) => setState(() => _notify = value),
                onShowContent: (bool value) =>
                    setState(() => _showContent = value),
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
          child: const Text('Add'),
        ),
      ],
    );
  }
}
