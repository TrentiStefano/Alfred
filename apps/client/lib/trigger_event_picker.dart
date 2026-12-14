import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import 'profile_client.dart';
import 'triggers.dart';

/// The form's way to pick a Connector event: one of the Connectors the Profile
/// may use, one of its named events, the minutes some events take, and how
/// often to check (never more often than every [kMinPollMinutes] minutes).
/// Reports the choice, or null while it is not complete.
class TriggerEventPicker extends StatefulWidget {
  const TriggerEventPicker({
    super.key,
    required this.profiles,
    required this.token,
    required this.onChanged,
  });

  final ProfileClient profiles;
  final String token;
  final ValueChanged<TriggerEventChoice?> onChanged;

  @override
  State<TriggerEventPicker> createState() => _TriggerEventPickerState();
}

class _TriggerEventPickerState extends State<TriggerEventPicker> {
  final TextEditingController _minutes = TextEditingController();
  final TextEditingController _interval = TextEditingController(text: '15');
  final TextEditingController _parameter = TextEditingController();
  List<ConnectorEvents>? _connectors;
  String? _error;
  String? _connectorId;
  String? _eventKey;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _minutes.dispose();
    _interval.dispose();
    _parameter.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final List<ConnectorEvents> connectors = await widget.profiles
          .loadTriggerEvents(widget.token);
      if (mounted) setState(() => _connectors = connectors);
    } on Object {
      if (mounted) setState(() => _error = 'Could not load the Connectors.');
    }
  }

  ConnectorEvents? get _connector {
    for (final ConnectorEvents connector in _connectors ?? const []) {
      if (connector.connectorId == _connectorId) return connector;
    }
    return null;
  }

  NamedEvent? get _event {
    for (final NamedEvent event in _connector?.events ?? const []) {
      if (event.key == _eventKey) return event;
    }
    return null;
  }

  int? get _intervalValue => int.tryParse(_interval.text.trim());

  String? get _intervalError {
    final int? value = _intervalValue;
    if (value == null) return 'Enter a number of minutes.';
    if (value < kMinPollMinutes) {
      return 'Checking more often than every $kMinPollMinutes minutes is '
          'not allowed.';
    }
    return null;
  }

  String? get _minutesError {
    final NamedEvent? event = _event;
    if (event == null || !event.takesMinutes) return null;
    final int? value = int.tryParse(_minutes.text.trim());
    if (value == null ||
        value < event.minMinutes! ||
        value > event.maxMinutes!) {
      return 'Enter ${event.minMinutes} to ${event.maxMinutes} minutes.';
    }
    return null;
  }

  String? get _parameterError {
    final NamedEvent? event = _event;
    if (event == null || !event.takesParameter) return null;
    return _parameter.text.trim().isEmpty
        ? 'Enter the ${event.parameterLabel!.toLowerCase()}.'
        : null;
  }

  void _report() {
    final NamedEvent? event = _event;
    final ConnectorEvents? connector = _connector;
    final bool complete =
        event != null &&
        connector != null &&
        _intervalError == null &&
        _minutesError == null &&
        _parameterError == null;
    widget.onChanged(
      complete
          ? TriggerEventChoice(
              connectorId: connector.connectorId,
              key: event.key,
              intervalMinutes: _intervalValue!,
              minutes: event.takesMinutes
                  ? int.parse(_minutes.text.trim())
                  : null,
              parameter: event.takesParameter ? _parameter.text.trim() : null,
            )
          : null,
    );
  }

  @override
  Widget build(BuildContext context) {
    final List<ConnectorEvents>? connectors = _connectors;
    if (connectors == null) {
      return _error == null
          ? const Center(child: CircularProgressIndicator())
          : Text(
              _error!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            );
    }
    if (connectors.isEmpty) {
      return const Text(
        key: ValueKey<String>('trigger-no-events'),
        'None of your Connectors has events to watch. Ask the Owner to '
        'connect Calendar and let you use it.',
      );
    }
    final NamedEvent? event = _event;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        DropdownButtonFormField<String>(
          key: const ValueKey<String>('trigger-connector'),
          initialValue: _connectorId,
          isExpanded: true,
          decoration: const InputDecoration(labelText: 'Connector'),
          items: <DropdownMenuItem<String>>[
            for (final ConnectorEvents connector in connectors)
              DropdownMenuItem<String>(
                value: connector.connectorId,
                child: Text(connector.connectorName),
              ),
          ],
          onChanged: (String? id) {
            setState(() {
              _connectorId = id;
              _eventKey = null;
              _minutes.clear();
              _parameter.clear();
            });
            _report();
          },
        ),
        const SizedBox(height: 12),
        DropdownButtonFormField<String>(
          // A new Connector starts a new list of events.
          key: ValueKey<String>('trigger-event-${_connectorId ?? 'none'}'),
          initialValue: _eventKey,
          isExpanded: true,
          decoration: const InputDecoration(labelText: 'Event'),
          items: <DropdownMenuItem<String>>[
            for (final NamedEvent named in _connector?.events ?? const [])
              DropdownMenuItem<String>(
                value: named.key,
                child: Text(named.name),
              ),
          ],
          onChanged: _connector == null
              ? null
              : (String? key) {
                  setState(() {
                    _eventKey = key;
                    final NamedEvent? chosen = _event;
                    _minutes.text = chosen?.defaultMinutes?.toString() ?? '';
                    _parameter.clear();
                  });
                  _report();
                },
        ),
        if (event != null && event.takesMinutes) ...<Widget>[
          const SizedBox(height: 12),
          TextField(
            key: const ValueKey<String>('trigger-event-minutes'),
            controller: _minutes,
            keyboardType: TextInputType.number,
            inputFormatters: <TextInputFormatter>[
              FilteringTextInputFormatter.digitsOnly,
            ],
            decoration: InputDecoration(
              labelText: 'Minutes',
              errorText: _minutesError,
            ),
            onChanged: (_) {
              setState(() {});
              _report();
            },
          ),
        ],
        if (event != null && event.takesParameter) ...<Widget>[
          const SizedBox(height: 12),
          TextField(
            key: const ValueKey<String>('trigger-event-parameter'),
            controller: _parameter,
            decoration: InputDecoration(labelText: event.parameterLabel),
            onChanged: (_) {
              setState(() {});
              _report();
            },
          ),
        ],
        const SizedBox(height: 12),
        TextField(
          key: const ValueKey<String>('trigger-poll-interval'),
          controller: _interval,
          keyboardType: TextInputType.number,
          inputFormatters: <TextInputFormatter>[
            FilteringTextInputFormatter.digitsOnly,
          ],
          decoration: InputDecoration(
            labelText: 'Check every (minutes)',
            helperText: 'At least $kMinPollMinutes.',
            errorText: _intervalError,
          ),
          onChanged: (_) {
            setState(() {});
            _report();
          },
        ),
      ],
    );
  }
}
