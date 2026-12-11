import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'profile_client.dart';

/// The add/edit Connector dialog on Settings → Connectors. The token is a
/// password field that never shows the stored token: on edit it can only be
/// replaced. Pops `true` once the Connector was saved.
class ConnectorForm extends StatefulWidget {
  const ConnectorForm({
    super.key,
    required this.profiles,
    required this.token,
    required this.entry,
    required this.members,
  });

  final ProfileClient profiles;
  final String token;

  /// The Connector being edited, or null for a new one.
  final ConnectorEntry? entry;

  /// The usernames of the Profiles besides the Owner.
  final List<String> members;

  @override
  State<ConnectorForm> createState() => _ConnectorFormState();
}

class _ConnectorFormState extends State<ConnectorForm> {
  late final TextEditingController _name = TextEditingController(
    text: widget.entry?.name ?? '',
  );
  late final TextEditingController _url = TextEditingController(
    text: widget.entry?.url ?? '',
  );
  final TextEditingController _secret = TextEditingController();
  late final Set<String> _allowed = <String>{...?widget.entry?.profiles};
  bool _busy = false;
  String? _testMessage;
  String? _error;

  @override
  void dispose() {
    _name.dispose();
    _url.dispose();
    _secret.dispose();
    super.dispose();
  }

  String _describe(ConnectorTestResult result) => switch (result.result) {
    'ok' =>
      'Connected. ${result.tools.length} '
          'Tool${result.tools.length == 1 ? '' : 's'}'
          '${result.tools.isEmpty ? '' : ': ${result.tools.join(', ')}'}.',
    'unreachable' => "Can't reach the server. Check the URL.",
    'token_rejected' => 'The server rejected the token.',
    'not_mcp' => 'The URL answered, but it is not an MCP server.',
    final String other => other,
  };

  Future<void> _test() async {
    setState(() {
      _busy = true;
      _testMessage = null;
    });
    String message;
    try {
      final ConnectorTestResult result = await widget.profiles.testConnector(
        widget.token,
        url: _url.text.trim(),
        connectorToken: _secret.text.trim(),
        id: widget.entry?.id,
      );
      message = _describe(result);
    } on ProfileRequestFailure catch (failure) {
      message = failure.status == 400
          ? 'Enter a full http or https URL.'
          : 'Could not test the connection.';
    } on Object {
      message = 'Could not test the connection.';
    }
    if (mounted) {
      setState(() {
        _busy = false;
        _testMessage = message;
      });
    }
  }

  Future<void> _save() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    final List<String> profiles = widget.members
        .where(_allowed.contains)
        .toList(growable: false);
    try {
      final ConnectorEntry? entry = widget.entry;
      if (entry == null) {
        await widget.profiles.createConnector(
          widget.token,
          name: _name.text.trim(),
          url: _url.text.trim(),
          connectorToken: _secret.text.trim(),
          profiles: profiles,
        );
      } else {
        await widget.profiles.updateConnector(
          widget.token,
          entry.id,
          name: _name.text.trim(),
          url: _url.text.trim(),
          connectorToken: _secret.text.trim(),
          profiles: profiles,
        );
      }
      if (mounted) Navigator.of(context).pop(true);
    } on ProfileRequestFailure catch (failure) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = switch (failure.code) {
          'config_invalid' =>
            'connectors.yaml is not valid. Fix the file first.',
          'invalid_connector' => 'Check the name and the URL.',
          'name_in_use' => 'Another Connector already has this name.',
          'unknown_profile' => 'One of the Profiles does not exist.',
          _ => 'Could not save the Connector.',
        };
      });
    } on Object {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = 'Could not save the Connector.';
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ConnectorEntry? entry = widget.entry;
    return AlertDialog(
      title: Text(entry == null ? 'Add Connector' : 'Edit Connector'),
      scrollable: true,
      content: SizedBox(
        width: 420,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            TextField(
              key: const ValueKey<String>('connector-name'),
              controller: _name,
              decoration: const InputDecoration(labelText: 'Name'),
            ),
            const SizedBox(height: 12),
            TextField(
              key: const ValueKey<String>('connector-url'),
              controller: _url,
              keyboardType: TextInputType.url,
              decoration: const InputDecoration(labelText: 'URL'),
            ),
            const SizedBox(height: 12),
            TextField(
              key: const ValueKey<String>('connector-token'),
              controller: _secret,
              obscureText: true,
              enableSuggestions: false,
              autocorrect: false,
              decoration: InputDecoration(
                labelText: 'Token',
                helperText: entry != null && entry.hasSecret
                    ? 'Leave empty to keep the current token'
                    : null,
              ),
            ),
            if (widget.members.isNotEmpty) ...<Widget>[
              const SizedBox(height: 16),
              Text(
                'Profiles that may use it',
                style: theme.textTheme.titleSmall,
              ),
              Text(
                'You always can. Nobody else does until you tick them.',
                style: theme.textTheme.bodySmall,
              ),
              for (final String member in widget.members)
                CheckboxListTile(
                  key: ValueKey<String>('connector-profile-$member'),
                  contentPadding: EdgeInsets.zero,
                  controlAffinity: ListTileControlAffinity.leading,
                  title: Text(member),
                  value: _allowed.contains(member),
                  onChanged: (bool? value) => setState(() {
                    if (value ?? false) {
                      _allowed.add(member);
                    } else {
                      _allowed.remove(member);
                    }
                  }),
                ),
            ],
            const SizedBox(height: 12),
            OutlinedButton(
              key: const ValueKey<String>('connector-test'),
              onPressed: _busy ? null : () => unawaited(_test()),
              child: const Text('Test connection'),
            ),
            if (_testMessage != null) ...<Widget>[
              const SizedBox(height: 8),
              Text(
                _testMessage!,
                key: const ValueKey<String>('connector-test-result'),
              ),
            ],
            if (_error != null) ...<Widget>[
              const SizedBox(height: 8),
              Text(_error!, style: TextStyle(color: theme.colorScheme.error)),
            ],
          ],
        ),
      ),
      actions: <Widget>[
        TextButton(
          onPressed: _busy ? null : () => Navigator.of(context).pop(false),
          child: const Text('Cancel'),
        ),
        FilledButton(
          key: const ValueKey<String>('connector-save'),
          onPressed: _busy ? null : () => unawaited(_save()),
          child: const Text('Save'),
        ),
      ],
    );
  }
}
