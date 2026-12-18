import 'dart:async';

import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'alfred_theme.dart';
import 'daemon_health.dart';
import 'notifications.dart';
import 'web_install.dart';

const TextStyle _headingStyle = TextStyle(
  fontSize: 20,
  fontWeight: FontWeight.w600,
);

/// Daemon health and protocol-compatibility screen.
class HealthCheckScreen extends StatefulWidget {
  const HealthCheckScreen({
    super.key,
    required this.daemonBaseUri,
    this.httpClient,
    this.title = 'Alfred',
    this.toggleTheme,
    this.appearanceSettings,
    this.installState,
    this.notifications,
    this.dictationSettings,
    this.voiceProviderSettings,
    this.desktopUpdates,
    this.hostSettings,
    this.onPermissions,
    this.onAttachments,
    this.onConnectors,
  });

  final Uri daemonBaseUri;
  final http.Client? httpClient;
  final String title;
  final VoidCallback? toggleTheme;
  final Widget? appearanceSettings;
  final Widget? dictationSettings;
  final Widget? voiceProviderSettings;

  /// Desktop release discovery and explicit installer handoff, when enabled.
  final Widget? desktopUpdates;

  /// Owner-only host update controls, supplied by the signed-in Thread screen.
  final Widget? hostSettings;

  /// How the client runs. Detected from the platform when omitted.
  final WebInstallState? installState;

  /// This device's notifications, for a signed-in session.
  final NotificationsController? notifications;

  /// Opens the Permissions page, for a signed-in session.
  final VoidCallback? onPermissions;

  /// Opens the Attachments page, for a signed-in session.
  final VoidCallback? onAttachments;

  /// Opens the Connectors page; only the Owner gets it.
  final VoidCallback? onConnectors;

  @override
  State<HealthCheckScreen> createState() => _HealthCheckScreenState();
}

sealed class _HealthViewState {
  const _HealthViewState();
}

final class _LoadingState extends _HealthViewState {
  const _LoadingState();
}

final class _LoadedState extends _HealthViewState {
  const _LoadedState(this.health);

  final DaemonHealth health;
}

final class _ErrorState extends _HealthViewState {
  const _ErrorState(this.message);

  final String message;
}

class _HealthCheckScreenState extends State<HealthCheckScreen> {
  late final http.Client _client;
  late final bool _ownsClient;
  _HealthViewState _state = const _LoadingState();
  late final WebInstallState _installState =
      widget.installState ?? detectWebInstallState();

  @override
  void initState() {
    super.initState();
    _ownsClient = widget.httpClient == null;
    _client = widget.httpClient ?? http.Client();
    unawaited(_checkHealth());
    if (_installState == WebInstallState.installed) {
      // Loaded before any tap, so "Enable notifications" can subscribe at once.
      unawaited(widget.notifications?.load());
    }
  }

  @override
  void dispose() {
    if (_ownsClient) {
      _client.close();
    }
    super.dispose();
  }

  Future<void> _checkHealth() async {
    if (mounted) {
      setState(() {
        _state = const _LoadingState();
      });
    }
    try {
      final DaemonHealth health = await fetchDaemonHealth(
        baseUri: widget.daemonBaseUri,
        client: _client,
      );
      if (!mounted) return;
      setState(() {
        _state = _LoadedState(health);
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _state = _ErrorState(error.toString());
      });
    }
  }

  void _handleRetry() {
    unawaited(_checkHealth());
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final RoundedRectangleBorder cardShape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(AlfredRadii.card),
      side: BorderSide(color: colors.outlineVariant),
    );
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.title),
        actions: <Widget>[
          if (widget.toggleTheme != null)
            IconButton(
              tooltip: dark ? 'Use light theme' : 'Use dark theme',
              icon: Icon(
                dark ? PhosphorIconsLight.sun : PhosphorIconsLight.moonStars,
              ),
              onPressed: widget.toggleTheme,
            ),
        ],
      ),
      body: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 720),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                _buildBody(context, cardShape),
                if (widget.dictationSettings
                    case final Widget settings) ...<Widget>[
                  const SizedBox(height: 12),
                  Card(
                    shape: cardShape,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 4,
                        vertical: 4,
                      ),
                      child: settings,
                    ),
                  ),
                ],
                if (widget.desktopUpdates
                    case final Widget updates) ...<Widget>[
                  const SizedBox(height: 12),
                  updates,
                ],
                if (widget.onPermissions != null) ...<Widget>[
                  const SizedBox(height: 12),
                  Card(
                    shape: cardShape,
                    child: ListTile(
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(AlfredRadii.card),
                      ),
                      leading: const Icon(PhosphorIconsLight.shieldCheck),
                      title: const Text('Permissions'),
                      subtitle: const Text(
                        'Which Tool calls ask for an Approval, and whom.',
                      ),
                      trailing: const Icon(PhosphorIconsLight.caretRight),
                      onTap: widget.onPermissions,
                    ),
                  ),
                ],
                if (widget.onAttachments != null) ...<Widget>[
                  const SizedBox(height: 12),
                  Card(
                    shape: cardShape,
                    child: ListTile(
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(AlfredRadii.card),
                      ),
                      leading: const Icon(PhosphorIconsLight.paperclip),
                      title: const Text('Attachments'),
                      subtitle: const Text(
                        'The photos and files you sent, and removing them.',
                      ),
                      trailing: const Icon(PhosphorIconsLight.caretRight),
                      onTap: widget.onAttachments,
                    ),
                  ),
                ],
                if (widget.onConnectors != null) ...<Widget>[
                  const SizedBox(height: 12),
                  Card(
                    shape: cardShape,
                    child: ListTile(
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(AlfredRadii.card),
                      ),
                      leading: const Icon(PhosphorIconsLight.plugsConnected),
                      title: const Text('Connectors'),
                      subtitle: const Text(
                        'The systems Alfred reaches, and whether they answer.',
                      ),
                      trailing: const Icon(PhosphorIconsLight.caretRight),
                      onTap: widget.onConnectors,
                    ),
                  ),
                ],
                if (widget.appearanceSettings
                    case final Widget appearance) ...<Widget>[
                  const SizedBox(height: 12),
                  appearance,
                ],
                if (widget.hostSettings case final Widget settings) ...<Widget>[
                  const SizedBox(height: 12),
                  settings,
                ],
                if (widget.voiceProviderSettings
                    case final Widget providerSettings) ...<Widget>[
                  const SizedBox(height: 12),
                  providerSettings,
                ],
                if (_installState == WebInstallState.iosBrowserTab) ...<Widget>[
                  const SizedBox(height: 12),
                  const _AddToHomeScreenSteps(),
                ],
                if (_installState == WebInstallState.installed &&
                    widget.notifications != null) ...<Widget>[
                  const SizedBox(height: 12),
                  _NotificationsSection(controller: widget.notifications!),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildBody(BuildContext context, RoundedRectangleBorder cardShape) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return Card(
      shape: cardShape,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: switch (_state) {
          _LoadingState() => const Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              CircularProgressIndicator(),
              SizedBox(height: 16),
              Text('Checking daemon health...'),
            ],
          ),
          _LoadedState(:final DaemonHealth health) => _buildLoaded(
            context,
            health,
          ),
          _ErrorState(:final String message) => Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              const Text('Daemon unreachable', style: _headingStyle),
              const SizedBox(height: 12),
              Container(
                padding: const EdgeInsets.all(12),
                decoration: AlfredDecorations.innerBlock(colors),
                child: Text(message),
              ),
              const SizedBox(height: 12),
              Align(
                alignment: Alignment.centerLeft,
                child: FilledButton(
                  onPressed: _handleRetry,
                  child: const Text('Retry'),
                ),
              ),
            ],
          ),
        },
      ),
    );
  }

  Widget _buildLoaded(BuildContext context, DaemonHealth health) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final bool compatible = health.isProtocolCompatible();
    final String heading = !compatible
        ? 'Incompatible protocol'
        : health.ok
        ? 'Daemon connected'
        : 'Daemon unhealthy';
    final String versionLabel = compatible
        ? 'Protocol v${health.protocolVersion} (compatible)'
        : 'Protocol v${health.protocolVersion} (expected v$kExpectedProtocolVersion)';

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        Text(heading, style: _headingStyle),
        const SizedBox(height: 12),
        Container(
          padding: const EdgeInsets.all(12),
          decoration: AlfredDecorations.innerBlock(colors),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(health.service),
              const SizedBox(height: 4),
              Text(versionLabel),
            ],
          ),
        ),
        const SizedBox(height: 12),
        Align(
          alignment: Alignment.centerLeft,
          child: OutlinedButton(
            onPressed: _handleRetry,
            child: const Text('Refresh'),
          ),
        ),
      ],
    );
  }
}

/// iOS allows notifications only for web apps opened from the Home Screen.
class _AddToHomeScreenSteps extends StatelessWidget {
  const _AddToHomeScreenSteps();

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Icon(PhosphorIconsLight.deviceMobile, size: 20),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    'Add Alfred to your Home Screen',
                    style: text.titleMedium,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            const Text(
              'On iPhone, Alfred can send notifications only when it is opened '
              'from the Home Screen.',
            ),
            const SizedBox(height: 12),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: AlfredDecorations.innerBlock(colors),
              child: const Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text('1. In Safari, tap the Share button.'),
                  SizedBox(height: 4),
                  Text('2. Choose Add to Home Screen, then tap Add.'),
                  SizedBox(height: 4),
                  Text('3. Open Alfred from its Home Screen icon.'),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Turns Alfred notifications on or off for this device.
class _NotificationsSection extends StatelessWidget {
  const _NotificationsSection({required this.controller});

  final NotificationsController controller;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    return ListenableBuilder(
      listenable: controller,
      builder: (BuildContext context, Widget? _) {
        final NotificationsState state = controller.state;
        return Card(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    const Icon(PhosphorIconsLight.bell, size: 20),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text('Notifications', style: text.titleMedium),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(12),
                  decoration: AlfredDecorations.innerBlock(colors),
                  child: switch (state) {
                    NotificationsState.loading => const Text(
                      'Checking notifications...',
                    ),
                    NotificationsState.unsupported => const Text(
                      "This device can't receive Alfred notifications. On iPhone "
                      'they need iOS 18.4 or later, with Alfred opened from the '
                      'Home Screen.',
                    ),
                    NotificationsState.blocked => const Text(
                      'Notifications are blocked for Alfred. Allow them in the '
                      "iPhone's Settings, under Notifications, then Alfred.",
                    ),
                    NotificationsState.on => Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        const Text('Notifications are on for this device.'),
                        const SizedBox(height: 8),
                        TextButton(
                          onPressed: controller.disable,
                          child: const Text('Turn off'),
                        ),
                      ],
                    ),
                    NotificationsState.off => Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        const Text(
                          'Get a notification when Alfred needs your Approval. '
                          'It never shows the details.',
                        ),
                        const SizedBox(height: 8),
                        FilledButton(
                          onPressed: controller.enable,
                          child: const Text('Enable notifications'),
                        ),
                      ],
                    ),
                  },
                ),
                if (controller.error case final String error) ...<Widget>[
                  const SizedBox(height: 8),
                  Text(error, style: TextStyle(color: colors.error)),
                ],
              ],
            ),
          ),
        );
      },
    );
  }
}
