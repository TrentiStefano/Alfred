import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'alfred_theme.dart';
import 'profile_client.dart';

/// A dismissible notice shown in the Owner's Thread for a stored host update.
class HostUpdateNotice extends StatelessWidget {
  const HostUpdateNotice({
    super.key,
    required this.version,
    required this.onDismiss,
  });

  final String version;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) => ClipRRect(
    borderRadius: BorderRadius.circular(AlfredRadii.card),
    child: MaterialBanner(
      content: Text('A host update, version $version, is available.'),
      actions: <Widget>[
        TextButton(onPressed: onDismiss, child: const Text('Dismiss')),
      ],
    ),
  );
}

/// Owner controls and release notes for the independently updated Windows host.
class HostUpdateSettingsSection extends StatefulWidget {
  const HostUpdateSettingsSection({
    super.key,
    required this.profiles,
    required this.token,
  });

  final ProfileClient profiles;
  final String token;

  @override
  State<HostUpdateSettingsSection> createState() =>
      _HostUpdateSettingsSectionState();
}

class _HostUpdateSettingsSectionState extends State<HostUpdateSettingsSection> {
  HostUpdateSettings? _settings;
  String? _error;
  bool _loading = true;
  bool _checking = false;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    await _run(() => widget.profiles.loadHostUpdateSettings(widget.token));
  }

  Future<void> _run(Future<HostUpdateSettings> Function() action) async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final HostUpdateSettings settings = await action();
      if (!mounted) return;
      setState(() {
        _settings = settings;
        _loading = false;
        _checking = false;
      });
    } on ProfileRequestFailure catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error.status == 404
            ? 'Host update settings are not available on this daemon.'
            : 'Could not load host update settings.';
        _loading = false;
        _checking = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = 'Could not reach the daemon for host update settings.';
        _loading = false;
        _checking = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) => Card(
    child: Padding(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text('Host updates', style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 8),
          Text(
            'Check for updates to this Windows host and its Home Screen app.',
            style: Theme.of(context).textTheme.bodyMedium,
          ),
          if (_loading && _settings == null) ...<Widget>[
            const SizedBox(height: 16),
            const LinearProgressIndicator(),
          ],
          if (_error case final String error) ...<Widget>[
            const SizedBox(height: 12),
            Text(
              error,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
            TextButton(
              onPressed: _loading ? null : () => unawaited(_load()),
              child: const Text('Retry'),
            ),
          ],
          if (_settings case final HostUpdateSettings settings) ...<Widget>[
            const SizedBox(height: 8),
            SwitchListTile.adaptive(
              contentPadding: EdgeInsets.zero,
              title: const Text('Check automatically each week'),
              value: settings.enabled,
              onChanged: _loading
                  ? null
                  : (bool enabled) => unawaited(
                      _run(
                        () => widget.profiles.setHostUpdateChecks(
                          widget.token,
                          enabled: enabled,
                        ),
                      ),
                    ),
            ),
            Text(
              'Installed version: ${settings.installedVersion ?? 'Unknown'}',
            ),
            if (settings.availableVersion
                case final String version) ...<Widget>[
              const SizedBox(height: 8),
              Text(
                'Available version: $version',
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ],
            if (settings.checkError case final String checkError) ...<Widget>[
              const SizedBox(height: 8),
              Text('Last check failed: $checkError'),
            ],
            if (settings.releaseNotes case final String notes
                when notes.isNotEmpty) ...<Widget>[
              const SizedBox(height: 12),
              Text(
                'Release notes',
                style: Theme.of(context).textTheme.titleSmall,
              ),
              const SizedBox(height: 4),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(12),
                decoration: AlfredDecorations.innerBlock(
                  Theme.of(context).colorScheme,
                ),
                child: SelectableText(notes),
              ),
            ],
            if (settings.showNotice)
              if (settings.availableVersion
                  case final String version) ...<Widget>[
                const SizedBox(height: 12),
                Text(
                  'A host update is available. Start the upgrade on the Windows host.',
                ),
                Align(
                  alignment: Alignment.centerRight,
                  child: TextButton(
                    onPressed: _loading
                        ? null
                        : () => unawaited(
                            _run(
                              () => widget.profiles.dismissHostUpdate(
                                widget.token,
                                version,
                              ),
                            ),
                          ),
                    child: const Text('Dismiss'),
                  ),
                ),
              ],
            const SizedBox(height: 8),
            Row(
              children: <Widget>[
                OutlinedButton.icon(
                  onPressed: _loading
                      ? null
                      : () {
                          setState(() => _checking = true);
                          unawaited(
                            _run(
                              () => widget.profiles.checkHostUpdates(
                                widget.token,
                              ),
                            ),
                          );
                        },
                  icon: _checking
                      ? const SizedBox.square(
                          dimension: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Icon(Icons.refresh),
                  label: const Text('Check now'),
                ),
                if (settings.checkedAt case final String checkedAt) ...<Widget>[
                  const SizedBox(width: 12),
                  Expanded(child: Text('Checked $checkedAt')),
                ],
              ],
            ),
          ],
        ],
      ),
    ),
  );
}
