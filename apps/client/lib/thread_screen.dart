import 'dart:async';

import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'agent_appearance.dart';
import 'agent_editor.dart';
import 'desktop_menu_bar.dart';
import 'desktop_shell.dart';
import 'health_screen.dart';
import 'profile_client.dart';
import 'shopping_list_screen.dart';
import 'ws_client.dart';
import 'ws_protocol.dart';

/// Main Agent Thread screen backed by the daemon `/ws` protocol.
class ThreadScreen extends StatefulWidget {
  const ThreadScreen({
    super.key,
    required this.daemonBaseUri,
    this.httpClient,
    this.webSocketChannelFactory,
    this.requestIdGenerator,
    this.reconnectDelay,
    this.maxReconnectAttempts = 5,
    this.saveAgentAppearance,
    this.toggleTheme,
    this.sessionToken,
    this.onSessionExpired,
    this.onProfile,
  });

  final Uri daemonBaseUri;
  final http.Client? httpClient;
  final WebSocketChannelFactory? webSocketChannelFactory;
  final String Function()? requestIdGenerator;
  final ReconnectDelayBuilder? reconnectDelay;
  final int maxReconnectAttempts;
  final SaveAgentAppearance? saveAgentAppearance;
  final VoidCallback? toggleTheme;
  final String? sessionToken;
  final VoidCallback? onSessionExpired;
  final VoidCallback? onProfile;

  @override
  State<ThreadScreen> createState() => _ThreadScreenState();
}

class _ThreadScreenState extends State<ThreadScreen> {
  late final AlfredWsClient _client;
  http.Client? _ownedHttpClient;
  ProfileClient? _profiles;
  final TextEditingController _composerController = TextEditingController();
  bool _hasDraft = false;
  bool _showDetails = false;
  bool _showShoppingList = false;
  bool _shoppingListPinned = false;
  AgentAppearance? _savedAppearance;
  bool _appearanceLoaded = false;
  int _appearanceRequest = 0;

  @override
  void initState() {
    super.initState();
    if (widget.sessionToken != null) {
      final http.Client client =
          widget.httpClient ?? (_ownedHttpClient = http.Client());
      _profiles = ProfileClient(widget.daemonBaseUri, client);
    }
    _client = AlfredWsClient(
      daemonBaseUri: widget.daemonBaseUri,
      channelFactory: widget.webSocketChannelFactory,
      requestIdGenerator: widget.requestIdGenerator,
      reconnectDelay: widget.reconnectDelay,
      maxReconnectAttempts: widget.maxReconnectAttempts,
      sessionToken: widget.sessionToken,
      onSessionExpired: widget.onSessionExpired,
      onSnapshot: () => unawaited(_loadAgentAppearance()),
    );
    _composerController.addListener(_onDraftChanged);
    _client.connect();
  }

  @override
  void dispose() {
    _composerController.removeListener(_onDraftChanged);
    _composerController.dispose();
    _client.dispose();
    _ownedHttpClient?.close();
    super.dispose();
  }

  void _onDraftChanged() {
    final bool hasDraft = _composerController.text.trim().isNotEmpty;
    if (hasDraft != _hasDraft) {
      setState(() {
        _hasDraft = hasDraft;
      });
    }
  }

  void _handleSubmit() {
    final String text = _composerController.text;
    if (text.trim().isEmpty || !_client.canSubmit) {
      return;
    }
    _client.submitPrompt(text);
    _composerController.clear();
  }

  void _openHealthScreen() {
    unawaited(
      Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (BuildContext _) => HealthCheckScreen(
            daemonBaseUri: widget.daemonBaseUri,
            httpClient: widget.httpClient,
            toggleTheme: widget.toggleTheme,
          ),
        ),
      ),
    );
  }

  Future<void> _loadAgentAppearance() async {
    final ProfileClient? profiles = _profiles;
    if (profiles == null) return;
    final int request = ++_appearanceRequest;
    try {
      final AgentAppearance? appearance = await profiles.loadAgentAppearance(
        widget.sessionToken!,
      );
      if (!mounted || request != _appearanceRequest) return;
      setState(() {
        _appearanceLoaded = true;
        _savedAppearance = appearance;
      });
    } catch (_) {
      // Keep the last confirmed appearance, or fall back to the Thread name.
    }
  }

  Future<AgentAppearance> _saveAgentAppearance(
    AgentAppearance appearance,
  ) async {
    final AgentAppearance saved = await _profiles!.saveAgentAppearance(
      widget.sessionToken!,
      appearance,
    );
    ++_appearanceRequest;
    return saved;
  }

  Future<void> _editAgent(AgentAppearance appearance) async {
    final AgentAppearance? saved = await showDialog<AgentAppearance>(
      context: context,
      builder: (BuildContext context) => AgentEditor(
        appearance: appearance,
        onSave:
            widget.saveAgentAppearance ??
            (_appearanceLoaded ? _saveAgentAppearance : null),
      ),
    );
    if (saved != null && mounted) {
      setState(() => _savedAppearance = saved);
    }
  }

  void _toggleDetails() => setState(() => _showDetails = !_showDetails);

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: _client,
      builder: (BuildContext context, Widget? _) {
        final ThreadSnapshot? thread = _client.thread;
        final ThreadConnectionStatus status = _client.status;
        final AgentAppearance agent =
            _savedAppearance ??
            AgentAppearance(name: thread?.agentName ?? kDefaultMainAgentName);
        final String agentName = agent.name;
        final bool canReconnect =
            status == ThreadConnectionStatus.disconnected ||
            status == ThreadConnectionStatus.error;

        final bool wide = MediaQuery.sizeOf(context).width >= 720;
        final TargetPlatform? menuPlatform = desktopMenuPlatform;
        final Widget threadView = Scaffold(
          appBar: AppBar(
            title: wide
                ? Text(agentName, overflow: TextOverflow.ellipsis)
                : Row(
                    children: <Widget>[
                      AgentAvatarImage(
                        avatar: agent.avatar,
                        ink: agent.ink,
                        size: 24,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(agentName, overflow: TextOverflow.ellipsis),
                      ),
                      _StatusChip(status: status),
                    ],
                  ),
            leading: !wide && widget.onProfile != null
                ? IconButton(
                    icon: const Icon(Icons.account_circle_outlined),
                    tooltip: 'Profile',
                    onPressed: widget.onProfile,
                  )
                : null,
            actions: <Widget>[
              if (widget.sessionToken != null)
                IconButton(
                  tooltip: 'Shopping List',
                  icon: const Icon(Icons.shopping_basket_outlined),
                  onPressed: () => setState(() => _showShoppingList = true),
                ),
              if (wide)
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                  child: _StatusChip(status: status),
                ),
              if (canReconnect && wide)
                Padding(
                  padding: const EdgeInsets.only(right: 4),
                  child: OutlinedButton(
                    onPressed: _client.connect,
                    child: const Text('Reconnect'),
                  ),
                ),
              if (wide)
                IconButton(
                  icon: const Icon(PhosphorIconsLight.sidebarSimple),
                  tooltip: _showDetails
                      ? 'Hide Thread details'
                      : 'Show Thread details',
                  isSelected: _showDetails,
                  onPressed: _toggleDetails,
                )
              else if (canReconnect)
                IconButton(
                  icon: const Icon(Icons.refresh),
                  tooltip: 'Reconnect',
                  onPressed: _client.connect,
                )
              else
                IconButton(
                  icon: const Icon(PhosphorIconsLight.heartbeat),
                  tooltip: 'Daemon health',
                  onPressed: _openHealthScreen,
                ),
            ],
          ),
          body: Row(
            children: <Widget>[
              Expanded(
                child: Center(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 880),
                    child: Column(
                      children: <Widget>[
                        if (_client.errorMessage != null)
                          _ErrorBanner(message: _client.errorMessage!),
                        if (_client.turnErrorMessage != null)
                          _ErrorBanner(
                            message:
                                '$agentName could not finish the last reply: ${_client.turnErrorMessage!}',
                          ),
                        Expanded(
                          child: _buildMessages(thread, status, agentName),
                        ),
                        _buildComposer(agentName),
                      ],
                    ),
                  ),
                ),
              ),
              if (wide && _showDetails) ...<Widget>[
                const VerticalDivider(width: 1),
                _ThreadDetails(
                  agentName: agentName,
                  thread: thread,
                  connection: status,
                ),
              ],
            ],
          ),
        );
        final String? token = widget.sessionToken;
        final Widget? shoppingListPage = _showShoppingList && token != null
            ? ShoppingListScreen(
                key: ValueKey<String>('shopping-list-$token'),
                baseUri: widget.daemonBaseUri,
                token: token,
                httpClient: widget.httpClient,
                onBack: () => setState(() => _showShoppingList = false),
                onPinnedChanged: (bool pinned) =>
                    setState(() => _shoppingListPinned = pinned),
              )
            : null;
        if (!wide && menuPlatform == null) {
          return shoppingListPage ?? threadView;
        }
        final Widget mainView = shoppingListPage ?? threadView;
        return DesktopShell(
          agent: agent,
          onEditAgent: () => _editAgent(agent),
          showNavigation: wide,
          menuPlatform: menuPlatform,
          detailsVisible: _showDetails,
          toggleThreadDetails: _toggleDetails,
          toggleTheme: widget.toggleTheme,
          onProfile: widget.onProfile,
          onShoppingList: () => setState(() => _showShoppingList = true),
          shoppingListPinned:
              widget.sessionToken != null && _shoppingListPinned,
          thread: mainView,
          settings: HealthCheckScreen(
            daemonBaseUri: widget.daemonBaseUri,
            httpClient: widget.httpClient,
            title: 'Settings',
            toggleTheme: widget.toggleTheme,
          ),
        );
      },
    );
  }

  Widget _buildMessages(
    ThreadSnapshot? thread,
    ThreadConnectionStatus status,
    String agentName,
  ) {
    final List<ThreadMessage> messages =
        thread?.messages ?? const <ThreadMessage>[];
    if (messages.isEmpty) {
      final String emptyText = switch (status) {
        ThreadConnectionStatus.connecting => 'Connecting to Alfred...',
        ThreadConnectionStatus.connected =>
          'Send a message to start a Thread with $agentName.',
        ThreadConnectionStatus.streaming => 'Alfred is responding...',
        ThreadConnectionStatus.reconnecting => 'Reconnecting to daemon...',
        ThreadConnectionStatus.disconnected =>
          'Disconnected — unable to reach daemon.',
        ThreadConnectionStatus.error => 'Unable to load Thread.',
      };
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Text(emptyText, textAlign: TextAlign.center),
        ),
      );
    }

    return ListView.separated(
      padding: const EdgeInsets.all(16),
      itemCount: messages.length,
      separatorBuilder: (BuildContext _, int _) => const SizedBox(height: 12),
      itemBuilder: (BuildContext context, int index) {
        final ThreadMessage message = messages[index];
        return _MessageBubble(message: message, agentName: agentName);
      },
    );
  }

  Widget _buildComposer(String agentName) {
    final bool canSubmit = _client.canSubmit;
    return SafeArea(
      top: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
        child: Row(
          children: <Widget>[
            Expanded(
              child: TextField(
                controller: _composerController,
                enabled: canSubmit,
                textInputAction: TextInputAction.send,
                onSubmitted: (String _) => _handleSubmit(),
                decoration: InputDecoration(hintText: 'Message $agentName...'),
              ),
            ),
            const SizedBox(width: 12),
            FilledButton(
              onPressed: canSubmit && _hasDraft ? _handleSubmit : null,
              child: const Text('Send'),
            ),
          ],
        ),
      ),
    );
  }
}

class _ThreadDetails extends StatelessWidget {
  const _ThreadDetails({
    required this.agentName,
    required this.thread,
    required this.connection,
  });

  final String agentName;
  final ThreadSnapshot? thread;
  final ThreadConnectionStatus connection;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ThreadSnapshot? snapshot = thread;
    return SizedBox(
      width: 224,
      child: ColoredBox(
        color: theme.colorScheme.surfaceContainerLow,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: <Widget>[
            Text('Thread details', style: theme.textTheme.titleSmall),
            const Divider(height: 24),
            _detail(theme, 'Agent', agentName),
            _detail(theme, 'Connection', connection.label),
            if (snapshot != null) ...<Widget>[
              _detail(theme, 'Thread ID', snapshot.id),
              _detail(theme, 'Messages', '${snapshot.messages.length}'),
            ],
          ],
        ),
      ),
    );
  }

  Widget _detail(ThemeData theme, String label, String value) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            label,
            style: theme.textTheme.labelMedium?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 4),
          Text(value, style: theme.textTheme.bodyMedium),
        ],
      ),
    );
  }
}

class _StatusChip extends StatelessWidget {
  const _StatusChip({required this.status});

  final ThreadConnectionStatus status;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final Color background = switch (status) {
      ThreadConnectionStatus.connected => colors.primaryContainer,
      ThreadConnectionStatus.connecting => colors.secondaryContainer,
      ThreadConnectionStatus.streaming => colors.tertiaryContainer,
      ThreadConnectionStatus.reconnecting => colors.secondaryContainer,
      ThreadConnectionStatus.disconnected => colors.surfaceContainerHighest,
      ThreadConnectionStatus.error => colors.errorContainer,
    };
    final Color foreground = switch (status) {
      ThreadConnectionStatus.connected => colors.onPrimaryContainer,
      ThreadConnectionStatus.connecting => colors.onSecondaryContainer,
      ThreadConnectionStatus.streaming => colors.onTertiaryContainer,
      ThreadConnectionStatus.reconnecting => colors.onSecondaryContainer,
      ThreadConnectionStatus.disconnected => colors.onSurfaceVariant,
      ThreadConnectionStatus.error => colors.onErrorContainer,
    };

    return Semantics(
      container: true,
      liveRegion: true,
      label: 'Connection status: ${status.label}',
      excludeSemantics: true,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        decoration: BoxDecoration(
          color: background,
          borderRadius: BorderRadius.circular(4),
        ),
        child: Text(
          status.label,
          style: TextStyle(
            color: foreground,
            fontSize: 12,
            fontWeight: FontWeight.w600,
          ),
        ),
      ),
    );
  }
}

class _ErrorBanner extends StatelessWidget {
  const _ErrorBanner({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return Semantics(
      container: true,
      liveRegion: true,
      child: Container(
        width: double.infinity,
        color: colors.errorContainer,
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
        child: Text(message, style: TextStyle(color: colors.onErrorContainer)),
      ),
    );
  }
}

class _MessageBubble extends StatelessWidget {
  const _MessageBubble({required this.message, required this.agentName});

  final ThreadMessage message;
  final String agentName;

  @override
  Widget build(BuildContext context) {
    final bool isOwner = message.role == ThreadMessageRole.owner;
    final ColorScheme colors = Theme.of(context).colorScheme;
    final Color background = isOwner
        ? colors.primaryContainer
        : colors.surfaceContainerHighest;
    final Color foreground = isOwner
        ? colors.onPrimaryContainer
        : colors.onSurface;
    final String speaker = isOwner ? 'Owner' : agentName;

    return Semantics(
      container: true,
      label: '$speaker (${message.status.wireValue}): ${message.text}',
      excludeSemantics: true,
      child: Align(
        alignment: isOwner ? Alignment.centerRight : Alignment.centerLeft,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 560),
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: background,
              borderRadius: BorderRadius.circular(5),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    speaker,
                    style: TextStyle(
                      color: foreground.withValues(alpha: 0.75),
                      fontSize: 11,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(message.text, style: TextStyle(color: foreground)),
                  if (message.status !=
                      ThreadMessageStatus.complete) ...<Widget>[
                    const SizedBox(height: 4),
                    Text(
                      message.status.wireValue,
                      style: TextStyle(
                        color: foreground.withValues(alpha: 0.7),
                        fontSize: 11,
                        fontStyle: FontStyle.italic,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
