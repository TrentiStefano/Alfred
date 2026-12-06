import 'dart:async';

import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'daemon_health.dart';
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
    this.installState,
  });

  final Uri daemonBaseUri;
  final http.Client? httpClient;
  final String title;
  final VoidCallback? toggleTheme;

  /// How the client runs. Detected from the platform when omitted.
  final WebInstallState? installState;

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

  @override
  void initState() {
    super.initState();
    _ownsClient = widget.httpClient == null;
    _client = widget.httpClient ?? http.Client();
    unawaited(_checkHealth());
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
    final bool dark = Theme.of(context).brightness == Brightness.dark;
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
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 420),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                _buildBody(),
                if ((widget.installState ?? detectWebInstallState()) ==
                    WebInstallState.iosBrowserTab) ...<Widget>[
                  const SizedBox(height: 32),
                  const _AddToHomeScreenSteps(),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildBody() {
    return switch (_state) {
      _LoadingState() => const Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          CircularProgressIndicator(),
          SizedBox(height: 16),
          Text('Checking daemon health...'),
        ],
      ),
      _LoadedState(:final DaemonHealth health) => _buildLoaded(health),
      _ErrorState(:final String message) => Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          const Text('Daemon unreachable', style: _headingStyle),
          const SizedBox(height: 8),
          Text(message, textAlign: TextAlign.center),
          const SizedBox(height: 16),
          FilledButton(onPressed: _handleRetry, child: const Text('Retry')),
        ],
      ),
    };
  }

  Widget _buildLoaded(DaemonHealth health) {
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
      children: <Widget>[
        Text(heading, style: _headingStyle),
        const SizedBox(height: 8),
        Text(health.service),
        const SizedBox(height: 4),
        Text(versionLabel),
        const SizedBox(height: 16),
        OutlinedButton(onPressed: _handleRetry, child: const Text('Refresh')),
      ],
    );
  }
}

/// iOS allows notifications only for web apps opened from the Home Screen.
class _AddToHomeScreenSteps extends StatelessWidget {
  const _AddToHomeScreenSteps();

  @override
  Widget build(BuildContext context) {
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
            const Text('1. In Safari, tap the Share button.'),
            const SizedBox(height: 4),
            const Text('2. Choose Add to Home Screen, then tap Add.'),
            const SizedBox(height: 4),
            const Text('3. Open Alfred from its Home Screen icon.'),
          ],
        ),
      ),
    );
  }
}
