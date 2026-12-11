import 'package:http/http.dart' as http;
import 'package:flutter/foundation.dart';
import 'package:material_ui/material_ui.dart';

import 'agent_appearance.dart';
import 'alfred_theme.dart';
import 'profile_client.dart';
import 'profile_screen.dart';
import 'desktop_updates_platform.dart';
import 'push_bridge.dart';
import 'thread_screen.dart';
import 'ws_client.dart';

export 'health_screen.dart' show HealthCheckScreen;

class AlfredApp extends StatefulWidget {
  const AlfredApp({
    super.key,
    required this.daemonBaseUri,
    this.httpClient,
    this.webSocketChannelFactory,
    this.requestIdGenerator,
    this.reconnectDelay,
    this.maxReconnectAttempts = 5,
    this.saveAgentAppearance,
    this.profileStorage,
    this.initialApprovalId,
    this.initialTriggerId,
    this.pushBridge,
  });

  final Uri daemonBaseUri;
  final http.Client? httpClient;
  final WebSocketChannelFactory? webSocketChannelFactory;
  final String Function()? requestIdGenerator;
  final ReconnectDelayBuilder? reconnectDelay;
  final int maxReconnectAttempts;
  final SaveAgentAppearance? saveAgentAppearance;
  final ProfileSessionStorage? profileStorage;

  /// The Approval a `/approvals/<id>` link opened the app on.
  final String? initialApprovalId;

  /// The Trigger a `/triggers/<id>` link opened the app on.
  final String? initialTriggerId;

  /// The device's push API; the platform's when omitted.
  final PushBridge? pushBridge;

  @override
  State<AlfredApp> createState() => _AlfredAppState();
}

class _AlfredAppState extends State<AlfredApp> {
  ThemeMode _themeMode = ThemeMode.light;

  /// The session a `/approvals/<id>` link opened on; a Profile that signs in
  /// after a switch must not land on another Profile's Approval.
  Object? _deepLinkSession;
  bool _deepLinkBound = false;

  String? _approvalLinkFor(ProfileSession? session) {
    if (widget.initialApprovalId == null) return null;
    if (!_deepLinkBound) {
      _deepLinkBound = true;
      _deepLinkSession = session;
    }
    return identical(_deepLinkSession, session)
        ? widget.initialApprovalId
        : null;
  }

  String? _triggerLinkFor(ProfileSession? session) {
    if (widget.initialTriggerId == null) return null;
    // Bound together with the Approval link: the session that opened it.
    _approvalLinkFor(session);
    return identical(_deepLinkSession, session)
        ? widget.initialTriggerId
        : null;
  }

  @override
  Widget build(BuildContext context) {
    Widget thread(
      ProfileSession? session,
      VoidCallback? profile,
      VoidCallback? expired, [
      Listenable? permissionsRequests,
    ]) => Stack(
      children: <Widget>[
        Positioned.fill(
          child: ThreadScreen(
            key: ObjectKey(session),
            daemonBaseUri: widget.daemonBaseUri,
            httpClient: widget.httpClient,
            webSocketChannelFactory: widget.webSocketChannelFactory,
            requestIdGenerator: widget.requestIdGenerator,
            reconnectDelay: widget.reconnectDelay,
            maxReconnectAttempts: widget.maxReconnectAttempts,
            saveAgentAppearance: widget.saveAgentAppearance,
            toggleTheme: () => setState(() {
              _themeMode = _themeMode == ThemeMode.light
                  ? ThemeMode.dark
                  : ThemeMode.light;
            }),
            sessionToken: session?.token,
            dictationStorage: switch ((widget.profileStorage, session)) {
              (
                final ProfileSessionStorage storage,
                final ProfileSession signedIn,
              ) =>
                (
                  storage: storage,
                  key:
                      'alfred-dictation-${widget.daemonBaseUri.origin}-${signedIn.profile.username}',
                ),
              _ => null,
            },
            owner: session?.profile.owner ?? false,
            onProfile: profile,
            onSessionExpired: expired,
            initialApprovalId: _approvalLinkFor(session),
            initialTriggerId: _triggerLinkFor(session),
            pushBridge: widget.pushBridge,
            permissionsRequests: permissionsRequests,
            desktopUpdateSettings:
                !kIsWeb &&
                    (defaultTargetPlatform == TargetPlatform.windows ||
                        defaultTargetPlatform == TargetPlatform.macOS ||
                        defaultTargetPlatform == TargetPlatform.linux)
                ? createDesktopUpdatesSettings(client: widget.httpClient)
                : null,
          ),
        ),
        if (!kIsWeb &&
            (defaultTargetPlatform == TargetPlatform.windows ||
                defaultTargetPlatform == TargetPlatform.macOS ||
                defaultTargetPlatform == TargetPlatform.linux))
          Offstage(
            child: createDesktopUpdateMonitor(client: widget.httpClient),
          ),
      ],
    );
    return MaterialApp(
      title: 'Alfred',
      debugShowCheckedModeBanner: false,
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      theme: alfredTheme(Brightness.light),
      darkTheme: alfredTheme(Brightness.dark),
      themeMode: _themeMode,
      home: widget.profileStorage == null
          ? thread(null, null, null)
          : ProfileScreen(
              daemonBaseUri: widget.daemonBaseUri,
              storage: widget.profileStorage!,
              httpClient: widget.httpClient,
              threadBuilder: thread,
              pushBridge: widget.pushBridge,
            ),
    );
  }
}
