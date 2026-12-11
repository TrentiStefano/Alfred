import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'alfred_theme.dart';
import 'profile_client.dart';

String _statusLabel(String status) => switch (status) {
  'connected' => 'Connected',
  'unreachable' => 'Unreachable',
  'token_rejected' => 'Token rejected',
  'not_enabled' => 'Not enabled',
  final String other => other,
};

String _count(int count, String noun) => '$count $noun${count == 1 ? '' : 's'}';

/// Settings → Connectors, for the Owner: every Connector with its status, how
/// many Tools it offers and how many still need a Risk level. Read-only for
/// now; SearXNG is built in and can't be edited. A `connectors.yaml` that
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
  const _ConnectorCard({required this.entry, required this.onOpenPermissions});

  final ConnectorEntry entry;
  final VoidCallback? onOpenPermissions;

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
            if (!entry.builtIn && onOpenPermissions != null) ...<Widget>[
              const SizedBox(height: 8),
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton(
                  key: ValueKey<String>('connector-permissions-${entry.id}'),
                  onPressed: onOpenPermissions,
                  child: const Text('Open Permissions'),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
