import 'dart:async';

import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';

import 'desktop_menu_bar.dart';
import 'desktop_title_bar.dart';
import 'profile_client.dart';
import 'push_bridge.dart';

class ProfileScreen extends StatefulWidget {
  const ProfileScreen({
    super.key,
    required this.daemonBaseUri,
    required this.storage,
    required this.threadBuilder,
    this.httpClient,
    this.pushBridge,
  });

  final Uri daemonBaseUri;
  final ProfileSessionStorage storage;
  final http.Client? httpClient;

  /// The device's push API; a departing Profile's subscription is removed.
  final PushBridge? pushBridge;
  final Widget Function(ProfileSession, VoidCallback, VoidCallback)
  threadBuilder;

  @override
  State<ProfileScreen> createState() => _ProfileScreenState();
}

class _ProfileScreenState extends State<ProfileScreen> {
  late final http.Client _http = widget.httpClient ?? http.Client();
  late final ProfileClient _client = ProfileClient(widget.daemonBaseUri, _http);
  ProfileSession? _session;
  bool _busy = false;
  bool _showProfile = false;
  bool _switching = false;
  bool _restoreFailed = false;
  Timer? _restoreRetry;
  String? _error;
  List<AlfredProfile> _profiles = <AlfredProfile>[];
  String? _resetUsername;
  bool _createProfile = false;
  bool _shoppingEnabled = false;
  String _shoppingAgentMode = 'explicit';
  bool _ownerExplicit = false;
  Map<String, String> _shoppingAccess = <String, String>{};

  @override
  void initState() {
    super.initState();
    if (_secureDaemon) unawaited(_restore());
  }

  @override
  void dispose() {
    _restoreRetry?.cancel();
    if (widget.httpClient == null) _http.close();
    super.dispose();
  }

  Future<void> _run(Future<void> Function() action, String failure) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await action();
    } catch (_) {
      if (mounted) setState(() => _error = failure);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _restore() => _run(() async {
    _restoreFailed = false;
    try {
      final String? token = await widget.storage.read(_client.storageKey);
      if (token == null) return;
      final ProfileSession restored = await _client.restore(token);
      if (mounted) setState(() => _session = restored);
    } on ProfileRequestFailure catch (error) {
      if (error.status != 401) {
        _restoreFailed = true;
        _retryRestoreSoon();
        rethrow;
      }
      await widget.storage.write(_client.storageKey, null);
    } catch (_) {
      _restoreFailed = true;
      _retryRestoreSoon();
      rethrow;
    }
  }, 'Could not restore your session.');

  /// While the daemon is unreachable, try again every few seconds.
  void _retryRestoreSoon() {
    _restoreRetry?.cancel();
    _restoreRetry = Timer(const Duration(seconds: 5), () {
      if (mounted && _restoreFailed && !_busy) unawaited(_restore());
    });
  }

  Future<void> _saveSession(ProfileSession session) async {
    await widget.storage.write(_client.storageKey, session.token);
    if (mounted) setState(() => _session = session);
  }

  Future<void> _leave({required bool switching, bool expired = false}) async {
    final ProfileSession? previous = _session;
    if (previous == null) return;
    setState(() {
      _session = null;
      _showProfile = false;
      _switching = switching;
      _profiles = <AlfredProfile>[];
      _createProfile = false;
      _resetUsername = null;
    });
    Navigator.of(context).popUntil((Route<dynamic> route) => route.isFirst);
    if (expired && _busy) {
      try {
        await widget.storage.write(_client.storageKey, null);
      } catch (_) {
        if (mounted) {
          setState(() => _error = 'Could not clear the saved session.');
        }
      }
      return;
    }
    // Remove this device's subscription first: if the phone is off the
    // tailnet the sign-out below fails, and the next Profile must not keep
    // receiving the departing Profile's notifications.
    try {
      await (widget.pushBridge ?? platformPushBridge()).unsubscribe();
    } catch (_) {
      // Nothing was subscribed, or the browser refused; sign-out continues.
    }
    await _run(() async {
      try {
        await widget.storage.write(_client.storageKey, null);
      } finally {
        if (!expired) await _client.signOut(previous.token);
      }
    }, 'Could not finish signing out.');
  }

  Future<void> _openProfile(ProfileSession session) async {
    setState(() => _showProfile = true);
    if (session.profile.owner) {
      await _run(() async {
        final List<AlfredProfile> profiles = await _client.profiles(
          session.token,
        );
        final Map<String, Object?> settings = await _client
            .shoppingListSettings(session.token);
        final List<Object?> grants = settings['profiles'] as List<Object?>;
        final Map<String, String> access = <String, String>{
          for (final Object? grant in grants)
            (grant as Map<String, Object?>)['username']! as String:
                grant['access']! as String,
        };
        if (mounted && identical(session, _session)) {
          setState(() {
            _profiles = profiles;
            _shoppingEnabled = settings['enabled']! as bool;
            _shoppingAccess = access;
            final Map<String, Object?> policy =
                settings['agentPolicy']! as Map<String, Object?>;
            _shoppingAgentMode = policy['mode']! as String;
            _ownerExplicit = policy['ownerExplicit']! as bool;
          });
        }
      }, 'Could not load Profiles.');
    }
  }

  bool get _secureDaemon {
    final Uri uri = widget.daemonBaseUri;
    return uri.userInfo.isEmpty &&
        (uri.scheme == 'https' ||
            (uri.scheme == 'http' &&
                <String>{'localhost', '127.0.0.1', '::1'}.contains(uri.host)));
  }

  @override
  Widget build(BuildContext context) {
    final ProfileSession? session = _session;
    final TargetPlatform? platform = desktopMenuPlatform;
    final Widget content = _buildContent(
      hasIntegratedTitleBar:
          platform == TargetPlatform.windows ||
          platform == TargetPlatform.macOS,
    );
    if (platform == null ||
        (_secureDaemon &&
            !_restoreFailed &&
            session != null &&
            !session.profile.passwordChangeRequired)) {
      return content;
    }
    return DesktopMenuBar(
      platform: platform,
      navigationCollapsed: false,
      toggleNavigation: null,
      openSettings: null,
      agentCommands: const <DesktopMenuCommand>[],
      viewCommands: const <DesktopMenuCommand>[],
      child: content,
    );
  }

  Widget _buildContent({required bool hasIntegratedTitleBar}) {
    final ProfileSession? session = _session;
    if (!_secureDaemon) {
      return const Scaffold(
        body: Center(child: Text('Use an HTTPS daemon address to sign in.')),
      );
    }
    if (_restoreFailed) {
      // Usually the phone is off the tailnet: keep the session, keep trying,
      // and continue to the Thread (or a notification's Approval) on its own.
      return Scaffold(
        body: Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text(
                  'Not connected',
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 8),
                const Text(
                  "Alfred can't reach your daemon. Turn on Tailscale, and "
                  'Alfred continues on its own.',
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 16),
                OutlinedButton(
                  onPressed: _busy ? null : _restore,
                  child: const Text('Try again now'),
                ),
              ],
            ),
          ),
        ),
      );
    }
    if (session == null) {
      return _panel(
        _switching ? 'Switch Profile' : 'Sign in to Alfred',
        _CredentialsForm(
          label: 'Sign in',
          busy: _busy,
          onSubmit: (String username, String password) => _run(() async {
            await _saveSession(await _client.signIn(username, password));
          }, 'Could not sign in. Check your username and password.'),
        ),
      );
    }
    if (session.profile.passwordChangeRequired) {
      return _panel(
        'Choose a password',
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            _CredentialsForm(
              label: 'Save password',
              showUsername: false,
              passwordLabel: 'New password',
              busy: _busy,
              onSubmit: (String _, String password) => _run(() async {
                await _saveSession(
                  await _client.changePassword(session.token, password),
                );
              }, 'Choose a different password with at least 12 characters.'),
            ),
            TextButton(
              onPressed: _busy ? null : () => _leave(switching: false),
              child: const Text('Sign out'),
            ),
          ],
        ),
      );
    }

    return Stack(
      fit: StackFit.expand,
      children: <Widget>[
        Offstage(
          offstage: _showProfile && !hasIntegratedTitleBar,
          child: ExcludeFocus(
            excluding: _showProfile,
            child: widget.threadBuilder(
              session,
              () => unawaited(_openProfile(session)),
              () => unawaited(_leave(switching: false, expired: true)),
            ),
          ),
        ),
        if (_showProfile)
          Positioned.fill(
            top: hasIntegratedTitleBar ? desktopTitleBarHeight : 0,
            child: _profilePanel(session),
          ),
      ],
    );
  }

  Widget _profilePanel(ProfileSession session) {
    final String? resetUsername = _resetUsername;
    return _panel(
      'Profile',
      Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          Text(session.profile.username),
          TextButton(
            onPressed: _busy ? null : () => _leave(switching: true),
            child: const Text('Switch Profile'),
          ),
          TextButton(
            onPressed: _busy ? null : () => _leave(switching: false),
            child: const Text('Sign out'),
          ),
          if (session.profile.owner) ...<Widget>[
            const Divider(),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Enable Shopping List Module'),
              value: _shoppingEnabled,
              onChanged: _busy
                  ? null
                  : (bool enabled) => _run(() async {
                      final Map<String, Object?> settings = await _client
                          .updateShoppingListSettings(
                            session.token,
                            enabled: enabled,
                          );
                      if (mounted && identical(session, _session)) {
                        setState(
                          () => _shoppingEnabled = settings['enabled']! as bool,
                        );
                      }
                    }, 'Could not update Shopping List settings.'),
            ),
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Agent Shopping List Approval'),
              subtitle: const Text('Routine writes follow this Module policy.'),
              trailing: DropdownButton<String>(
                value: _shoppingAgentMode,
                items: const <DropdownMenuItem<String>>[
                  DropdownMenuItem(
                    value: 'explicit',
                    child: Text('Require Approval'),
                  ),
                  DropdownMenuItem(
                    value: 'automatic',
                    child: Text('Automatic edits'),
                  ),
                  DropdownMenuItem(
                    value: 'standing',
                    child: Text('Standing Approval'),
                  ),
                ],
                onChanged: _busy
                    ? null
                    : (String? mode) {
                        if (mode == null) return;
                        unawaited(
                          _run(() async {
                            final Map<String, Object?> settings = await _client
                                .updateShoppingListSettings(
                                  session.token,
                                  enabled: _shoppingEnabled,
                                  agentPolicy: ShoppingListAgentPolicy(
                                    mode: mode,
                                    ownerExplicit: _ownerExplicit,
                                  ),
                                );
                            final Map<String, Object?> policy =
                                settings['agentPolicy']!
                                    as Map<String, Object?>;
                            if (mounted && identical(session, _session)) {
                              setState(
                                () => _shoppingAgentMode =
                                    policy['mode']! as String,
                              );
                            }
                          }, 'Could not update Shopping List Approval policy.'),
                        );
                      },
              ),
            ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Require Owner Approval for other Profiles'),
              value: _ownerExplicit,
              onChanged: _busy
                  ? null
                  : (bool required) => unawaited(
                      _run(() async {
                        final Map<String, Object?> settings = await _client
                            .updateShoppingListSettings(
                              session.token,
                              enabled: _shoppingEnabled,
                              agentPolicy: ShoppingListAgentPolicy(
                                mode: _shoppingAgentMode,
                                ownerExplicit: required,
                              ),
                            );
                        final Map<String, Object?> policy =
                            settings['agentPolicy']! as Map<String, Object?>;
                        if (mounted && identical(session, _session)) {
                          setState(
                            () => _ownerExplicit =
                                policy['ownerExplicit']! as bool,
                          );
                        }
                      }, 'Could not update Shopping List Approval policy.'),
                    ),
            ),
            for (final AlfredProfile profile in _profiles.where(
              (AlfredProfile value) => !value.owner,
            ))
              ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text('${profile.username} · shared list'),
                trailing: DropdownButton<String>(
                  value: _shoppingAccess[profile.username] ?? 'none',
                  items: const <DropdownMenuItem<String>>[
                    DropdownMenuItem(value: 'none', child: Text('No access')),
                    DropdownMenuItem(value: 'view', child: Text('View')),
                    DropdownMenuItem(value: 'edit', child: Text('Edit')),
                  ],
                  onChanged: _busy
                      ? null
                      : (String? access) {
                          if (access == null) return;
                          unawaited(
                            _run(() async {
                              await _client.updateShoppingListSettings(
                                session.token,
                                enabled: _shoppingEnabled,
                                username: profile.username,
                                access: access,
                              );
                              if (mounted && identical(session, _session)) {
                                setState(
                                  () => _shoppingAccess[profile.username] =
                                      access,
                                );
                              }
                            }, 'Could not update Shopping List access.'),
                          );
                        },
                ),
              ),
            const Divider(),
            for (final AlfredProfile profile in _profiles.where(
              (AlfredProfile profile) => !profile.owner,
            ))
              ListTile(
                title: Text(profile.username),
                trailing: TextButton(
                  onPressed: _busy
                      ? null
                      : () => setState(() {
                          _resetUsername = profile.username;
                          _createProfile = false;
                        }),
                  child: const Text('Reset password'),
                ),
              ),
            if (!_createProfile && resetUsername == null)
              OutlinedButton(
                onPressed: _busy
                    ? null
                    : () => setState(() => _createProfile = true),
                child: const Text('Create Profile'),
              ),
            if (_createProfile || resetUsername != null)
              _CredentialsForm(
                key: ValueKey<String?>(resetUsername),
                label: resetUsername == null
                    ? 'Save Profile'
                    : 'Set temporary password',
                showUsername: resetUsername == null,
                passwordLabel: 'Temporary password',
                busy: _busy,
                onSubmit: (String username, String password) => _run(() async {
                  await _client.saveProfile(
                    session.token,
                    resetUsername ?? username,
                    password,
                    reset: resetUsername != null,
                  );
                  final List<AlfredProfile> profiles = await _client.profiles(
                    session.token,
                  );
                  if (mounted && identical(session, _session)) {
                    setState(() {
                      _profiles = profiles;
                      _createProfile = false;
                      _resetUsername = null;
                    });
                  }
                }, 'Could not save Profile. Check the username and password.'),
              ),
          ],
          TextButton(
            onPressed: () => setState(() => _showProfile = false),
            child: const Text('Back to Alfred'),
          ),
        ],
      ),
    );
  }

  Widget _panel(String title, Widget content) => Scaffold(
    body: SafeArea(
      child: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 420),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Text(title, style: Theme.of(context).textTheme.headlineSmall),
                const SizedBox(height: 16),
                if (_error case final String error)
                  Text(
                    error,
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  ),
                content,
              ],
            ),
          ),
        ),
      ),
    ),
  );
}

class _CredentialsForm extends StatefulWidget {
  const _CredentialsForm({
    super.key,
    required this.label,
    required this.busy,
    required this.onSubmit,
    this.showUsername = true,
    this.passwordLabel = 'Password',
  });

  final String label;
  final bool busy;
  final bool showUsername;
  final String passwordLabel;
  final Future<void> Function(String, String) onSubmit;

  @override
  State<_CredentialsForm> createState() => _CredentialsFormState();
}

class _CredentialsFormState extends State<_CredentialsForm> {
  final TextEditingController _username = TextEditingController();
  final TextEditingController _password = TextEditingController();

  @override
  void dispose() {
    _username.dispose();
    _password.dispose();
    super.dispose();
  }

  void _submit() {
    if (widget.busy) return;
    final String password = _password.text;
    _password.clear();
    unawaited(widget.onSubmit(_username.text.trim(), password));
  }

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: <Widget>[
      if (widget.showUsername)
        TextField(
          controller: _username,
          enabled: !widget.busy,
          decoration: const InputDecoration(labelText: 'Username'),
          textInputAction: TextInputAction.next,
        ),
      TextField(
        controller: _password,
        enabled: !widget.busy,
        decoration: InputDecoration(labelText: widget.passwordLabel),
        obscureText: true,
        autocorrect: false,
        enableSuggestions: false,
        onSubmitted: (String _) => _submit(),
      ),
      const SizedBox(height: 16),
      FilledButton(
        onPressed: widget.busy ? null : _submit,
        child: Text(widget.label),
      ),
    ],
  );
}
