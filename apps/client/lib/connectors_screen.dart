import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'alfred_theme.dart';
import 'connector_form.dart';
import 'profile_client.dart';

String _statusLabel(String status) => switch (status) {
  'connected' => 'Connected',
  'unreachable' => 'Unavailable',
  'token_rejected' => 'Token rejected',
  'not_enabled' => 'Not enabled',
  final String other => other,
};

String _count(int count, String noun) => '$count $noun${count == 1 ? '' : 's'}';

/// Settings → Connectors, for the Owner: every Connector with its status, how
/// many Tools it offers and how many still need a Risk level. The Owner adds,
/// edits, tests and removes Connectors here; SearXNG is built in and can't be
/// edited. A `connectors.yaml` that
/// could not be applied is reported at the top while the last valid set runs.
class ConnectorsScreen extends StatefulWidget {
  const ConnectorsScreen({
    super.key,
    required this.profiles,
    required this.token,
    required this.onBack,
    this.onOpenPermissions,
  });

  final ProfileClient profiles;
  final String token;
  final VoidCallback onBack;

  /// Opens the Permissions page, where Tools get their Risk levels.
  final VoidCallback? onOpenPermissions;

  @override
  State<ConnectorsScreen> createState() => _ConnectorsScreenState();
}

class _ConnectorsScreenState extends State<ConnectorsScreen> {
  ConnectorsPage? _page;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    try {
      final ConnectorsPage page = await widget.profiles.loadConnectors(
        widget.token,
      );
      if (mounted) setState(() => _page = page);
    } on Object {
      if (mounted) {
        setState(() => _error = 'Could not load the Connectors.');
      }
    }
  }

  /// The usernames of the Profiles besides the Owner, for the form.
  Future<List<String>> _memberNames() async {
    try {
      final List<AlfredProfile> all = await widget.profiles.profiles(
        widget.token,
      );
      return all
          .where((AlfredProfile profile) => !profile.owner)
          .map((AlfredProfile profile) => profile.username)
          .toList(growable: false);
    } on Object {
      return <String>[];
    }
  }

  Future<void> _openForm([ConnectorEntry? entry]) async {
    final List<String> members = await _memberNames();
    if (!mounted) return;
    final bool? saved = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialog) => ConnectorForm(
        profiles: widget.profiles,
        token: widget.token,
        entry: entry,
        members: members,
      ),
    );
    if (saved ?? false) await _load();
  }

  Future<void> _confirmRemove(ConnectorEntry entry) async {
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialog) => AlertDialog(
        title: Text('Remove ${entry.name}?'),
        content: const Text(
          'Alfred stops reaching it and its Tools disappear. The Risk levels '
          'you set for them are kept and show as "Not available".',
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialog).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            key: const ValueKey<String>('connector-remove-confirm'),
            onPressed: () => Navigator.of(dialog).pop(true),
            child: const Text('Remove'),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    try {
      await widget.profiles.removeConnector(widget.token, entry.id);
    } on Object catch (error) {
      if (mounted) {
        final bool inUse =
            error is ProfileRequestFailure && error.code == 'in_use_by_agents';
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              inUse
                  ? 'A Subagent still names this Connector. Remove it from the '
                        'Subagent definition first.'
                  : 'Could not remove the Connector.',
            ),
          ),
        );
      }
    }
    if (mounted) await _load();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      key: const ValueKey<String>('connectors-page'),
      appBar: AppBar(
        leading: IconButton(
          tooltip: 'Back',
          icon: const Icon(PhosphorIconsLight.arrowLeft),
          onPressed: widget.onBack,
        ),
        title: const Text('Connectors'),
        actions: <Widget>[
          IconButton(
            key: const ValueKey<String>('connector-add'),
            tooltip: 'Add Connector',
            icon: const Icon(PhosphorIconsLight.plus),
            onPressed: () => unawaited(_openForm()),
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
    final ConnectorsPage? page = _page;
    if (page == null) {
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
    return ListView(
      padding: const EdgeInsets.all(16),
      children: <Widget>[
        if (page.configError case final String error) ...<Widget>[
          _ConfigErrorBanner(error: error),
          const SizedBox(height: 12),
        ],
        for (final ConnectorEntry entry in page.connectors) ...<Widget>[
          _ConnectorCard(
            entry: entry,
            onOpenPermissions: widget.onOpenPermissions,
            onEdit: () => unawaited(_openForm(entry)),
            onRemove: () => unawaited(_confirmRemove(entry)),
          ),
          const SizedBox(height: 12),
        ],
      ],
    );
  }
}

class _ConfigErrorBanner extends StatelessWidget {
  const _ConfigErrorBanner({required this.error});

  final String error;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return Container(
      key: const ValueKey<String>('connectors-config-error'),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: colors.errorContainer,
        borderRadius: BorderRadius.circular(AlfredRadii.card),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(PhosphorIconsLight.warning, color: colors.onErrorContainer),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  'connectors.yaml was not applied',
                  style: TextStyle(
                    fontWeight: FontWeight.w600,
                    color: colors.onErrorContainer,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  'The Connectors below keep running as they were. $error',
                  style: TextStyle(color: colors.onErrorContainer),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _ConnectorCard extends StatelessWidget {
  const _ConnectorCard({
    required this.entry,
    required this.onOpenPermissions,
    required this.onEdit,
    required this.onRemove,
  });

  final ConnectorEntry entry;
  final VoidCallback? onOpenPermissions;
  final VoidCallback onEdit;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final String? url = entry.url;
    final bool needsLevels = entry.unclassifiedCount > 0;
    return Card(
      key: ValueKey<String>('connector-${entry.id}'),
      margin: EdgeInsets.zero,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AlfredRadii.card),
      ),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Wrap(
              spacing: 8,
              runSpacing: 4,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: <Widget>[
                Text(
                  entry.name,
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                ),
                if (entry.builtIn) const Chip(label: Text('Built in')),
                Chip(
                  key: ValueKey<String>('connector-status-${entry.id}'),
                  label: Text(_statusLabel(entry.status)),
                ),
              ],
            ),
            if (url != null) ...<Widget>[
              const SizedBox(height: 4),
              Text(url, style: theme.textTheme.bodySmall),
            ],
            const SizedBox(height: 8),
            Text(
              entry.builtIn && entry.status == 'not_enabled'
                  ? 'Not installed on this daemon.'
                  : '${_count(entry.toolCount, 'Tool')}'
                        '${entry.builtIn ? '' : ', ${entry.unclassifiedCount} unclassified'}',
            ),
            if (needsLevels && onOpenPermissions != null) ...<Widget>[
              const SizedBox(height: 4),
              Text(
                'Unclassified Tools are treated as destructive until you set their Risk level.',
                style: theme.textTheme.bodySmall,
              ),
            ],
            if (!entry.builtIn) ...<Widget>[
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                children: <Widget>[
                  if (onOpenPermissions != null)
                    TextButton(
                      key: ValueKey<String>(
                        'connector-permissions-${entry.id}',
                      ),
                      onPressed: onOpenPermissions,
                      child: const Text('Open Permissions'),
                    ),
                  TextButton(
                    key: ValueKey<String>('connector-edit-${entry.id}'),
                    onPressed: onEdit,
                    child: const Text('Edit'),
                  ),
                  TextButton(
                    key: ValueKey<String>('connector-remove-${entry.id}'),
                    onPressed: onRemove,
                    child: const Text('Remove'),
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}
