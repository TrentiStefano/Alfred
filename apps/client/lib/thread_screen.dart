import 'dart:async';
import 'dart:math' as math;

import 'package:cupertino_ui/cupertino_ui.dart'
    show CupertinoTextSelectionControls;
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/semantics.dart' show OrdinalSortKey;
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'a2ui/a2ui_surface_view.dart';
import 'a2ui/shopping_draft_surface.dart';
import 'agent_appearance.dart';
import 'agent_editor.dart';
import 'alfred_theme.dart';
import 'activity_status_line.dart';
import 'approval_card.dart';
import 'approvals_screen.dart';
import 'attachment_opener.dart';
import 'attachment_drop.dart';
import 'attachment_picker.dart';
import 'attachments.dart';
import 'attachments_screen.dart';
import 'desktop_menu_bar.dart';
import 'desktop_shell.dart';
import 'dictation_settings.dart';
import 'floating_surface.dart';
import 'handoff_card.dart';
import 'health_screen.dart';
import 'host_update_settings.dart';
import 'interruption_markers.dart';
import 'notifications.dart';
import 'connectors_screen.dart';
import 'permissions_screen.dart';
import 'phone_route.dart';
import 'push_bridge.dart';
import 'profile_client.dart';
import 'shopping_list_screen.dart';
import 'theme/appearance_section.dart';
import 'theme/theme_controller.dart';
import 'theme/theme_tokens.dart';
import 'trigger_thread.dart';
import 'trigger_webhook_section.dart';
import 'triggers.dart';
import 'triggers_screen.dart';
import 'ws_client.dart';
import 'web_install.dart';
import 'voice_input.dart';
import 'voice_mode_screen.dart';
import 'voice_surface_view.dart';
import 'voice_provider_settings.dart';
import 'voice_spoken_approval.dart';
import 'voice_audio.dart';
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
    this.themeController,
    this.toggleTheme,
    this.sessionToken,
    this.owner = false,
    this.onSessionExpired,
    this.onProfile,
    this.initialApprovalId,
    this.initialTriggerId,
    this.pushBridge,
    this.dictationStorage,
    this.voiceAudio,
    this.permissionsRequests,
    this.desktopUpdateSettings,
    this.attachmentPicker,
    this.attachmentOpener,
    this.attachmentDropSource,
    this.webOverrideForTest = kIsWeb,
  });

  final Uri daemonBaseUri;
  final http.Client? httpClient;
  final WebSocketChannelFactory? webSocketChannelFactory;
  final String Function()? requestIdGenerator;
  final ReconnectDelayBuilder? reconnectDelay;
  final int maxReconnectAttempts;
  final SaveAgentAppearance? saveAgentAppearance;
  final ThemeController? themeController;
  final VoidCallback? toggleTheme;
  final String? sessionToken;

  /// Whether the signed-in Profile is the Owner, who may change the rules for every Profile.
  final bool owner;
  final VoidCallback? onSessionExpired;
  final VoidCallback? onProfile;

  /// Opens the Approvals inbox on this Approval, from a `/approvals/<id>` link.
  final String? initialApprovalId;

  /// Opens this Trigger's Thread, from a `/triggers/<id>` link.
  final String? initialTriggerId;

  /// The device's notifications and app badge; the platform's by default.
  final PushBridge? pushBridge;
  final DictationStorage? dictationStorage;
  final VoiceAudio? voiceAudio;

  /// Notifies when something outside the Thread, such as the Owner's Shopping
  /// List settings, asks to open the Permissions page.
  final Listenable? permissionsRequests;
  final Widget? desktopUpdateSettings;

  /// The camera, photo library and file picker; the platform's by default.
  final AttachmentPicker? attachmentPicker;

  /// Opens a tapped file Attachment; the platform's by default.
  final AttachmentOpener? attachmentOpener;

  /// Drops and pastes on the wide layouts; the platform's by default.
  final AttachmentDropSource? attachmentDropSource;
  final bool webOverrideForTest;

  @override
  State<ThreadScreen> createState() => _ThreadScreenState();
}

class _ThreadScreenState extends State<ThreadScreen>
    with WidgetsBindingObserver {
  late final AlfredWsClient _client;
  http.Client? _ownedHttpClient;
  NotificationsController? _notifications;
  late final PushBridge _pushBridge = widget.pushBridge ?? platformPushBridge();

  /// The count last put on the app badge; null until the daemon has told us.
  int? _badge;
  ProfileClient? _profiles;
  final TextEditingController _composerController = TextEditingController();
  bool _hasDraft = false;
  late final AttachmentPicker _attachmentPicker =
      widget.attachmentPicker ?? platformAttachmentPicker();

  /// The photos and files the next message carries; null when signed out.
  ComposerAttachments? _attachments;

  /// Where photos and files are dropped or pasted from, on the wide layouts.
  late final AttachmentDropSource? _dropSource =
      widget.attachmentDropSource ?? platformAttachmentDropSource();
  void Function()? _stopDropListening;
  bool _dropHover = false;
  VoiceInput? _voice;
  late final DictationSettings _dictation = DictationSettings(
    widget.dictationStorage,
  );
  bool _showDetails = false;
  String? _expandedSurfaceId;
  final Map<String, A2uiSurfaceController> _surfaceControllers =
      <String, A2uiSurfaceController>{};
  final Set<A2uiSurfaceController> _pushedSurfaceControllers =
      <A2uiSurfaceController>{};
  final Set<A2uiSurfaceController> _deferredSurfaceDisposals =
      <A2uiSurfaceController>{};
  bool _showShoppingList = false;
  bool _shoppingListPinned = false;
  bool _shoppingListAvailable = false;
  int _modulesRequest = 0;
  final GlobalKey<ScaffoldState> _threadScaffoldKey =
      GlobalKey<ScaffoldState>();
  bool _showPermissions = false;
  bool _showAttachments = false;
  bool _showConnectors = false;
  bool _showTriggers = false;

  /// The Trigger whose Thread is open; null otherwise.
  Trigger? _trigger;

  /// The open Trigger's runs by id, as last listed.
  Map<String, TriggerRun> _triggerRuns = const <String, TriggerRun>{};
  int _triggerRunsRequest = 0;
  String? _triggerThreadSignature;

  /// Counts requests to show Settings on the desktop, such as to open
  /// Permissions from a link.
  int _settingsRequest = 0;
  // A notification's deep link opens the Approvals inbox on that Approval.
  // On the phone it opens as a page instead; see [didChangeDependencies].
  bool _showApprovals = false;
  String? _approvalsFocus;
  bool _deepLinkHandled = false;
  AgentAppearance? _savedAppearance;
  bool _appearanceLoaded = false;
  int _appearanceRequest = 0;

  /// The Profile's Agents as last listed, Main Agent first.
  List<AgentSummary> _agents = const <AgentSummary>[];
  int _agentsRequest = 0;

  /// The Subagent whose direct Thread is open; null for the Main Agent Thread.
  AgentSummary? _subagent;

  /// Whether the open Subagent Thread is its read-only delegated Thread.
  bool _delegated = false;
  Timer? _draftRefreshTimer;
  Timer? _hostUpdateRefreshTimer;
  List<Map<String, Object?>> _shoppingDrafts = <Map<String, Object?>>[];
  int _draftRequest = 0;
  HostUpdateSettings? _hostUpdateSettings;
  int _hostUpdateRequest = 0;

  /// Tools whose `write` calls the signed-in Profile may approve and allow
  /// from now on, as of the rules last read. Read again on every rule change.
  Set<String> _standingOffers = const <String>{};
  Map<String, ToolRules> _toolRulesByName = const <String, ToolRules>{};
  List<ActionPreference> _actionPreferences = const <ActionPreference>[];
  int? _rulesRevision;
  int? _themeRevision;
  int _rulesRequest = 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.permissionsRequests?.addListener(_onPermissionsRequested);
    if (widget.sessionToken != null) {
      final http.Client client =
          widget.httpClient ?? (_ownedHttpClient = http.Client());
      _profiles = ProfileClient(widget.daemonBaseUri, client);
      _attachments = ComposerAttachments(
        AttachmentClient(
          daemonBaseUri: widget.daemonBaseUri,
          token: widget.sessionToken!,
          httpClient: client,
        ),
      )..addListener(_onAttachmentsChanged);
      _voice = VoiceInput.available(
        daemon: widget.daemonBaseUri,
        token: widget.sessionToken!,
        httpClient: client,
        onFinal: _completeDictation,
        onDraft: _insertDictation,
        audio: widget.voiceAudio,
        channelFactory: widget.webSocketChannelFactory,
        onVoiceTurn: (String text) => _client.pendingRequestId == null
            ? _client.submitPrompt(text)
            : null,
      );
      _voice?.addListener(_voiceChanged);
      if (_voice != null) {
        _dictation.addListener(_syncVoiceLanguage);
        unawaited(_dictation.load());
      }
      if (detectWebInstallState() == WebInstallState.installed) {
        _notifications = NotificationsController(
          bridge: _pushBridge,
          daemonBaseUri: widget.daemonBaseUri,
          token: widget.sessionToken!,
          appOrigin: Uri.base.origin,
          httpClient: client,
        );
        unawaited(_notifications!.syncOnLaunch());
      }
    }
    _client = AlfredWsClient(
      daemonBaseUri: widget.daemonBaseUri,
      channelFactory: widget.webSocketChannelFactory,
      requestIdGenerator: widget.requestIdGenerator,
      reconnectDelay: widget.reconnectDelay,
      maxReconnectAttempts: widget.maxReconnectAttempts,
      sessionToken: widget.sessionToken,
      onSessionExpired: widget.onSessionExpired,
      onSnapshot: () {
        _syncBadge(afterSnapshot: true);
        unawaited(_refreshHostUpdateSettings());
        final VoiceInput? voice = _voice;
        if (voice != null && !voice.enabled) {
          unawaited(voice.checkAvailability());
        }
        unawaited(_loadAgentAppearance());
        unawaited(_loadAgents());
        unawaited(_loadModules());
      },
    );
    _client.addListener(_syncBadge);
    _client.addListener(_checkVoiceConnection);
    _client.addListener(_onRulesChanged);
    _themeRevision = _client.themeRevision;
    if (widget.themeController != null) {
      unawaited(
        widget.themeController!.bindSession(_profiles, widget.sessionToken),
      );
    }
    _client.addListener(_onRefusedSubmission);
    _client.addListener(_onTriggerThreadChanged);
    _client.addListener(_syncSurfaceControllers);
    _composerController.addListener(_onDraftChanged);
    _client.connect();
    if (_profiles != null) {
      unawaited(_refreshShoppingDrafts());
      _draftRefreshTimer = Timer.periodic(
        const Duration(seconds: 2),
        (_) => unawaited(_refreshShoppingDrafts()),
      );
    }
    if (widget.owner && _profiles != null) {
      unawaited(_refreshHostUpdateSettings());
      _hostUpdateRefreshTimer = Timer.periodic(const Duration(minutes: 5), (_) {
        if (WidgetsBinding.instance.lifecycleState ==
            AppLifecycleState.resumed) {
          unawaited(_refreshHostUpdateSettings());
        }
      });
    }
  }

  /// Listens for drops and pastes only while the wide layout shows.
  void _syncDropListening() {
    final AttachmentDropSource? source = _dropSource;
    final bool wanted =
        source != null && _attachments != null && !isPhoneLayout(context);
    if (wanted && _stopDropListening == null) {
      _stopDropListening = source.listen(
        onFiles: (List<PickedFile> files) {
          if (mounted) _addAttachments(files);
        },
        onHover: (bool hovering) {
          if (mounted && hovering != _dropHover) {
            setState(() => _dropHover = hovering);
          }
        },
      );
    } else if (!wanted && _stopDropListening != null) {
      _stopDropListening!();
      _stopDropListening = null;
      _dropHover = false;
    }
  }

  @override
  void dispose() {
    _stopDropListening?.call();
    WidgetsBinding.instance.removeObserver(this);
    _client.removeListener(_syncBadge);
    _client.removeListener(_checkVoiceConnection);
    widget.permissionsRequests?.removeListener(_onPermissionsRequested);
    _client.removeListener(_onRulesChanged);
    _client.removeListener(_onRefusedSubmission);
    _client.removeListener(_onTriggerThreadChanged);
    _client.removeListener(_syncSurfaceControllers);
    _clearSurfaceControllers();
    _attachments?.removeListener(_onAttachmentsChanged);
    _attachments?.dispose();
    _composerController.removeListener(_onDraftChanged);
    _voice?.dispose();
    _dictation.removeListener(_syncVoiceLanguage);
    _dictation.dispose();
    _composerController.dispose();
    _draftRefreshTimer?.cancel();
    _hostUpdateRefreshTimer?.cancel();
    _notifications?.dispose();
    _client.dispose();
    _ownedHttpClient?.close();
    super.dispose();
  }

  /// Keeps the Home Screen badge equal to the waiting Approvals while the app
  /// is open. It waits for the daemon's first snapshot, so being offline never
  /// clears a badge a notification set.
  void _syncBadge({bool afterSnapshot = false}) {
    if (_badge == null && !afterSnapshot) return;
    final int count = _client.pendingApprovals.length;
    if (count == _badge) return;
    _badge = count;
    unawaited(_pushBridge.setBadge(count));
  }

  void _onRulesChanged() {
    if (_profiles != null && _client.themeRevision != _themeRevision) {
      _themeRevision = _client.themeRevision;
      unawaited(widget.themeController?.syncFromDaemon());
    }
    if (_profiles == null || _client.rulesRevision == _rulesRevision) return;
    unawaited(_loadStandingOffers());
    unawaited(_loadModules());
  }

  /// Reads which Tools offer "Approve and allow from now on" and refreshes
  /// live Tool rules + individual action preferences on every rule change.
  Future<void> _loadStandingOffers() async {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (profiles == null || token == null) return;
    final int request = ++_rulesRequest;
    _rulesRevision = _client.rulesRevision;
    try {
      final PermissionsPage page = await profiles.loadPermissionsPage(token);
      if (!mounted || request != _rulesRequest) return;
      setState(() {
        _toolRulesByName = <String, ToolRules>{
          for (final ToolRules tool in page.tools) tool.tool: tool,
        };
        _actionPreferences = page.preferences;
        _standingOffers = <String>{
          for (final ToolRules tool in page.tools)
            // Under Owner explicit Approval every call asks the Owner, so
            // a Standing Approval would never apply.
            if (tool.governed &&
                tool.standingAllowed &&
                !tool.ownerExplicit &&
                tool.effectiveRisk == 'write')
              tool.tool,
        };
      });
    } catch (_) {
      // Without the rules the card offers only Approve and Reject.
      if (!mounted || request != _rulesRequest) return;
      setState(() {
        _standingOffers = const <String>{};
        _toolRulesByName = const <String, ToolRules>{};
        _actionPreferences = const <ActionPreference>[];
      });
    }
  }

  /// Refreshes [approval.policy] against live rules loaded from `/auth/permissions`.
  ApprovalPolicy? _policyOf(Approval approval) {
    final ApprovalPolicy? base = approval.policy;
    if (base == null) return null;
    final ToolRules? tool = _toolRulesByName[approval.tool];
    if (tool == null) return base;
    if (approval.requestedBy != null || !tool.governed) return base;
    final bool destructive =
        approval.risk == ApprovalRisk.destructive ||
        tool.effectiveRisk == 'destructive';
    final bool canRemember =
        !destructive &&
        tool.effectiveRisk == 'write' &&
        tool.standingAllowed &&
        !tool.ownerExplicit;
    final String? rememberReason = canRemember
        ? null
        : destructive
        ? 'Destructive calls always ask and cannot be remembered.'
        : tool.ownerExplicit
        ? 'Every call to this Tool asks the Owner.'
        : !tool.standingAllowed
        ? "The Owner hasn't allowed Standing Approval for this Tool."
        : base.rememberUnavailableReason;
    final ActionPreference? matchingPref = _actionPreferences
        .where(
          (ActionPreference p) =>
              !p.expired &&
              p.scope.tool == base.scope.tool &&
              p.scope.agentId == base.scope.agentId &&
              p.scope.target?.key == base.scope.target?.key &&
              _sameJson(p.scope.target?.value, base.scope.target?.value) &&
              _sameJson(p.scope.conditions, base.scope.conditions),
        )
        .firstOrNull;
    final EffectiveRuleSummary defaultRule = tool.ownerExplicit
        ? EffectiveRuleSummary(
            effect: EffectiveRuleEffect.askOwner,
            risk: tool.effectiveRisk,
            source: EffectiveRuleSource.ownerExplicit,
            passwordRequired: destructive,
          )
        : destructive
        ? EffectiveRuleSummary(
            effect: EffectiveRuleEffect.ask,
            risk: 'destructive',
            source:
                tool.ownRisk == 'destructive' &&
                    (tool.baseline ?? tool.builtInRisk) != 'destructive'
                ? EffectiveRuleSource.profileRisk
                : EffectiveRuleSource.ownerBaseline,
            passwordRequired: true,
          )
        : tool.standingAllowed && tool.standingApproval
        ? const EffectiveRuleSummary(
            effect: EffectiveRuleEffect.allow,
            risk: 'write',
            source: EffectiveRuleSource.broaderStanding,
            passwordRequired: false,
          )
        : EffectiveRuleSummary(
            effect: EffectiveRuleEffect.ask,
            risk: tool.effectiveRisk,
            source:
                tool.ownRisk == 'write' &&
                    (tool.baseline ?? tool.builtInRisk) == 'read'
                ? EffectiveRuleSource.profileRisk
                : EffectiveRuleSource.ownerBaseline,
            passwordRequired: false,
          );
    final EffectiveRuleSummary effectiveRule =
        matchingPref?.mode == ActionPreferenceMode.alwaysAsk &&
            !destructive &&
            !tool.ownerExplicit
        ? const EffectiveRuleSummary(
            effect: EffectiveRuleEffect.ask,
            risk: 'write',
            source: EffectiveRuleSource.alwaysAsk,
            passwordRequired: false,
          )
        : matchingPref?.mode == ActionPreferenceMode.remember &&
              !destructive &&
              !tool.ownerExplicit &&
              tool.standingAllowed
        ? const EffectiveRuleSummary(
            effect: EffectiveRuleEffect.allow,
            risk: 'write',
            source: EffectiveRuleSource.scopedStanding,
            passwordRequired: false,
          )
        : defaultRule;
    return ApprovalPolicy(
      effectiveRule: effectiveRule,
      defaultRule: defaultRule,
      preference: matchingPref?.mode,
      preferenceId: matchingPref?.id,
      scope: base.scope,
      canRemember: canRemember,
      rememberUnavailableReason: rememberReason,
      canAlwaysAsk: base.canAlwaysAsk,
      alwaysAskUnavailableReason: base.alwaysAskUnavailableReason,
    );
  }

  static bool _sameJson(Object? a, Object? b) {
    if (identical(a, b) || a == b) return true;
    if (a is List<Object?> && b is List<Object?>) {
      if (a.length != b.length) return false;
      for (int i = 0; i < a.length; i += 1) {
        if (!_sameJson(a[i], b[i])) return false;
      }
      return true;
    }
    if (a is Map<String, Object?> && b is Map<String, Object?>) {
      if (a.length != b.length) return false;
      for (final String key in a.keys) {
        if (!b.containsKey(key) || !_sameJson(a[key], b[key])) return false;
      }
      return true;
    }
    return false;
  }

  /// How the Agent that asked for [approval] looks to the Profile: one of its
  /// own Agents, unless an Owner rule routed the Approval here from another
  /// Profile.
  AgentAppearance? _agentOf(Approval approval) {
    if (approval.requestedBy != null) return null;
    return _agents
        .where((AgentSummary agent) => agent.id == approval.agentId)
        .firstOrNull
        ?.appearance;
  }

  /// Whether [approval] waits inline in the open Thread: a call made in it, or
  /// one a Subagent made answering the questions this Thread delegated.
  bool _waitsHere(Approval approval) {
    final String? threadId = _client.thread?.id;
    return threadId != null &&
        approval.requestedBy == null &&
        (approval.threadId == threadId || approval.delegatedFrom == threadId);
  }

  /// Only a `write` call from this Profile's own Agent, where the rules allow a
  /// Standing Approval; an Approval routed here from another Profile never.
  bool _canAllowFromNowOn(Approval approval) =>
      approval.requestedBy == null &&
      approval.risk == ApprovalRisk.write &&
      _standingOffers.contains(approval.tool);

  Future<void> _refreshShoppingDrafts() async {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (profiles == null || token == null) return;
    final int request = ++_draftRequest;
    try {
      final List<Map<String, Object?>> drafts = await profiles
          .shoppingListDrafts(token);
      if (!mounted || request != _draftRequest) return;
      setState(() {
        _shoppingDrafts = drafts;
        for (final Map<String, Object?> draft in drafts) {
          if (draft['surface'] is! Map) continue;
          final AdaptedShoppingDraft adapted = adaptShoppingDraftSurface(draft);
          if (adapted.draftId.isEmpty) continue;
          final String controllerKey = shoppingSurfaceId(adapted.draftId);
          final A2uiSurfaceController? existing =
              _surfaceControllers[controllerKey];
          if (existing == null) {
            _surfaceControllers[controllerKey] = A2uiSurfaceController(
              adapted.surface,
            );
          } else {
            existing.updateFromServer(adapted.surface);
          }
        }
      });
    } on ProfileRequestFailure catch (_) {
      if (!mounted || request != _draftRequest) return;
      setState(() => _shoppingDrafts = <Map<String, Object?>>[]);
    } catch (_) {
      // Keep any still-current surfaces visible while a temporary request fails.
    }
  }

  Future<void> _refreshHostUpdateSettings() async {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (!widget.owner || profiles == null || token == null) return;
    final int request = ++_hostUpdateRequest;
    try {
      final HostUpdateSettings settings = await profiles.loadHostUpdateSettings(
        token,
      );
      if (!mounted || request != _hostUpdateRequest) return;
      setState(() => _hostUpdateSettings = settings);
    } on Object {
      // Keep the most recent result visible while the daemon is unavailable.
    }
  }

  Future<void> _dismissHostUpdate(String version) async {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (!widget.owner || profiles == null || token == null) return;
    try {
      final HostUpdateSettings settings = await profiles.dismissHostUpdate(
        token,
        version,
      );
      if (mounted) setState(() => _hostUpdateSettings = settings);
    } on Object {
      await _refreshHostUpdateSettings();
    }
  }

  Future<void> _sendShoppingListAction({
    required String draftId,
    required String surfaceId,
    required String componentId,
    required String name,
    String? listId,
    String? items,
  }) async {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (profiles == null || token == null) return;
    try {
      final Map<String, Object?> result = await profiles
          .sendShoppingListA2uiAction(
            token,
            draftId,
            surfaceId,
            componentId,
            name,
            listId: listId,
            items: items,
          );
      if (mounted && result['status'] == 'submitted') {
        final bool approval = result['approval'] == true;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              approval
                  ? 'Batch submitted for Approval.'
                  : 'Shopping List updated.',
            ),
          ),
        );
      } else if (mounted && result['status'] == 'canceled') {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Batch canceled. No items were added.')),
        );
      }
      await _refreshShoppingDrafts();
    } on ProfileRequestFailure catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            error.status == 409
                ? 'This Shopping List draft is no longer active. Refresh the Thread.'
                : 'The Shopping List action could not be completed.',
          ),
        ),
      );
      await _refreshShoppingDrafts();
    }
  }

  void _onDraftChanged() {
    final bool hasDraft = _composerController.text.trim().isNotEmpty;
    if (hasDraft != _hasDraft) {
      setState(() {
        _hasDraft = hasDraft;
      });
    }
  }

  void _onAttachmentsChanged() {
    if (mounted) setState(() {});
  }

  /// A message refused for its Attachments comes back into the Chat composer.
  void _onRefusedSubmission() {
    final RefusedSubmission? refused = _client.takeRefusedSubmission();
    if (refused == null) return;
    if (_composerController.text.trim().isEmpty) {
      _composerController.text = refused.submission.text;
    }
    _attachments?.restore(refused.submission.attachments, refused.reason);
  }

  /// Whether the Chat composer holds text or Attachments, sent or not yet.
  bool get _hasPending => _hasDraft || !(_attachments?.isEmpty ?? true);

  /// Whether there is something to send: text, or Attachments that finished
  /// uploading.
  bool get _canSendDraft {
    final ComposerAttachments? attachments = _attachments;
    if (attachments != null && !attachments.ready) return false;
    return _hasDraft || (attachments != null && !attachments.isEmpty);
  }

  /// Sends [text] with the pending Attachments, and empties the Chat composer's
  /// Attachments if it went out. Returns the request id, or null.
  String? _submitWithAttachments(String text) {
    final ComposerAttachments? attachments = _attachments;
    if (attachments != null && !attachments.ready) return null;
    final String? requestId = _client.submitPrompt(
      text,
      attachments: attachments?.refs ?? const <AttachmentRef>[],
    );
    if (requestId != null) attachments?.clear();
    return requestId;
  }

  void _handleSubmit() {
    final String text = _composerController.text;
    if (!_canSendDraft ||
        !_client.canSubmit ||
        _client.pendingRequestId != null ||
        (_voice?.active ?? false)) {
      return;
    }
    if (_submitWithAttachments(text) != null) _composerController.clear();
  }

  void _addAttachments(List<PickedFile> files) {
    final ComposerAttachments? attachments = _attachments;
    if (attachments == null) return;
    attachments.threadId = _client.thread?.id;
    attachments.add(files);
  }

  Widget? _attachButton({required bool enabled, required bool phone}) {
    final ComposerAttachments? attachments = _attachments;
    if (attachments == null) return null;
    return AttachButton(
      picker: _attachmentPicker,
      enabled: enabled && !attachments.isFull,
      offerCamera: phone,
      onPicked: _addAttachments,
    );
  }

  Widget _pendingAttachments() {
    final ComposerAttachments? attachments = _attachments;
    return attachments == null
        ? const SizedBox.shrink()
        : PendingAttachmentStrip(attachments: attachments);
  }

  /// Opens the Permissions page from a link elsewhere, such as the Shopping
  /// List's settings: in Settings on the desktop, as a page on a phone.
  void _openPermissions() {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (profiles == null) return;
    if (isPhoneLayout(context)) {
      if (token == null) return;
      unawaited(
        pushPhonePage<void>(
          context,
          (BuildContext page) => _permissionsPage(
            profiles,
            token,
            onBack: () => unawaited(Navigator.of(page).maybePop()),
          ),
        ),
      );
      return;
    }
    setState(() {
      _showShoppingList = false;
      _showPermissions = true;
      _settingsRequest += 1;
    });
  }

  /// Opens Attachments on top of the phone's Settings page.
  void _openAttachmentsPage() {
    final AttachmentClient? client = _attachments?.client;
    if (client == null) return;
    unawaited(
      pushPhonePage<void>(
        context,
        (BuildContext page) => AttachmentsScreen(
          client: client,
          onBack: () => unawaited(Navigator.of(page).maybePop()),
        ),
      ),
    );
  }

  /// Opens Connectors on top of the phone's Settings page.
  void _openConnectorsPage() {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (profiles == null || token == null) return;
    unawaited(
      pushPhonePage<void>(
        context,
        (BuildContext page) => ConnectorsScreen(
          profiles: profiles,
          token: token,
          onBack: () => unawaited(Navigator.of(page).maybePop()),
          onOpenPermissions: () {
            Navigator.of(page).pop();
            Navigator.of(context).pop();
            _openPermissions();
          },
        ),
      ),
    );
  }

  Widget _permissionsPage(
    ProfileClient profiles,
    String token, {
    required VoidCallback onBack,
  }) => PermissionsScreen(
    key: ValueKey<String>('permissions-$token'),
    client: _client,
    profiles: profiles,
    token: token,
    owner: widget.owner,
    onBack: onBack,
  );

  Widget _shoppingListPage(String token, {required VoidCallback onBack}) =>
      ShoppingListScreen(
        key: ValueKey<String>('shopping-list-$token'),
        baseUri: widget.daemonBaseUri,
        token: token,
        httpClient: widget.httpClient,
        onBack: onBack,
        onPinnedChanged: (bool pinned) =>
            setState(() => _shoppingListPinned = pinned),
        onOpenPermissions: _profiles == null ? null : _openPermissions,
      );

  Widget _approvalsPage({
    required String? focusId,
    required VoidCallback onBack,
    required VoidCallback onShowAll,
  }) => ApprovalsScreen(
    client: _client,
    focusId: focusId,
    onBack: onBack,
    onShowAll: onShowAll,
    canAllowFromNowOn: _canAllowFromNowOn,
    policyOf: _policyOf,
    agentOf: _agentOf,
    attachmentClient: _attachments?.client,
    attachmentOpener: widget.attachmentOpener ?? openAttachmentFile,
  );

  /// Opens the Shopping List: a page on the phone, in place on the Desktop.
  void _openShoppingList() {
    final String? token = widget.sessionToken;
    if (!isPhoneLayout(context)) {
      setState(() => _showShoppingList = true);
      return;
    }
    if (token == null) return;
    unawaited(
      pushPhonePage<void>(
        context,
        (BuildContext page) => _shoppingListPage(
          token,
          onBack: () => unawaited(Navigator.of(page).maybePop()),
        ),
      ),
    );
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _syncDropListening();
    if (_deepLinkHandled) return;
    _deepLinkHandled = true;
    final String? triggerId = widget.initialTriggerId;
    if (triggerId != null) {
      unawaited(_openTriggerById(triggerId));
      return;
    }
    final String? approvalId = widget.initialApprovalId;
    if (approvalId == null) return;
    // A notification's deep link opens the Approvals inbox on that Approval,
    // with the Thread beneath on the phone.
    if (isPhoneLayout(context)) {
      WidgetsBinding.instance.addPostFrameCallback((Duration _) {
        if (mounted) _openApprovals(focus: approvalId);
      });
    } else {
      _showApprovals = true;
      _approvalsFocus = approvalId;
    }
  }

  /// Opens a Trigger's Thread from a notification's link; a Trigger that is
  /// gone (or not this Profile's) leaves the Thread as it is.
  Future<void> _openTriggerById(String id) async {
    final String? token = widget.sessionToken;
    final ProfileClient? profiles = _profiles;
    if (token == null || profiles == null) return;
    try {
      final List<Trigger> triggers = await profiles.loadTriggers(token);
      final Trigger? trigger = triggers
          .where((Trigger candidate) => candidate.id == id)
          .firstOrNull;
      if (trigger != null && mounted) _openTrigger(trigger);
    } on Object {
      // The Triggers page shows the failure when it is opened.
    }
  }

  void _onPermissionsRequested() => _openPermissions();

  void _openHealthScreen() {
    unawaited(
      pushPhonePage<void>(
        context,
        (BuildContext _) => HealthCheckScreen(
          daemonBaseUri: widget.daemonBaseUri,
          httpClient: widget.httpClient,
          toggleTheme: widget.toggleTheme,
          appearanceSettings: widget.themeController == null
              ? null
              : AppearanceSection(controller: widget.themeController!),
          notifications: _notifications,
          desktopUpdates: widget.desktopUpdateSettings,
          hostSettings: _hostSettings(),
          dictationSettings: _voice == null
              ? null
              : DictationSettingsTile(settings: _dictation),
          voiceProviderSettings: _voiceProviderSettings(),
          onPermissions: _profiles == null
              ? null
              : () {
                  Navigator.of(context).pop();
                  _openPermissions();
                },
          onAttachments: _attachments == null ? null : _openAttachmentsPage,
          onConnectors: _connectorsEntry() ? _openConnectorsPage : null,
        ),
      ).then((_) {
        if (mounted) unawaited(_loadModules());
      }),
    );
  }

  /// Whether Settings offers the Connectors page: the Owner's, signed in.
  bool _connectorsEntry() =>
      widget.owner && _profiles != null && widget.sessionToken != null;

  Widget? _hostSettings() {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (!widget.owner || profiles == null || token == null) return null;
    return HostUpdateSettingsSection(profiles: profiles, token: token);
  }

  Widget? _voiceProviderSettings() {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (!widget.owner || profiles == null || token == null) return null;
    return VoiceProviderSettingsSection(
      profiles: profiles,
      token: token,
      language: _dictation.language,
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

  Future<void> _loadModules() async {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (profiles == null || token == null) return;
    final int request = ++_modulesRequest;
    try {
      final Map<String, Object?> data = await profiles.shoppingList(token);
      if (!mounted || request != _modulesRequest) return;
      final bool enabled = data['enabled'] != false;
      final String? access = data['access'] as String?;
      final List<Object?>? lists = data['lists'] as List<Object?>?;
      final bool hasList =
          access != 'none' || (lists != null && lists.isNotEmpty);
      setState(() {
        _shoppingListAvailable = enabled && hasList;
        if (data['pinned'] case final bool pinned) {
          _shoppingListPinned = pinned;
        }
      });
    } on ProfileRequestFailure catch (failure) {
      if (!mounted || request != _modulesRequest) return;
      if (failure.status == 403 || failure.status == 404) {
        setState(() => _shoppingListAvailable = false);
      }
    } catch (_) {
      // Keep the last confirmed Module availability.
    }
  }

  List<_ModuleEntry> _availableModules() => <_ModuleEntry>[
    if (widget.sessionToken != null && _shoppingListAvailable)
      _ModuleEntry(
        id: 'shopping_list',
        title: 'Shopping List',
        subtitle: 'Shared & private items',
        icon: Icons.shopping_basket_outlined,
        onOpen: _openShoppingList,
      ),
  ];

  Future<void> _loadAgents() async {
    final ProfileClient? profiles = _profiles;
    if (profiles == null) return;
    final int request = ++_agentsRequest;
    try {
      final List<AgentSummary> agents = await profiles.loadAgents(
        widget.sessionToken!,
      );
      if (!mounted || request != _agentsRequest) return;
      setState(() {
        _agents = agents;
        final String? open = _subagent?.id;
        _subagent = open == null
            ? null
            : agents
                  .where((AgentSummary agent) => agent.id == open)
                  .firstOrNull;
        if (_subagent?.delegatedThreadId == null) _delegated = false;
      });
    } catch (_) {
      // Keep the Agents last listed; the Main Agent Thread works without them.
    }
  }

  void _clearSurfaceControllers() {
    for (final A2uiSurfaceController controller in _surfaceControllers.values) {
      if (_pushedSurfaceControllers.contains(controller)) {
        _deferredSurfaceDisposals.add(controller);
      } else {
        controller.dispose();
      }
    }
    _surfaceControllers.clear();
    _expandedSurfaceId = null;
  }

  void _syncSurfaceControllers() {
    final List<ThreadMessage> messages =
        _client.thread?.messages ?? const <ThreadMessage>[];
    final Set<String> activeIds = <String>{};
    for (final ThreadMessage msg in messages) {
      final Map<String, Object?>? surface = msg.surface;
      final String? surfaceId = surface?['surfaceId'] as String?;
      if (surface == null || surfaceId == null) continue;
      activeIds.add(surfaceId);
      final A2uiSurfaceController? existing = _surfaceControllers[surfaceId];
      if (existing == null) {
        _surfaceControllers[surfaceId] = A2uiSurfaceController(surface);
      } else {
        existing.updateFromServer(surface);
      }
    }
    if (_expandedSurfaceId != null &&
        _client.thread != null &&
        !activeIds.contains(_expandedSurfaceId) &&
        mounted) {
      setState(() => _expandedSurfaceId = null);
    }
  }

  A2uiSurfaceController _ensureSurfaceController(
    String surfaceId,
    Map<String, Object?> surface,
  ) {
    return _surfaceControllers.putIfAbsent(
      surfaceId,
      () => A2uiSurfaceController(surface),
    );
  }

  void Function(String actionName, Map<String, Object?> dataModel)
  _surfaceActionHandler(String surfaceId) {
    return (String actionName, Map<String, Object?> dataModel) {
      _client.sendSurfaceAction(
        surfaceId: surfaceId,
        actionName: actionName,
        dataModel: dataModel,
      );
    };
  }

  void Function(String actionName, Map<String, Object?> dataModel)
  _shoppingDraftActionHandler(AdaptedShoppingDraft adapted) {
    return (String actionName, Map<String, Object?> dataModel) {
      final ShoppingDraftActionBinding? binding = adapted.actions[actionName];
      if (binding == null) return;
      unawaited(
        _sendShoppingListAction(
          draftId: adapted.draftId,
          surfaceId: adapted.originalSurfaceId,
          componentId: binding.componentId,
          name: binding.name,
          listId: binding.listId,
          items: binding.itemsFrom(dataModel),
        ),
      );
    };
  }

  List<VoiceSurfaceEntry> _voiceSurfaces(
    ThreadSnapshot? thread, {
    required bool readOnly,
  }) {
    const int maxRecentSurfaces = 10;
    final List<VoiceSurfaceEntry> entries = <VoiceSurfaceEntry>[];
    final Set<String> seenIds = <String>{};

    for (int i = _shoppingDrafts.length - 1; i >= 0; i--) {
      if (entries.length >= maxRecentSurfaces) break;
      final Map<String, Object?> draft = _shoppingDrafts[i];
      if (draft['surface'] is! Map) continue;
      final AdaptedShoppingDraft adapted = adaptShoppingDraftSurface(draft);
      if (adapted.draftId.isEmpty) continue;
      final String controllerKey = shoppingSurfaceId(adapted.draftId);
      if (!seenIds.add(controllerKey)) continue;
      final A2uiSurfaceController controller = _ensureSurfaceController(
        controllerKey,
        adapted.surface,
      );
      entries.add(
        VoiceSurfaceEntry(
          id: controllerKey,
          title: _voiceSurfaceTitle(
            controller.surface,
            controller.dataModel,
            fallback: 'Shopping List',
          ),
          controller: controller,
          onAction: readOnly ? null : _shoppingDraftActionHandler(adapted),
        ),
      );
    }

    final List<ThreadMessage> messages =
        thread?.messages ?? const <ThreadMessage>[];
    for (int i = messages.length - 1; i >= 0; i--) {
      if (entries.length >= maxRecentSurfaces) break;
      final Map<String, Object?>? surface = messages[i].surface;
      final String? surfaceId = surface?['surfaceId'] as String?;
      if (surface == null || surfaceId == null) continue;
      if (!seenIds.add(surfaceId)) continue;
      final A2uiSurfaceController controller = _ensureSurfaceController(
        surfaceId,
        surface,
      );
      entries.add(
        VoiceSurfaceEntry(
          id: surfaceId,
          title: _voiceSurfaceTitle(controller.surface, controller.dataModel),
          controller: controller,
          onAction: readOnly ? null : _surfaceActionHandler(surfaceId),
        ),
      );
    }

    return entries;
  }

  void _openExpandedSurface(
    BuildContext context,
    String surfaceId,
    Map<String, Object?> surface, {
    bool readOnly = false,
  }) {
    final A2uiSurfaceController controller = _ensureSurfaceController(
      surfaceId,
      surface,
    );
    final bool useSheet =
        isPhoneLayout(context) ||
        MediaQuery.sizeOf(context).width < kWideLayoutWidth;
    if (useSheet) {
      _pushedSurfaceControllers.add(controller);
      unawaited(
        pushPhonePage<void>(
          context,
          (BuildContext page) => _ExpandedSurfaceSheet(
            controller: controller,
            onAction: readOnly ? null : _surfaceActionHandler(surfaceId),
            onClose: () => unawaited(Navigator.of(page).maybePop()),
          ),
        ).whenComplete(() {
          _pushedSurfaceControllers.remove(controller);
          if (_deferredSurfaceDisposals.remove(controller)) {
            controller.dispose();
          }
        }),
      );
      return;
    }
    setState(() => _expandedSurfaceId = surfaceId);
  }

  /// Opens [subagent]'s direct Thread, or the Main Agent Thread when null.
  /// With [delegated], opens the Subagent's read-only Thread of the questions
  /// the Main Agent delegated to it instead.
  void _openAgent(AgentSummary? subagent, {bool delegated = false}) {
    if (_trigger == null &&
        !_showTriggers &&
        subagent?.id == _subagent?.id &&
        delegated == _delegated) {
      return;
    }
    final String threadId =
        (delegated ? subagent?.delegatedThreadId : null) ??
        subagent?.threadId ??
        _agents
            .where((AgentSummary agent) => !agent.subagent)
            .firstOrNull
            ?.threadId ??
        kDefaultMainThreadId;
    setState(() {
      _clearSurfaceControllers();
      _subagent = subagent;
      _delegated = delegated && subagent?.delegatedThreadId != null;
      _showShoppingList = false;
      _showApprovals = false;
      _showTriggers = false;
      _trigger = null;
    });
    _client.openThread(threadId);
  }

  /// Opens the Triggers page: a page on the phone, in place on the Desktop.
  void _openTriggers() {
    final String? token = widget.sessionToken;
    final ProfileClient? profiles = _profiles;
    if (token == null || profiles == null) return;
    if (!isPhoneLayout(context)) {
      setState(() {
        _showShoppingList = false;
        _showApprovals = false;
        _showTriggers = true;
      });
      return;
    }
    unawaited(
      pushPhonePage<void>(
        context,
        (BuildContext page) => TriggersScreen(
          profiles: profiles,
          token: token,
          onBack: () => unawaited(Navigator.of(page).maybePop()),
          onOpen: (Trigger trigger) {
            Navigator.of(page).pop();
            _openTrigger(trigger);
          },
        ),
      ),
    );
  }

  Future<void> _cancelFollowUp(FollowUp item) async {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (profiles == null || token == null) return;
    try {
      await profiles.cancelFollowUp(token, item.id);
    } on Object {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Could not cancel the Follow-up.')),
        );
      }
    }
  }

  /// Opens [trigger]'s read-only Thread of its runs.
  void _openTrigger(Trigger trigger) {
    setState(() {
      _clearSurfaceControllers();
      _trigger = trigger;
      _triggerRuns = const <String, TriggerRun>{};
      _triggerThreadSignature = null;
      _subagent = null;
      _delegated = false;
      _showShoppingList = false;
      _showApprovals = false;
      _showTriggers = false;
    });
    _client.openThread(trigger.threadId);
    unawaited(_refreshTriggerRuns());
  }

  /// Opens the Trigger's Thread from a Trigger result card in the main chat.
  Future<void> _openTriggerResult(TriggerResultCard card) async {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (profiles != null && token != null) {
      try {
        final List<Trigger> triggers = await profiles.loadTriggers(token);
        for (final Trigger trigger in triggers) {
          if (trigger.id == card.triggerId) {
            if (mounted) _openTrigger(trigger);
            return;
          }
        }
      } on Object {
        // Fall through to opening the Trigger Thread directly by id.
      }
    }
    if (!mounted) return;
    setState(() {
      _clearSurfaceControllers();
      _trigger = null;
      _triggerRuns = const <String, TriggerRun>{};
      _triggerThreadSignature = null;
      _subagent = null;
      _delegated = false;
      _showShoppingList = false;
      _showApprovals = false;
      _showTriggers = false;
    });
    _client.openThread(card.threadId);
  }

  Future<void> _refreshTriggerRuns() async {
    final Trigger? trigger = _trigger;
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    if (trigger == null || profiles == null || token == null) return;
    final int request = ++_triggerRunsRequest;
    try {
      final List<TriggerRun> runs = await profiles.loadTriggerRuns(
        token,
        trigger.id,
      );
      if (!mounted || request != _triggerRunsRequest) return;
      setState(
        () => _triggerRuns = <String, TriggerRun>{
          for (final TriggerRun run in runs) run.id: run,
        },
      );
    } on Object {
      // Run cards keep the statuses last read.
    }
  }

  /// Reads the runs again whenever the open Trigger's Thread changes, such as
  /// when a run starts or its Agent finishes replying.
  void _onTriggerThreadChanged() {
    final Trigger? trigger = _trigger;
    final ThreadSnapshot? thread = _client.thread;
    if (trigger == null || thread == null || thread.id != trigger.threadId) {
      return;
    }
    final String signature = thread.messages
        .map((ThreadMessage m) => '${m.id}:${m.status.wireValue}')
        .join(',');
    if (signature == _triggerThreadSignature) return;
    _triggerThreadSignature = signature;
    unawaited(_refreshTriggerRuns());
  }

  Future<void> _runTriggerNow() async {
    final Trigger? trigger = _trigger;
    final String? token = widget.sessionToken;
    if (trigger == null || token == null) return;
    try {
      await _profiles!.runTrigger(token, trigger.id);
      await _refreshTriggerRuns();
    } on Object {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Could not start the run.')),
        );
      }
    }
  }

  /// Answers a missed run's card: "Run now" when [run] is true, else "Skip".
  Future<void> _answerMissed(TriggerNoteCard card, {required bool run}) async {
    final String? token = widget.sessionToken;
    if (token == null) return;
    try {
      if (run) {
        await _profiles!.runMissedTrigger(token, card.triggerId, card.runId);
      } else {
        await _profiles!.skipMissedTrigger(token, card.triggerId, card.runId);
      }
      await _refreshTriggerRuns();
    } on Object {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              run ? 'Could not start the run.' : 'Could not skip the run.',
            ),
          ),
        );
      }
      await _refreshTriggerRuns();
    }
  }

  Future<void> _editTrigger() async {
    final Trigger? trigger = _trigger;
    final String? token = widget.sessionToken;
    if (trigger == null || token == null) return;
    final Trigger? saved = await showDialog<Trigger>(
      context: context,
      builder: (BuildContext dialog) =>
          TriggerForm(profiles: _profiles!, token: token, trigger: trigger),
    );
    if (saved != null && mounted) setState(() => _trigger = saved);
  }

  Future<void> _regenerateWebhookToken() async {
    final Trigger? trigger = _trigger;
    final String? token = widget.sessionToken;
    if (trigger == null || token == null) return;
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialog) => AlertDialog(
        title: const Text('Make a new token?'),
        content: const Text(
          'The current token stops working at once. Whatever calls this '
          'webhook needs the new one, which is shown only once.',
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialog).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            key: const ValueKey<String>('trigger-regenerate-confirm'),
            onPressed: () => Navigator.of(dialog).pop(true),
            child: const Text('New token'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      final Trigger saved = await _profiles!.regenerateWebhookToken(
        token,
        trigger.id,
      );
      if (!mounted) return;
      setState(() => _trigger = saved);
      if (saved.webhookPath != null && saved.webhookToken != null) {
        await showWebhookTokenDialog(
          context,
          url: _profiles!.webhookUrl(saved.webhookPath!),
          token: saved.webhookToken!,
          regenerated: true,
        );
      }
    } on Object {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Could not make a new token.')),
        );
      }
    }
  }

  Future<void> _togglePauseTrigger() async {
    final Trigger? trigger = _trigger;
    final String? token = widget.sessionToken;
    if (trigger == null || token == null) return;
    try {
      final Trigger saved = await _profiles!.updateTrigger(
        token,
        trigger.id,
        paused: !trigger.paused,
      );
      if (mounted) setState(() => _trigger = saved);
    } on Object {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              trigger.paused
                  ? 'Could not resume the Trigger.'
                  : 'Could not pause the Trigger.',
            ),
          ),
        );
      }
    }
  }

  Future<void> _deleteTrigger() async {
    final Trigger? trigger = _trigger;
    final String? token = widget.sessionToken;
    if (trigger == null || token == null) return;
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialog) => AlertDialog(
        title: Text('Delete ${trigger.name}?'),
        content: const Text(
          'It stops running. Its Thread is kept, so you can still read it.',
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialog).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            key: const ValueKey<String>('trigger-delete-confirm'),
            onPressed: () => Navigator.of(dialog).pop(true),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      await _profiles!.deleteTrigger(token, trigger.id);
    } on Object {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Could not delete the Trigger.')),
        );
      }
      return;
    }
    if (mounted) _openAgent(null);
  }

  /// The status line for [activity] in [thread]: tinted with the acting
  /// Agent's look, or during a Delegation with the Subagent's, tapping
  /// through to its delegated Thread.
  Widget _buildActivity(
    AgentActivity activity,
    ThreadSnapshot thread,
    AgentAppearance agent,
    AgentAppearance mainAgent,
  ) {
    AgentSummary? listed(String id) => _agents
        .where((AgentSummary candidate) => candidate.id == id)
        .firstOrNull;
    final AgentSummary? acting = listed(activity.agentId);
    final AgentAppearance actingLook = activity.agentId == thread.agentId
        ? agent
        : acting == null || !acting.subagent
        ? mainAgent
        : acting.appearance;
    final ActivityDelegation? delegation = activity.delegation;
    final AgentSummary? subagent = delegation == null
        ? null
        : listed(delegation.agentId);
    return ActivityStatusLine(
      label: activity.label,
      agent: actingLook,
      delegatedTo: delegation == null
          ? null
          : subagent?.appearance ?? AgentAppearance(name: delegation.agentId),
      onOpen: subagent?.delegatedThreadId == null
          ? null
          : () => _openAgent(subagent, delegated: true),
    );
  }

  /// A Handoff card for [handoff], in its Subagent's look as last listed.
  Widget _buildHandoff(HandoffSuggestion handoff) {
    final AgentSummary? subagent = _agents
        .where((AgentSummary agent) => agent.subagent)
        .where((AgentSummary agent) => agent.id == handoff.agentId)
        .firstOrNull;
    return HandoffCard(
      subagent: subagent?.appearance ?? AgentAppearance(name: handoff.agentId),
      brief: handoff.brief,
      onOpen: subagent == null ? null : () => _handOff(subagent, handoff),
    );
  }

  /// Opens [subagent]'s direct Thread with the Handoff's brief as the draft.
  /// The Profile edits and sends it, or not.
  void _handOff(AgentSummary subagent, HandoffSuggestion handoff) {
    _openAgent(subagent);
    _composerController.value = TextEditingValue(
      text: handoff.brief,
      selection: TextSelection.collapsed(offset: handoff.brief.length),
    );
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

  /// Shows the Agent editor: a page on the phone, a dialog elsewhere.
  Future<AgentAppearance?> _showAgentEditor(
    AgentEditor Function(bool page) editor,
  ) {
    if (isPhoneLayout(context)) {
      return pushPhonePage<AgentAppearance>(
        context,
        (BuildContext _) => editor(true),
      );
    }
    return showDialog<AgentAppearance>(
      context: context,
      builder: (BuildContext _) => editor(false),
    );
  }

  Future<void> _editAgent(AgentAppearance appearance) async {
    final AgentAppearance? saved = await _showAgentEditor(
      (bool page) => AgentEditor(
        appearance: appearance,
        asPage: page,
        onSave:
            widget.saveAgentAppearance ??
            (_appearanceLoaded ? _saveAgentAppearance : null),
      ),
    );
    if (saved != null && mounted) {
      setState(() => _savedAppearance = saved);
    }
  }

  Future<void> _editSubagent(AgentSummary subagent) async {
    final ProfileClient? profiles = _profiles;
    final String? token = widget.sessionToken;
    final AgentAppearance? saved = await _showAgentEditor(
      (bool page) => AgentEditor(
        appearance: subagent.appearance,
        asPage: page,
        onSave: profiles == null || token == null
            ? null
            : (AgentAppearance appearance) => profiles.saveAgentAppearance(
                token,
                appearance,
                agentId: subagent.id,
              ),
      ),
    );
    if (saved == null || !mounted) return;
    // A list still loading would bring back the old look; this one is newer.
    ++_agentsRequest;
    setState(() {
      _agents = <AgentSummary>[
        for (final AgentSummary agent in _agents)
          agent.id == subagent.id ? agent.withAppearance(saved) : agent,
      ];
      if (_subagent?.id == subagent.id) {
        _subagent = _subagent!.withAppearance(saved);
      }
    });
  }

  void _toggleDetails() => setState(() => _showDetails = !_showDetails);

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: _client,
      builder: (BuildContext context, Widget? _) {
        final ThreadSnapshot? thread = _client.thread;
        final ThreadConnectionStatus status = _client.status;
        final AgentAppearance mainAgent =
            _savedAppearance ??
            AgentAppearance(
              name: _subagent == null
                  ? thread?.agentName ?? kDefaultMainAgentName
                  : kDefaultMainAgentName,
            );
        final AgentAppearance agent = _subagent?.appearance ?? mainAgent;
        final List<AgentSummary> subagents = _agents
            .where((AgentSummary agent) => agent.subagent)
            .toList(growable: false);
        final String agentName = agent.name;
        final bool canReconnect =
            status == ThreadConnectionStatus.disconnected ||
            status == ThreadConnectionStatus.error;

        final bool wide = MediaQuery.sizeOf(context).width >= kWideLayoutWidth;
        final TargetPlatform? menuPlatform = desktopMenuPlatform;
        final bool delegated = thread?.kind == ThreadKind.delegated;
        final Trigger? openTrigger = thread?.kind == ThreadKind.trigger
            ? _trigger
            : null;
        final bool readOnly = delegated || thread?.kind == ThreadKind.trigger;
        final List<Widget> banners = <Widget>[
          if (_client.errorMessage != null)
            _ErrorBanner(message: _client.errorMessage!),
          if (_hostUpdateSettings case final HostUpdateSettings settings
              when settings.showNotice && settings.availableVersion != null)
            HostUpdateNotice(
              version: settings.availableVersion!,
              onDismiss: () =>
                  unawaited(_dismissHostUpdate(settings.availableVersion!)),
            ),
          if (_client.turnErrorMessage != null)
            _ErrorBanner(
              message:
                  '$agentName could not finish the last reply: ${_client.turnErrorMessage!}',
            ),
          if (delegated) _DelegatedHeader(mainAgentName: mainAgent.name),
          if (openTrigger != null)
            TriggerHeader(
              trigger: openTrigger,
              onRunNow: () => unawaited(_runTriggerNow()),
              onDelete: () => unawaited(_deleteTrigger()),
              onEdit: () => unawaited(_editTrigger()),
              onTogglePause: () => unawaited(_togglePauseTrigger()),
              onRegenerateToken: () => unawaited(_regenerateWebhookToken()),
            ),
        ];
        final List<Widget> turnStatus = <Widget>[
          if (thread?.activity case final AgentActivity activity)
            _buildActivity(activity, thread!, agent, mainAgent),
          if (_client.approvalErrorMessage != null)
            _ErrorBanner(
              message:
                  'Your answer was not accepted: ${_client.approvalErrorMessage!}',
            ),
          if (thread?.followUps case final List<FollowUp> pending
              when pending.isNotEmpty)
            PendingFollowUpsBar(
              followUps: pending,
              onCancel: (FollowUp item) => unawaited(_cancelFollowUp(item)),
            ),
          _buildWaiting(),
        ];
        final Widget threadScaffold = Scaffold(
          key: _threadScaffoldKey,
          // The transcript scrolls beneath the floating header.
          extendBodyBehindAppBar: true,
          // The phone's Navigation menu: a left drawer pulled out by a drag
          // from the left edge strip (20 pt plus the left safe-area inset),
          // which follows the finger, or opened by the header button. Only
          // the Thread has it; pushed pages own that edge for their back swipe.
          drawer: wide
              ? null
              : _MobileNavigationDrawer(
                  mainAgent: mainAgent,
                  subagents: subagents,
                  openSubagentId: _subagent?.id,
                  delegated: _delegated,
                  onOpenAgent: _openAgent,
                  onEditAgent: (AgentSummary? subagent) => unawaited(
                    subagent == null
                        ? _editAgent(mainAgent)
                        : _editSubagent(subagent),
                  ),
                  // Pages appear here only once pinned, as in the Desktop
                  // sidebar.
                  onShoppingList:
                      widget.sessionToken != null && _shoppingListPinned
                      ? _openShoppingList
                      : null,
                  onTriggers: widget.sessionToken != null && _profiles != null
                      ? _openTriggers
                      : null,
                  onModules: () =>
                      _threadScaffoldKey.currentState?.openEndDrawer(),
                  onProfile: widget.onProfile,
                  onSettings: _openHealthScreen,
                ),
          drawerEnableOpenDragGesture: !wide && isPhoneLayout(context),
          drawerScrimColor: Theme.of(context).colorScheme.scrim
              .withValues(alpha: 0.24),
          endDrawer: wide ? null : _ModulesPanel(modules: _availableModules()),
          endDrawerEnableOpenDragGesture: !wide && isPhoneLayout(context),
          appBar: AppBar(
            automaticallyImplyActions: false,
            backgroundColor: Colors.transparent,
            centerTitle: !wide,
            shape: const Border(),
            flexibleSpace: wide
                ? FloatingSurface(
                    border: Border(
                      bottom: BorderSide(
                        color: FloatingSurface.hairline(context),
                      ),
                    ),
                  )
                : const _PhoneHeaderScrim(),
            title: wide
                ? Text(agentName, overflow: TextOverflow.ellipsis)
                : _MobileAgentPill(
                    agent: agent,
                    status: status,
                    onTap: () => unawaited(
                      _subagent == null
                          ? _editAgent(mainAgent)
                          : _editSubagent(_subagent!),
                    ),
                  ),
            leading: wide
                ? null
                : Builder(
                    builder: (BuildContext header) => IconButton(
                      style: IconButton.styleFrom(shape: const CircleBorder()),
                      icon: const Icon(PhosphorIconsLight.list),
                      tooltip: 'Navigation',
                      onPressed: Scaffold.of(header).openDrawer,
                    ),
                  ),
            actions: wide
                ? <Widget>[
                    if (widget.sessionToken != null)
                      IconButton(
                        tooltip: 'Shopping List',
                        icon: const Icon(Icons.shopping_basket_outlined),
                        onPressed: _openShoppingList,
                      ),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      child: _StatusChip(status: status),
                    ),
                    if (canReconnect)
                      Padding(
                        padding: const EdgeInsets.only(right: 4),
                        child: OutlinedButton(
                          onPressed: _client.connect,
                          child: const Text('Reconnect'),
                        ),
                      ),
                    IconButton(
                      icon: const Icon(PhosphorIconsLight.sidebarSimple),
                      tooltip: _showDetails
                          ? 'Hide Thread details'
                          : 'Show Thread details',
                      isSelected: _showDetails,
                      onPressed: _toggleDetails,
                    ),
                  ]
                : <Widget>[
                    if (_client.pendingApprovals.isNotEmpty)
                      _approvalsButton()
                    // A lost connection outranks Voice mode: the header is
                    // the phone's only way to reconnect.
                    else if (canReconnect)
                      IconButton(
                        style: IconButton.styleFrom(
                          shape: const CircleBorder(),
                        ),
                        icon: const Icon(Icons.refresh),
                        tooltip: 'Reconnect',
                        onPressed: _client.connect,
                      )
                    else if (_voice case final VoiceInput voice
                        when voice.enabled &&
                            voice.conversationEnabled &&
                            !voice.active)
                      IconButton(
                        style: IconButton.styleFrom(
                          shape: const CircleBorder(),
                        ),
                        tooltip: 'Start voice mode',
                        onPressed:
                            _canStartVoice && _client.pendingApprovals.isEmpty
                            ? () => unawaited(voice.start(handsFree: true))
                            : null,
                        icon: const Icon(Icons.headset_mic_outlined),
                      ),
                  ],
          ),
          body: Row(
            children: <Widget>[
              Expanded(
                child: Center(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 880),
                    child: Builder(
                      builder: (BuildContext body) {
                        // The floating header's height, which Scaffold passes
                        // down as top padding.
                        final double header = MediaQuery.paddingOf(body).top;
                        final double transcriptTop = banners.isEmpty
                            ? header
                            : 0;
                        return Column(
                          children: <Widget>[
                            if (banners.isNotEmpty)
                              Padding(
                                padding: EdgeInsets.only(top: header),
                                child: Column(children: banners),
                              ),
                            Expanded(
                              child: readOnly
                                  ? Column(
                                      children: <Widget>[
                                        Expanded(
                                          child: _buildMessages(
                                            thread,
                                            status,
                                            agent,
                                            padding: EdgeInsets.only(
                                              top: transcriptTop,
                                            ),
                                            readOnly: true,
                                          ),
                                        ),
                                        ...turnStatus,
                                        if (delegated)
                                          _DelegatedNote(
                                            agentName: agentName,
                                            mainAgentName: mainAgent.name,
                                          )
                                        else
                                          const TriggerThreadNote(),
                                      ],
                                    )
                                  : _FloatingBottom(
                                      overlay: Column(
                                        mainAxisSize: MainAxisSize.min,
                                        children: <Widget>[
                                          // Opaque, so status text never
                                          // sits on top of the transcript.
                                          ColoredBox(
                                            color: Theme.of(body)
                                                .scaffoldBackgroundColor,
                                            child: Column(children: turnStatus),
                                          ),
                                          _buildComposer(agentName),
                                        ],
                                      ),
                                      builder: (double overlayHeight) =>
                                          _buildMessages(
                                            thread,
                                            status,
                                            agent,
                                            padding: EdgeInsets.only(
                                              top: transcriptTop,
                                              bottom: overlayHeight,
                                            ),
                                          ),
                                    ),
                            ),
                          ],
                        );
                      },
                    ),
                  ),
                ),
              ),
              if (wide && _expandedSurfaceId != null)
                if ((thread?.messages ?? const <ThreadMessage>[])
                        .where(
                          (ThreadMessage m) =>
                              m.surface != null &&
                              m.surface!['surfaceId'] == _expandedSurfaceId,
                        )
                        .lastOrNull
                    case final ThreadMessage expandedMsg)
                  _ExpandedSurfacePanel(
                    controller: _ensureSurfaceController(
                      _expandedSurfaceId!,
                      expandedMsg.surface!,
                    ),
                    onAction: readOnly
                        ? null
                        : _surfaceActionHandler(_expandedSurfaceId!),
                    onClose: () => setState(() => _expandedSurfaceId = null),
                  ),
              if (wide && _showDetails && _expandedSurfaceId == null)
                _ThreadDetails(
                  agentName: agentName,
                  thread: thread,
                  connection: status,
                ),
            ],
          ),
        );
        final VoiceInput? voice = _voice;
        // Voice mode covers the Thread, which keeps its state beneath.
        final Widget threadView =
            voice != null && voice.handsFree && voice.active
            ? Stack(
                children: <Widget>[
                  threadScaffold,
                  Positioned.fill(
                    child: VoiceModeScreen(
                      voice: voice,
                      agent: agent,
                      onEnd: voice.cancel,
                      surfaces: _voiceSurfaces(thread, readOnly: readOnly),
                      approvals: _waitingApprovals().isEmpty
                          ? null
                          : VoiceSpokenApprovalSection(
                              voice: voice,
                              child: _approvalCards(_waitingApprovals()),
                            ),
                      activity: thread?.activity == null
                          ? null
                          : _buildActivity(
                              thread!.activity!,
                              thread,
                              agent,
                              mainAgent,
                            ),
                    ),
                  ),
                ],
              )
            : threadScaffold;
        final String? token = widget.sessionToken;
        // On the phone these open as pages (see [pushPhonePage]); the flags
        // below are the Desktop's in-place screens.
        final Widget? shoppingListPage = _showShoppingList && token != null
            ? _shoppingListPage(
                token,
                onBack: () => setState(() => _showShoppingList = false),
              )
            : null;
        final Widget? approvalsPage = _showApprovals
            ? _approvalsPage(
                focusId: _approvalsFocus,
                onBack: () => setState(() {
                  _showApprovals = false;
                  _approvalsFocus = null;
                }),
                onShowAll: () => setState(() => _approvalsFocus = null),
              )
            : null;
        final ProfileClient? profiles = _profiles;
        final Widget? permissionsPage =
            _showPermissions && token != null && profiles != null
            ? _permissionsPage(
                profiles,
                token,
                onBack: () => setState(() => _showPermissions = false),
              )
            : null;
        final Widget? connectorsPage =
            _showConnectors && token != null && profiles != null && widget.owner
            ? ConnectorsScreen(
                key: ValueKey<String>('connectors-$token'),
                profiles: profiles,
                token: token,
                onBack: () => setState(() => _showConnectors = false),
                onOpenPermissions: () => setState(() {
                  _showConnectors = false;
                  _showPermissions = true;
                }),
              )
            : null;
        final AttachmentClient? attachmentsClient = _attachments?.client;
        final Widget? attachmentsPage =
            _showAttachments && attachmentsClient != null
            ? AttachmentsScreen(
                key: ValueKey<String>('attachments-$token'),
                client: attachmentsClient,
                onBack: () => setState(() => _showAttachments = false),
              )
            : null;
        if (!wide && menuPlatform == null) {
          return threadView;
        }
        final Widget? triggersPage =
            _showTriggers && token != null && profiles != null
            ? TriggersScreen(
                key: ValueKey<String>('triggers-$token'),
                profiles: profiles,
                token: token,
                onBack: () => setState(() => _showTriggers = false),
                onOpen: _openTrigger,
              )
            : null;
        final Widget mainView =
            approvalsPage ?? shoppingListPage ?? triggersPage ?? threadView;
        return DesktopShell(
          agent: mainAgent,
          onEditAgent: () => _editAgent(mainAgent),
          subagents: subagents,
          selectedSubagentId: _subagent?.id,
          onSelectMainAgent: () => _openAgent(null),
          onSelectSubagent: _openAgent,
          delegatedSelected: _delegated,
          onSelectDelegated: (AgentSummary subagent) =>
              _openAgent(subagent, delegated: true),
          onEditSubagent: _editSubagent,
          showNavigation: wide,
          menuPlatform: menuPlatform,
          detailsVisible: _showDetails,
          toggleThreadDetails: _toggleDetails,
          toggleTheme: widget.toggleTheme,
          onProfile: widget.onProfile,
          onShoppingList: _openShoppingList,
          onTriggers: widget.sessionToken != null && profiles != null
              ? _openTriggers
              : null,
          onApprovals: _openApprovals,
          approvalsCount: _client.pendingApprovals.length,
          shoppingListPinned:
              widget.sessionToken != null && _shoppingListPinned,
          thread: mainView,
          // Permissions opens from Settings and stays there, on the desktop.
          settingsRequest: _settingsRequest,
          settings:
              permissionsPage ??
              attachmentsPage ??
              connectorsPage ??
              HealthCheckScreen(
                daemonBaseUri: widget.daemonBaseUri,
                notifications: _notifications,
                hostSettings: _hostSettings(),
                dictationSettings: _voice == null
                    ? null
                    : DictationSettingsTile(settings: _dictation),
                voiceProviderSettings: _voiceProviderSettings(),
                httpClient: widget.httpClient,
                title: 'Settings',
                desktopUpdates: widget.desktopUpdateSettings,
                appearanceSettings: widget.themeController == null
                    ? null
                    : AppearanceSection(controller: widget.themeController!),
                toggleTheme: widget.toggleTheme,
                onPermissions: _profiles == null
                    ? null
                    : () => setState(() => _showPermissions = true),
                onAttachments: _attachments == null
                    ? null
                    : () => setState(() => _showAttachments = true),
                onConnectors: _connectorsEntry()
                    ? () => setState(() => _showConnectors = true)
                    : null,
              ),
        );
      },
    );
  }

  /// The transcript, with [padding] added top and bottom to clear the
  /// floating layers around it.
  Widget _buildMessages(
    ThreadSnapshot? thread,
    ThreadConnectionStatus status,
    AgentAppearance agent, {
    required EdgeInsets padding,
    bool readOnly = false,
  }) {
    final String agentName = agent.name;
    final List<ThreadMessage> messages =
        thread?.messages ?? const <ThreadMessage>[];
    if (messages.isEmpty && _shoppingDrafts.isEmpty) {
      final String emptyText = switch (status) {
        ThreadConnectionStatus.connecting => 'Connecting to Alfred...',
        ThreadConnectionStatus.connected
            when thread?.kind == ThreadKind.trigger =>
          'No runs yet. Run now starts one.',
        ThreadConnectionStatus.connected =>
          'Send a message to start a Thread with $agentName.',
        ThreadConnectionStatus.streaming => 'Alfred is responding...',
        ThreadConnectionStatus.reconnecting => 'Reconnecting to daemon...',
        ThreadConnectionStatus.disconnected =>
          'Disconnected — unable to reach daemon.',
        ThreadConnectionStatus.error => 'Unable to load Thread.',
      };
      final ThemeData theme = Theme.of(context);
      return Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24).add(padding),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              AgentAvatarImage(avatar: agent.avatar, ink: agent.ink, size: 48),
              const SizedBox(height: 12),
              Text(
                agentName,
                textAlign: TextAlign.center,
                style: theme.textTheme.titleMedium?.copyWith(
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 6),
              Text(
                emptyText,
                textAlign: TextAlign.center,
                style: theme.textTheme.bodyMedium?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
          ),
        ),
      );
    }

    final Map<String, int> interruptedAt = thread == null
        ? const <String, int>{}
        : interruptionOffsets(thread);
    return ListView.separated(
      padding: const EdgeInsets.all(16).add(padding),
      itemCount: messages.length + _shoppingDrafts.length,
      separatorBuilder: (BuildContext _, int _) => const SizedBox(height: 12),
      itemBuilder: (BuildContext context, int index) {
        if (index >= messages.length) {
          final Map<String, Object?> draft =
              _shoppingDrafts[index - messages.length];
          if (draft['surface'] is! Map) {
            return const SizedBox.shrink();
          }
          final AdaptedShoppingDraft adapted = adaptShoppingDraftSurface(draft);
          final String keyId = adapted.draftId.isEmpty
              ? 'index-$index'
              : adapted.draftId;
          final A2uiSurfaceController? controller = adapted.draftId.isEmpty
              ? null
              : _ensureSurfaceController(
                  shoppingSurfaceId(adapted.draftId),
                  adapted.surface,
                );
          return A2uiSurfaceView(
            key: ValueKey<String>('a2ui-$keyId'),
            surface: adapted.surface,
            controller: controller,
            onAction: readOnly ? null : _shoppingDraftActionHandler(adapted),
          );
        }
        final ThreadMessage message = messages[index];
        final HandoffSuggestion? handoff = message.handoff;
        if (handoff != null) return _buildHandoff(handoff);
        if (message.surface case final Map<String, Object?> surface) {
          final String? surfaceId = surface['surfaceId'] as String?;
          return A2uiSurfaceView(
            key: surfaceId == null ? null : ValueKey<String>(surfaceId),
            surface: surface,
            controller: surfaceId == null
                ? null
                : _ensureSurfaceController(surfaceId, surface),
            onAction: surfaceId == null || readOnly
                ? null
                : _surfaceActionHandler(surfaceId),
            onToggleExpand: surfaceId == null
                ? null
                : () => _openExpandedSurface(
                    context,
                    surfaceId,
                    surface,
                    readOnly: readOnly,
                  ),
          );
        }
        if (message.triggerRun case final TriggerRunCard card) {
          return TriggerRunCardView(
            card: card,
            startedAt: message.createdAt,
            run: _triggerRuns[card.runId],
          );
        }
        if (message.triggerNote case final TriggerNoteCard card) {
          return TriggerNoteCardView(
            card: card,
            run: _triggerRuns[card.runId],
            onRunNow: () => unawaited(_answerMissed(card, run: true)),
            onSkip: () => unawaited(_answerMissed(card, run: false)),
          );
        }
        if (message.triggerCard case final TriggerResultCard card) {
          return TriggerResultCardView(
            card: card,
            onOpen: () => unawaited(_openTriggerResult(card)),
          );
        }
        return _MessageBubble(
          message: message,
          agent: agent,
          interruptedAt: interruptedAt[message.id],
          attachmentClient: _attachments?.client,
          attachmentOpener: widget.attachmentOpener ?? openAttachmentFile,
        );
      },
    );
  }

  void _openApprovals({String? focus}) {
    if (isPhoneLayout(context)) {
      final ValueNotifier<String?> focused = ValueNotifier<String?>(focus);
      unawaited(
        pushPhonePage<void>(
          context,
          (BuildContext page) => ValueListenableBuilder<String?>(
            valueListenable: focused,
            builder: (BuildContext _, String? focusId, Widget? _) =>
                _approvalsPage(
                  focusId: focusId,
                  onBack: () => unawaited(Navigator.of(page).maybePop()),
                  onShowAll: () => focused.value = null,
                ),
          ),
        ).whenComplete(focused.dispose),
      );
      return;
    }
    setState(() {
      _showApprovals = true;
      _approvalsFocus = focus;
    });
  }

  /// The phone's way into the Approvals inbox while any wait, badged with how
  /// many. The phone app bar has no room for it otherwise.
  Widget _approvalsButton() {
    final int count = _client.pendingApprovals.length;
    return IconButton(
      style: IconButton.styleFrom(shape: const CircleBorder()),
      tooltip: 'Approvals: $count waiting',
      icon: Badge(
        label: Text('$count'),
        child: const Icon(PhosphorIconsLight.handPalm),
      ),
      onPressed: _openApprovals,
    );
  }

  List<Approval> _waitingApprovals() =>
      _client.pendingApprovals.where(_waitsHere).toList();

  /// The Approval cards for [approvals], as the Thread and Voice mode show
  /// them.
  Widget _approvalCards(List<Approval> approvals) => Column(
    children: <Widget>[
      for (final Approval approval in approvals)
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: ApprovalCard(
            approval: approval,
            answering: _client.isAnswering(approval.id),
            canAllowFromNowOn: _canAllowFromNowOn(approval),
            policyOverride: _policyOf(approval),
            agent: _agentOf(approval),
            attachmentClient: _attachments?.client,
            attachmentOpener: widget.attachmentOpener ?? openAttachmentFile,
            onAnswer:
                (
                  ApprovalDecision decision, {
                  String? note,
                  String? password,
                  bool allowFromNowOn = false,
                }) => _client.answerApproval(
                  approval,
                  decision,
                  note: note,
                  password: password,
                  allowFromNowOn: allowFromNowOn,
                ),
            onAnswerWithPreference:
                (
                  ApprovalDecision decision, {
                  String? note,
                  String? password,
                  ApprovalDecisionPreference? preference,
                }) => _client.answerApproval(
                  approval,
                  decision,
                  note: note,
                  password: password,
                  preference: preference,
                ),
          ),
        ),
    ],
  );

  /// Waiting Approvals sit above the composer, so the Thread shows what it is
  /// blocked on. Owner messages sent meanwhile queue under them until the
  /// Agent picks them up. The area scrolls when several wait on a small
  /// screen. Only the Approvals this Thread waits for show here: an Approval
  /// routed here from another Profile's Agent, or made in another Thread,
  /// waits in the inbox only.
  Widget _buildWaiting() {
    final List<Approval> approvals = _waitingApprovals();
    final List<QueuedMessage> queued = _client.queuedMessages;
    if (approvals.isEmpty && queued.isEmpty) return const SizedBox.shrink();
    return ConstrainedBox(
      constraints: BoxConstraints(
        maxHeight: MediaQuery.sizeOf(context).height * 0.5,
      ),
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
        child: Column(
          children: <Widget>[
            _approvalCards(approvals),
            for (final QueuedMessage message in queued)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: _QueuedBubble(
                  key: ValueKey<String>('queued-${message.requestId}'),
                  message: message,
                  waitingFor: approvals.isEmpty
                      ? 'Queued'
                      : approvals.length == 1
                      ? 'Waiting for the Approval above'
                      : 'Waiting for the Approvals above',
                ),
              ),
          ],
        ),
      ),
    );
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(_refreshHostUpdateSettings());
    } else if (_voice?.active == true && _voice!.handsFree) {
      _voice!.safetyStop(
        'backgrounded',
        message: 'Voice paused while Alfred left the foreground. Tap Resume voice when ready.',
      );
    } else {
      _voice?.cancel();
    }
  }

  void _checkVoiceConnection() {
    final VoiceInput? voice = _voice;
    if (voice == null || !voice.active) return;
    if (_client.status == ThreadConnectionStatus.disconnected ||
        _client.status == ThreadConnectionStatus.reconnecting ||
        _client.status == ThreadConnectionStatus.connecting) {
      voice.cancel();
      return;
    }
    _syncVoiceApprovals(voice);
  }

  /// Voice mode opens a spoken decision window for one eligible Approval, or
  /// pauses its microphone while password/multi/muted Approvals wait for tap.
  /// Dictation is left alone.
  void _syncVoiceApprovals(VoiceInput voice) {
    if (!voice.handsFree) return;
    final String threadId = _client.thread?.id ?? kDefaultMainThreadId;
    voice.syncApprovals(threadId: threadId, approvals: _waitingApprovals());
  }

  void _voiceChanged() {
    final VoiceInput? voice = _voice;
    if (voice != null && voice.active) {
      voice.threadId = _client.thread?.id ?? kDefaultMainThreadId;
      _syncVoiceApprovals(voice);
    }
    if (mounted) setState(() {});
  }

  void _syncVoiceLanguage() {
    _voice?.language = _dictation.language;
  }

  List<Widget> _voiceControls(
    VoiceInput voice,
    bool canStartVoice, {
    bool dictateLast = false,
    bool includeVoiceMode = true,
  }) {
    final List<Widget> controls = _voiceControlsInOrder(
      voice,
      canStartVoice,
      includeVoiceMode: includeVoiceMode,
    );
    // Dictate, Voice mode -> Voice mode, Dictate so Dictate stays in the far-right slot.
    return dictateLast && !voice.active && controls.length == 2
        ? <Widget>[controls[1], controls[0]]
        : controls;
  }

  List<Widget> _voiceControlsInOrder(
    VoiceInput voice,
    bool canStartVoice, {
    bool includeVoiceMode = true,
  }) => <Widget>[
    if (voice.active)
      IconButton(
        tooltip: voice.handsFree ? 'Stop voice mode' : 'Cancel dictation',
        onPressed: voice.cancel,
        icon: const Icon(Icons.close),
      ),
    if (voice.handsFree)
      IconButton(
        tooltip: voice.speaking ? 'Interrupt reply' : 'Finish speaking',
        onPressed: voice.speaking
            ? voice.interrupt
            : (voice.listening ? voice.stop : null),
        icon: Icon(voice.speaking ? Icons.hearing : Icons.stop_circle_outlined),
      )
    else
      IconButton(
        tooltip: voice.active ? 'Finish dictation' : 'Dictate',
        onPressed: voice.active
            ? (voice.listening ? voice.stop : null)
            : (canStartVoice ? () => unawaited(voice.start()) : null),
        icon: Icon(voice.active ? Icons.stop_circle_outlined : Icons.mic_none),
      ),
    if (includeVoiceMode && voice.conversationEnabled && !voice.active)
      IconButton(
        tooltip: 'Start voice mode',
        onPressed: canStartVoice && _client.pendingApprovals.isEmpty
            ? () => unawaited(voice.start(handsFree: true))
            : null,
        icon: const Icon(Icons.headset_mic_outlined),
      ),
  ];

  void _completeDictation(String transcript) {
    // A draft already in the composer belongs to the Profile until they send it.
    if (_dictation.autoSend &&
        _client.pendingRequestId == null &&
        _submitWithAttachments(transcript) != null) {
      return;
    }
    _insertDictation(transcript);
  }

  void _insertDictation(String transcript) {
    final TextEditingValue draft = _composerController.value;
    final int start = draft.selection.isValid
        ? draft.selection.start
        : draft.text.length;
    final int end = draft.selection.isValid
        ? draft.selection.end
        : draft.text.length;
    final String before = draft.text.substring(0, start);
    final String after = draft.text.substring(end);
    final String lead = _needsSpaceBetween(before, transcript) ? ' ' : '';
    final String trail = _needsSpaceBetween(transcript, after) ? ' ' : '';
    final String inserted = '$lead$transcript';
    _composerController.value = TextEditingValue(
      text: '$before$inserted$trail$after',
      selection: TextSelection.collapsed(offset: start + inserted.length),
    );
  }

  /// Whether dictated text joined as `left` then `right` needs one space.
  static bool _needsSpaceBetween(String left, String right) {
    if (left.isEmpty || right.isEmpty) return false;
    final RegExp whitespace = RegExp(r'\s');
    if (whitespace.hasMatch(left[left.length - 1]) ||
        whitespace.hasMatch(right[0])) {
      return false;
    }
    return !RegExp(r'[.,;:!?%)\]}…]').hasMatch(right[0]);
  }

  Widget _buildPrimaryComposerAction({
    required bool morphToStop,
    required bool canSubmit,
    required bool voiceActive,
    double size = 40,
  }) {
    final ButtonStyle circleStyle = IconButton.styleFrom(
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AlfredRadii.capsule),
      ),
      minimumSize: Size(size, size),
      padding: EdgeInsets.zero,
    );
    if (morphToStop) {
      return IconButton.filled(
        tooltip: 'Stop',
        style: circleStyle,
        onPressed: _client.stopTurn,
        icon: const Icon(Icons.stop_rounded),
      );
    }
    return IconButton.filled(
      tooltip: 'Send',
      style: circleStyle,
      onPressed: canSubmit && _canSendDraft && !voiceActive
          ? _handleSubmit
          : null,
      icon: const Icon(Icons.arrow_upward_rounded),
    );
  }

  Widget _stopPill() => OutlinedButton(
    onPressed: _client.stopTurn,
    style: OutlinedButton.styleFrom(
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AlfredRadii.capsule),
      ),
      padding: const EdgeInsets.symmetric(horizontal: 12),
      minimumSize: const Size(0, 36),
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
    ),
    child: const Text('Stop'),
  );

  /// Phone composer: one rounded pill. Dictate sits on the right; Send (or
  /// Stop) slides in at the far right only when there is something to send.
  Widget _buildPhoneComposerPill({
    required String agentName,
    required bool canSubmit,
    required bool canStartVoice,
    required VoiceInput? voice,
    required bool morphToStop,
    required bool showStopPill,
  }) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final bool showVoice = voice != null && voice.enabled;
    final bool showPrimary = morphToStop || _hasPending;
    final Widget? attach = _attachButton(enabled: canSubmit, phone: true);
    final bool iosWebSelection =
        widget.webOverrideForTest &&
        Theme.of(context).platform == TargetPlatform.iOS;
    final Widget field = TextField(
      controller: _composerController,
      enabled: canSubmit,
      minLines: 1,
      maxLines: 6,
      textInputAction: TextInputAction.send,
      onSubmitted: (String _) => _handleSubmit(),
      selectionControls: iosWebSelection
          ? _IosWebNativeSelectionControls()
          : null,
      contextMenuBuilder: iosWebSelection
          ? (BuildContext _, EditableTextState _) => const SizedBox.shrink()
          : _defaultComposerContextMenu,
      decoration: InputDecoration(
        hintText: 'Message $agentName...',
        hintMaxLines: 1,
        filled: false,
        border: InputBorder.none,
        enabledBorder: InputBorder.none,
        focusedBorder: InputBorder.none,
        disabledBorder: InputBorder.none,
        contentPadding: const EdgeInsets.symmetric(horizontal: 4, vertical: 12),
      ),
    );
    return FloatingSurface(
      borderRadius: BorderRadius.circular(26),
      color: colors.surfaceContainerHighest,
      webOpacity: 1.0,
      child: Theme(
        data: Theme.of(context).copyWith(
          iconButtonTheme: IconButtonThemeData(
            style: IconButton.styleFrom(minimumSize: const Size(44, 44)),
          ),
        ),
        child: Padding(
          padding: EdgeInsets.fromLTRB(attach == null ? 16 : 4, 4, 6, 4),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Padding(
                padding: EdgeInsets.only(left: attach == null ? 0 : 8),
                child: _pendingAttachments(),
              ),
              Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: <Widget>[
                  if (attach != null)
                    Semantics(sortKey: const OrdinalSortKey(0), child: attach),
                  Expanded(
                    child: Semantics(
                      sortKey: const OrdinalSortKey(1),
                      child: iosWebSelection
                          ? TextSelectionTheme(
                              data: const TextSelectionThemeData(
                                selectionColor: Colors.transparent,
                              ),
                              child: field,
                            )
                          : field,
                    ),
                  ),
                  if (showVoice)
                    Semantics(
                      sortKey: const OrdinalSortKey(2),
                      child: _SlideOnToggle(
                        toggled: showPrimary,
                        distance: 44,
                        animate: !MediaQuery.disableAnimationsOf(context),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: _voiceControls(
                            voice,
                            canStartVoice,
                            dictateLast: true,
                            includeVoiceMode: false,
                          ),
                        ),
                      ),
                    ),
                  if (showStopPill) ...<Widget>[
                    Semantics(
                      sortKey: const OrdinalSortKey(3),
                      child: _stopPill(),
                    ),
                    const SizedBox(width: 8),
                  ],
                  if (showPrimary)
                    Semantics(
                      sortKey: const OrdinalSortKey(4),
                      child: TweenAnimationBuilder<double>(
                        tween: Tween<double>(begin: 0, end: 1),
                        duration: MediaQuery.disableAnimationsOf(context)
                            ? Duration.zero
                            : const Duration(milliseconds: 180),
                        builder:
                            (
                              BuildContext context,
                              double opacity,
                              Widget? child,
                            ) => Opacity(
                              opacity: opacity,
                              alwaysIncludeSemantics: true,
                              child: child,
                            ),
                        child: _buildPrimaryComposerAction(
                          morphToStop: morphToStop,
                          canSubmit: canSubmit,
                          voiceActive: voice?.active ?? false,
                          size: 44,
                        ),
                      ),
                    ),
                ],
              ),
              if (voice?.statusText case final String status)
                Align(
                  alignment: Alignment.centerLeft,
                  child: Padding(
                    padding: const EdgeInsets.only(left: 4, bottom: 8),
                    child: Text(
                      voice!.preview.isEmpty ? status : voice.preview,
                      style: TextStyle(color: colors.onSurfaceVariant),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  bool get _canStartVoice =>
      _client.canSubmit &&
      _client.pendingRequestId == null &&
      _client.status != ThreadConnectionStatus.streaming;

  Widget _buildComposer(String agentName) {
    final bool canSubmit =
        _client.canSubmit && _client.pendingRequestId == null;
    // A message sent mid-turn queues on the daemon; voice waits for the reply.
    final bool canStartVoice = _canStartVoice;
    final ColorScheme colors = Theme.of(context).colorScheme;
    final VoiceInput? voice = _voice;
    final bool showVoice = voice != null && voice.enabled;
    final bool canStop = _client.canStop;
    final bool morphToStop = canStop && !_hasPending;
    final bool showStopPill = canStop && _hasPending;
    final Widget? attach = _attachButton(enabled: canSubmit, phone: false);
    final double bottomInset = MediaQuery.paddingOf(context).bottom;
    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.fromLTRB(16, 8, 16, bottomInset > 0 ? 4 : 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            for (final UncertainCall call
                in _client.thread?.uncertainCalls ?? const <UncertainCall>[])
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: _ErrorBanner(
                  key: ValueKey<String>('uncertain-${call.tool}'),
                  message:
                      '${call.toolLabel} was cut off by a restart, so it may or may not have happened. Check before running it again: Alfred will ask first.',
                ),
              ),
            if (voice?.error case final String error)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: _ErrorBanner(message: error),
              ),
            if (voice != null && voice.retryAvailable && !voice.active)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Wrap(
                  spacing: 8,
                  children: <Widget>[
                    FilledButton.tonalIcon(
                      key: const ValueKey<String>('voice-retry'),
                      onPressed: () => unawaited(voice.retryCall()),
                      icon: const Icon(Icons.refresh, size: 16),
                      label: const Text('Try again'),
                    ),
                    if (voice.fallbackProviderId != null)
                      OutlinedButton(
                        key: const ValueKey<String>('voice-fallback'),
                        onPressed: () =>
                            unawaited(voice.retryCall(useFallback: true)),
                        child: const Text('Use the backup engine'),
                      ),
                  ],
                ),
              ),
            if (isPhoneLayout(context))
              _buildPhoneComposerPill(
                agentName: agentName,
                canSubmit: canSubmit,
                canStartVoice: canStartVoice,
                voice: voice,
                morphToStop: morphToStop,
                showStopPill: showStopPill,
              )
            else
              FloatingSurface(
                borderRadius: BorderRadius.circular(AlfredRadii.sheet),
                color: colors.surfaceContainerHighest,
                webOpacity: 1.0,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(14, 6, 8, 8),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      if (_dropHover) const _DropTarget(),
                      _pendingAttachments(),
                      TextField(
                        controller: _composerController,
                        enabled: canSubmit,
                        minLines: 1,
                        maxLines: 6,
                        textInputAction: TextInputAction.send,
                        onSubmitted: (String _) => _handleSubmit(),
                        decoration: InputDecoration(
                          hintText: 'Message $agentName...',
                          filled: false,
                          border: InputBorder.none,
                          enabledBorder: InputBorder.none,
                          focusedBorder: InputBorder.none,
                          disabledBorder: InputBorder.none,
                          contentPadding: const EdgeInsets.symmetric(
                            horizontal: 4,
                            vertical: 8,
                          ),
                        ),
                      ),
                      if (voice?.statusText case final String status)
                        Align(
                          alignment: Alignment.centerLeft,
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 4),
                            child: Text(
                              voice!.preview.isEmpty ? status : voice.preview,
                              style: TextStyle(color: colors.onSurfaceVariant),
                            ),
                          ),
                        ),
                      const SizedBox(height: 4),
                      Row(
                        children: <Widget>[
                          ?attach,
                          if (showVoice)
                            ..._voiceControls(voice, canStartVoice),
                          const Spacer(),
                          if (showStopPill) ...<Widget>[
                            _stopPill(),
                            const SizedBox(width: 8),
                          ],
                          _buildPrimaryComposerAction(
                            morphToStop: morphToStop,
                            canSubmit: canSubmit,
                            voiceActive: voice?.active ?? false,
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// Slides [child] in from the side of the slot that was just taken or freed
/// when [toggled] changes, so neighbours animate instead of jumping.
class _SlideOnToggle extends StatefulWidget {
  const _SlideOnToggle({
    required this.toggled,
    required this.distance,
    required this.animate,
    required this.child,
  });

  final bool toggled;
  final double distance;
  final bool animate;
  final Widget child;

  @override
  State<_SlideOnToggle> createState() => _SlideOnToggleState();
}

class _SlideOnToggleState extends State<_SlideOnToggle>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 180),
    value: 1,
  );
  double _from = 0;

  @override
  void didUpdateWidget(covariant _SlideOnToggle oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.toggled != widget.toggled && widget.animate) {
      _from = widget.toggled ? widget.distance : -widget.distance;
      unawaited(_controller.forward(from: 0));
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _controller,
    child: widget.child,
    builder: (BuildContext context, Widget? child) => Transform.translate(
      offset: Offset(
        _from * (1 - Curves.easeOutCubic.transform(_controller.value)),
        0,
      ),
      child: child,
    ),
  );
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
    return Padding(
      padding: const EdgeInsets.all(8),
      child: SizedBox(
        width: 224,
        child: Card(
          elevation: 0,
          color: theme.colorScheme.surfaceContainerLow,
          clipBehavior: Clip.antiAlias,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.card),
            side: BorderSide(color: FloatingSurface.hairline(context)),
          ),
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: <Widget>[
              Text('Thread details', style: theme.textTheme.titleSmall),
              const SizedBox(height: 16),
              _detail(theme, 'Agent', agentName),
              _detail(theme, 'Connection', connection.label),
              if (snapshot != null) ...<Widget>[
                _detail(theme, 'Thread ID', snapshot.id),
                _detail(theme, 'Messages', '${snapshot.messages.length}'),
              ],
            ],
          ),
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

String _surfaceCanvasTitle(Map<String, Object?> surface) {
  final String? rootId = surface['root'] as String?;
  final List<Object?> raw =
      (surface['components'] as List<Object?>?) ?? const <Object?>[];
  if (rootId != null) {
    for (final Object? item in raw) {
      if (item is Map && item['id'] == rootId) {
        final Object? title = item['title'];
        if (title is String && title.trim().isNotEmpty) return title.trim();
      }
    }
  }
  return 'Canvas';
}

String _voiceSurfaceTitle(
  Map<String, Object?> surface,
  Map<String, Object?> dataModel, {
  String fallback = 'Surface',
}) {
  final String canvasTitle = _surfaceCanvasTitle(surface);
  if (canvasTitle != 'Canvas') return canvasTitle;
  final List<Object?> raw =
      (surface['components'] as List<Object?>?) ?? const <Object?>[];
  for (final Object? item in raw) {
    if (item is Map && item['component'] == 'Card') {
      final Object? title = item['title'];
      if (title is String && title.trim().isNotEmpty) return title.trim();
    }
  }
  for (final Object? item in raw) {
    if (item is Map && item['component'] == 'Text') {
      final Object? rawText = item['text'];
      if (rawText is String && rawText.trim().isNotEmpty) {
        return rawText.trim();
      }
      if (rawText is Map && rawText['path'] is String) {
        final Object? val = A2uiSurfaceController.readPath(
          dataModel,
          rawText['path']! as String,
        );
        if (val is String && val.trim().isNotEmpty) return val.trim();
      }
    }
  }
  return fallback;
}

class _ExpandedSurfacePanel extends StatelessWidget {
  const _ExpandedSurfacePanel({
    required this.controller,
    required this.onAction,
    required this.onClose,
  });

  final A2uiSurfaceController controller;
  final void Function(String actionName, Map<String, Object?> dataModel)?
  onAction;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;
    final double panelWidth = math.min(
      460,
      math.max(320, MediaQuery.sizeOf(context).width * 0.4),
    );
    return ListenableBuilder(
      listenable: controller,
      builder: (BuildContext context, Widget? _) {
        final Map<String, Object?> surface = controller.surface;
        final double topInset = MediaQuery.paddingOf(context).top;
        return Padding(
          padding: EdgeInsets.fromLTRB(8, topInset + 8, 8, 8),
          child: SizedBox(
            width: panelWidth,
            child: Card(
              elevation: 0,
              color: tokens.surfaceElevated,
              clipBehavior: Clip.antiAlias,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(AlfredRadii.card),
                side: BorderSide(color: tokens.border),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: <Widget>[
                  Container(
                    padding: const EdgeInsets.fromLTRB(16, 10, 8, 10),
                    decoration: BoxDecoration(
                      color: tokens.surface,
                      border: Border(bottom: BorderSide(color: tokens.border)),
                    ),
                    child: Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            _surfaceCanvasTitle(surface),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: textTheme.titleSmall?.copyWith(
                              color: tokens.textPrimary,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        IconButton(
                          icon: const Icon(Icons.close, size: 18),
                          tooltip: 'Close',
                          onPressed: onClose,
                        ),
                      ],
                    ),
                  ),
                  Expanded(
                    child: SingleChildScrollView(
                      padding: const EdgeInsets.all(14),
                      child: A2uiSurfaceView(
                        controller: controller,
                        surface: surface,
                        isExpanded: true,
                        onAction: onAction,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }
}

class _ExpandedSurfaceSheet extends StatelessWidget {
  const _ExpandedSurfaceSheet({
    required this.controller,
    required this.onAction,
    required this.onClose,
  });

  final A2uiSurfaceController controller;
  final void Function(String actionName, Map<String, Object?> dataModel)?
  onAction;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final AlfredTokens tokens = context.tokens;
    return ListenableBuilder(
      listenable: controller,
      builder: (BuildContext context, Widget? _) {
        final Map<String, Object?> surface = controller.surface;
        return Scaffold(
          backgroundColor: tokens.background,
          appBar: AppBar(
            backgroundColor: tokens.surface,
            foregroundColor: tokens.textPrimary,
            leading: IconButton(
              icon: const Icon(Icons.close),
              tooltip: 'Close',
              onPressed: onClose,
            ),
            title: Text(
              _surfaceCanvasTitle(surface),
              overflow: TextOverflow.ellipsis,
            ),
          ),
          body: SafeArea(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(16),
              child: A2uiSurfaceView(
                controller: controller,
                surface: surface,
                isExpanded: true,
                onAction: onAction,
              ),
            ),
          ),
        );
      },
    );
  }
}

class _MobileAgentPill extends StatelessWidget {
  const _MobileAgentPill({
    required this.agent,
    required this.status,
    required this.onTap,
  });

  final AgentAppearance agent;
  final ThreadConnectionStatus status;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme colors = theme.colorScheme;
    final bool highContrast = MediaQuery.highContrastOf(context);
    final _StatusPalette palette = _StatusPalette.of(status, colors);
    final Color dotColor = palette.accent;
    final Color statusTextColor = palette.emphasized
        ? palette.accent
        : colors.onSurfaceVariant;

    return Tooltip(
      message: 'Edit ${agent.name}',
      child: Material(
        color: colors.surfaceContainerHighest.withValues(
          alpha: highContrast ? 1 : 0.85,
        ),
        shape: StadiumBorder(side: BorderSide(color: colors.outlineVariant)),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                AgentAvatarImage(
                  avatar: agent.avatar,
                  ink: agent.ink,
                  size: 20,
                ),
                const SizedBox(width: 6),
                Flexible(
                  child: Text(
                    agent.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.titleSmall?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Semantics(
                  container: true,
                  liveRegion: true,
                  label: 'Connection status: ${status.label}',
                  excludeSemantics: true,
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Container(
                        width: 7,
                        height: 7,
                        decoration: BoxDecoration(
                          color: dotColor,
                          shape: BoxShape.circle,
                        ),
                      ),
                      const SizedBox(width: 4),
                      Text(
                        status.label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: statusTextColor,
                          fontSize: 11,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// The phone's Navigation drawer: Agents, their delegated Threads, pinned
/// Pages, Profile and Settings. Each choice closes the drawer first.
class _MobileNavigationDrawer extends StatelessWidget {
  const _MobileNavigationDrawer({
    required this.mainAgent,
    required this.subagents,
    required this.openSubagentId,
    required this.delegated,
    required this.onOpenAgent,
    required this.onEditAgent,
    required this.onShoppingList,
    required this.onTriggers,
    required this.onModules,
    required this.onProfile,
    required this.onSettings,
  });

  final AgentAppearance mainAgent;
  final List<AgentSummary> subagents;

  /// The Subagent whose Thread is open, or null for the Main Agent.
  final String? openSubagentId;

  /// Whether the open Thread is that Subagent's delegated Thread.
  final bool delegated;

  /// Opens an Agent's Thread; null opens the Main Agent.
  final void Function(AgentSummary? subagent, {bool delegated}) onOpenAgent;

  /// Edits an Agent's appearance; null edits the Main Agent.
  final void Function(AgentSummary? subagent) onEditAgent;

  /// Opens the Shopping List, or null when it is not pinned.
  final VoidCallback? onShoppingList;

  /// Opens the Triggers page, or null when signed out.
  final VoidCallback? onTriggers;
  final VoidCallback onModules;
  final VoidCallback? onProfile;
  final VoidCallback onSettings;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme colors = theme.colorScheme;

    Widget sectionHeader(String label) => Padding(
      padding: const EdgeInsets.fromLTRB(8, 4, 8, 6),
      child: Text(
        label,
        style: theme.textTheme.labelMedium?.copyWith(
          color: colors.onSurfaceVariant,
        ),
      ),
    );

    Widget navRow({
      required Widget leading,
      required String label,
      String? subtitle,
      bool selected = false,
      EdgeInsetsGeometry padding = const EdgeInsets.symmetric(
        horizontal: 10,
        vertical: 8,
      ),
      Widget? trailing,
      required VoidCallback onTap,
    }) {
      return Material(
        color: selected ? colors.secondaryContainer : Colors.transparent,
        borderRadius: BorderRadius.circular(AlfredRadii.navRow),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 44),
            child: Padding(
              padding: padding,
              child: Row(
                children: <Widget>[
                  leading,
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          label,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            fontWeight: selected
                                ? FontWeight.w600
                                : FontWeight.w500,
                          ),
                        ),
                        if (subtitle != null)
                          Text(
                            subtitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: colors.onSurfaceVariant,
                            ),
                          ),
                      ],
                    ),
                  ),
                  if (trailing != null) ...<Widget>[
                    const SizedBox(width: 8),
                    trailing,
                  ],
                ],
              ),
            ),
          ),
        ),
      );
    }

    Widget agentRow({
      required AgentAppearance appearance,
      required bool selected,
      required VoidCallback onSelect,
      required VoidCallback onEdit,
    }) {
      return navRow(
        leading: AgentAvatarImage(
          avatar: appearance.avatar,
          ink: appearance.ink,
          size: 24,
        ),
        label: appearance.name,
        selected: selected,
        padding: const EdgeInsets.fromLTRB(10, 4, 4, 4),
        trailing: IconButton(
          icon: const Icon(PhosphorIconsLight.pencilSimple, size: 18),
          tooltip: 'Edit ${appearance.name}',
          onPressed: onEdit,
        ),
        onTap: onSelect,
      );
    }

    return Drawer(
      backgroundColor: Colors.transparent,
      elevation: 0,
      shape: const RoundedRectangleBorder(),
      child: FloatingSurface(
        color: colors.surface,
        webOpacity: 1.0,
        borderRadius: const BorderRadius.only(
          bottomRight: Radius.circular(AlfredRadii.sheet),
        ),
        border: Border(
          bottom: BorderSide(color: colors.outlineVariant),
          right: BorderSide(color: colors.outlineVariant),
        ),
        child: SafeArea(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                sectionHeader('Agents'),
                agentRow(
                  appearance: mainAgent,
                  selected: openSubagentId == null,
                  onSelect: () {
                    Navigator.of(context).pop();
                    onOpenAgent(null);
                  },
                  onEdit: () {
                    Navigator.of(context).pop();
                    onEditAgent(null);
                  },
                ),
                for (final AgentSummary subagent in subagents) ...<Widget>[
                  agentRow(
                    appearance: subagent.appearance,
                    selected: openSubagentId == subagent.id && !delegated,
                    onSelect: () {
                      Navigator.of(context).pop();
                      onOpenAgent(subagent);
                    },
                    onEdit: () {
                      Navigator.of(context).pop();
                      onEditAgent(subagent);
                    },
                  ),
                  if (subagent.delegatedThreadId != null)
                    Padding(
                      padding: const EdgeInsets.only(left: 20),
                      child: navRow(
                        leading: Icon(
                          PhosphorIconsLight.arrowBendDownRight,
                          size: 18,
                          color: subagent.appearance.ink.color,
                        ),
                        label:
                            '${subagent.appearance.name}: Delegated from ${mainAgent.name}',
                        selected: openSubagentId == subagent.id && delegated,
                        onTap: () {
                          Navigator.of(context).pop();
                          onOpenAgent(subagent, delegated: true);
                        },
                      ),
                    ),
                ],
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 8),
                  child: Divider(height: 1),
                ),
                sectionHeader('Pages'),
                if (onShoppingList case final VoidCallback open)
                  navRow(
                    leading: const Icon(
                      Icons.shopping_basket_outlined,
                      size: 20,
                    ),
                    label: 'Shopping List',
                    onTap: () {
                      Navigator.of(context).pop();
                      open();
                    },
                  ),
                if (onTriggers case final VoidCallback open)
                  navRow(
                    leading: const Icon(PhosphorIconsLight.clock, size: 20),
                    label: 'Triggers',
                    onTap: () {
                      Navigator.of(context).pop();
                      open();
                    },
                  ),
                navRow(
                  leading: const Icon(PhosphorIconsLight.squaresFour, size: 20),
                  label: 'Modules',
                  onTap: () {
                    Navigator.of(context).pop();
                    onModules();
                  },
                ),
                if (onProfile case final VoidCallback onProfile)
                  navRow(
                    leading: const Icon(
                      Icons.account_circle_outlined,
                      size: 20,
                    ),
                    label: 'Profile',
                    onTap: () {
                      Navigator.of(context).pop();
                      onProfile();
                    },
                  ),
                navRow(
                  leading: const Icon(PhosphorIconsLight.gear, size: 20),
                  label: 'Settings',
                  subtitle: 'Daemon health',
                  onTap: () {
                    Navigator.of(context).pop();
                    onSettings();
                  },
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _ModuleEntry {
  const _ModuleEntry({
    required this.id,
    required this.title,
    required this.subtitle,
    required this.icon,
    required this.onOpen,
  });

  final String id;
  final String title;
  final String subtitle;
  final IconData icon;
  final VoidCallback onOpen;
}

/// The phone's Modules panel: a right-edge drawer listing one card per
/// Module with a Page that the Profile can open.
class _ModulesPanel extends StatelessWidget {
  const _ModulesPanel({required this.modules});

  final List<_ModuleEntry> modules;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme colors = theme.colorScheme;
    final TextTheme text = theme.textTheme;
    return Drawer(
      backgroundColor: Colors.transparent,
      elevation: 0,
      shape: const RoundedRectangleBorder(),
      child: FloatingSurface(
        color: colors.surface,
        webOpacity: 1.0,
        borderRadius: const BorderRadius.only(
          bottomLeft: Radius.circular(AlfredRadii.sheet),
        ),
        border: Border(
          bottom: BorderSide(color: colors.outlineVariant),
          left: BorderSide(color: colors.outlineVariant),
        ),
        child: SafeArea(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Text(
                  'Modules',
                  style: text.titleMedium?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 12),
                if (modules.isEmpty)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 24),
                    child: Column(
                      children: <Widget>[
                        Icon(
                          PhosphorIconsLight.squaresFour,
                          size: 32,
                          color: colors.onSurfaceVariant,
                        ),
                        const SizedBox(height: 8),
                        Text(
                          'No Modules available',
                          style: text.titleSmall,
                          textAlign: TextAlign.center,
                        ),
                        const SizedBox(height: 4),
                        Text(
                          'Modules your Profile can access appear here.',
                          style: text.bodySmall?.copyWith(
                            color: colors.onSurfaceVariant,
                          ),
                          textAlign: TextAlign.center,
                        ),
                      ],
                    ),
                  )
                else
                  GridView.builder(
                    shrinkWrap: true,
                    physics: const NeverScrollableScrollPhysics(),
                    itemCount: modules.length,
                    gridDelegate:
                        const SliverGridDelegateWithFixedCrossAxisCount(
                          crossAxisCount: 2,
                          mainAxisSpacing: 10,
                          crossAxisSpacing: 10,
                          childAspectRatio: 0.95,
                        ),
                    itemBuilder: (BuildContext context, int index) {
                      final _ModuleEntry module = modules[index];
                      return Semantics(
                        button: true,
                        label: module.title,
                        child: Card(
                          clipBehavior: Clip.antiAlias,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(
                              AlfredRadii.card,
                            ),
                            side: BorderSide(color: colors.outlineVariant),
                          ),
                          child: InkWell(
                            onTap: () {
                              Navigator.of(context).pop();
                              module.onOpen();
                            },
                            child: Padding(
                              padding: const EdgeInsets.all(12),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                mainAxisAlignment:
                                    MainAxisAlignment.spaceBetween,
                                children: <Widget>[
                                  Icon(
                                    module.icon,
                                    size: 24,
                                    color: colors.primary,
                                  ),
                                  Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: <Widget>[
                                      Text(
                                        module.title,
                                        style: text.titleSmall?.copyWith(
                                          fontWeight: FontWeight.w600,
                                        ),
                                        maxLines: 2,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                      const SizedBox(height: 2),
                                      Text(
                                        module.subtitle,
                                        style: text.bodySmall?.copyWith(
                                          color: colors.onSurfaceVariant,
                                        ),
                                        maxLines: 2,
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                    ],
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      );
                    },
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// The colors that mark each [ThreadConnectionStatus], shared by the Desktop
/// status chip and the phone's Agent pill.
class _StatusPalette {
  const _StatusPalette({
    required this.accent,
    required this.container,
    required this.onContainer,
    this.emphasized = false,
  });

  factory _StatusPalette.of(
    ThreadConnectionStatus status,
    ColorScheme colors,
  ) => switch (status) {
    ThreadConnectionStatus.connected => _StatusPalette(
      accent: colors.primary,
      container: colors.primaryContainer,
      onContainer: colors.onPrimaryContainer,
    ),
    ThreadConnectionStatus.connecting ||
    ThreadConnectionStatus.reconnecting => _StatusPalette(
      accent: colors.secondary,
      container: colors.secondaryContainer,
      onContainer: colors.onSecondaryContainer,
    ),
    ThreadConnectionStatus.streaming => _StatusPalette(
      accent: colors.tertiary,
      container: colors.tertiaryContainer,
      onContainer: colors.onTertiaryContainer,
      emphasized: true,
    ),
    ThreadConnectionStatus.disconnected => _StatusPalette(
      accent: colors.outline,
      container: colors.surfaceContainerHighest,
      onContainer: colors.onSurfaceVariant,
    ),
    ThreadConnectionStatus.error => _StatusPalette(
      accent: colors.error,
      container: colors.errorContainer,
      onContainer: colors.onErrorContainer,
      emphasized: true,
    ),
  };

  final Color accent;
  final Color container;
  final Color onContainer;

  /// Whether the status text takes the accent instead of a muted color.
  final bool emphasized;
}

class _StatusChip extends StatelessWidget {
  const _StatusChip({required this.status});

  final ThreadConnectionStatus status;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final _StatusPalette palette = _StatusPalette.of(status, colors);
    final Color background = palette.container;
    final Color foreground = palette.onContainer;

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

/// Floats [overlay] over the bottom of what [builder] builds, and tells
/// [builder] the overlay's height so its content can scroll clear of it as the
/// overlay grows and shrinks (a longer draft, an Approval card).
class _FloatingBottom extends StatefulWidget {
  const _FloatingBottom({required this.overlay, required this.builder});

  final Widget overlay;
  final Widget Function(double overlayHeight) builder;

  @override
  State<_FloatingBottom> createState() => _FloatingBottomState();
}

class _FloatingBottomState extends State<_FloatingBottom> {
  final GlobalKey _overlayKey = GlobalKey();
  double _overlayHeight = 0;

  @override
  void initState() {
    super.initState();
    _measureAfterLayout();
  }

  void _measureAfterLayout() {
    WidgetsBinding.instance.addPostFrameCallback((Duration _) {
      if (!mounted) return;
      final RenderObject? overlay = _overlayKey.currentContext
          ?.findRenderObject();
      if (overlay is! RenderBox || !overlay.hasSize) return;
      final double height = overlay.size.height;
      if (height != _overlayHeight) setState(() => _overlayHeight = height);
    });
  }

  @override
  Widget build(BuildContext context) => Stack(
    children: <Widget>[
      Positioned.fill(child: widget.builder(_overlayHeight)),
      Positioned(
        left: 0,
        right: 0,
        bottom: 0,
        child: NotificationListener<SizeChangedLayoutNotification>(
          onNotification: (SizeChangedLayoutNotification _) {
            _measureAfterLayout();
            return true;
          },
          child: SizeChangedLayoutNotifier(
            key: _overlayKey,
            child: widget.overlay,
          ),
        ),
      ),
    ],
  );
}

class _ErrorBanner extends StatelessWidget {
  const _ErrorBanner({required this.message, super.key});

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
  const _MessageBubble({
    required this.message,
    required this.agent,
    this.interruptedAt,
    this.attachmentClient,
    this.attachmentOpener = openAttachmentFile,
  });

  final ThreadMessage message;
  final AgentAppearance agent;

  /// Fetches the message's photos; without it they are not shown.
  final AttachmentClient? attachmentClient;
  final AttachmentOpener attachmentOpener;

  Widget? _attachments() {
    final AttachmentClient? client = attachmentClient;
    if (client == null || message.attachments.isEmpty) return null;
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: MessageAttachments(
        client: client,
        attachments: message.attachments,
        opener: attachmentOpener,
      ),
    );
  }

  /// Where in an Agent message the Profile stopped listening, if they did.
  final int? interruptedAt;

  /// The Agent's text, with the Interrupted marker where the Profile stopped.
  Widget _agentText(BuildContext context, ColorScheme colors) {
    final TextStyle style = TextStyle(color: colors.onSurface);
    final int? cut = interruptedAt;
    if (cut == null) return Text(message.text, style: style);
    final String before = message.text.substring(0, cut).trimRight();
    final String after = message.text.substring(cut).trimLeft();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        if (before.isNotEmpty) Text(before, style: style),
        const _InterruptedMarker(),
        if (after.isNotEmpty) Text(after, style: style),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final bool isOwner = message.role == ThreadMessageRole.owner;
    final ColorScheme colors = Theme.of(context).colorScheme;
    final String speaker = isOwner ? 'Owner' : agent.name;
    final Color statusColor = isOwner
        ? colors.onPrimaryContainer.withValues(alpha: 0.7)
        : colors.onSurfaceVariant;
    final Widget? statusLine = message.status == ThreadMessageStatus.complete
        ? null
        : Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              message.status.wireValue,
              style: TextStyle(
                color: statusColor,
                fontSize: 11,
                fontStyle: FontStyle.italic,
              ),
            ),
          );

    final int? cut = interruptedAt;
    return Semantics(
      container: true,
      label:
          '$speaker (${message.status.wireValue}): ${message.text}'
          '${cut == null ? '' : ' (interrupted)'}'
          '${message.attachments.isEmpty ? '' : ' (attached: ${message.attachments.map((AttachmentRef a) => a.removed ? 'removed' : a.name).join(', ')})'}',
      excludeSemantics: true,
      child: isOwner
          ? Align(
              alignment: Alignment.centerRight,
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 560),
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    color: colors.primaryContainer,
                    borderRadius: BorderRadius.circular(AlfredRadii.bubble),
                  ),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 14,
                      vertical: 10,
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        ?_attachments(),
                        if (message.text.isNotEmpty ||
                            message.attachments.isEmpty)
                          Text(
                            message.text,
                            style: TextStyle(color: colors.onPrimaryContainer),
                          ),
                        ?statusLine,
                      ],
                    ),
                  ),
                ),
              ),
            )
          : SizedBox(
              width: double.infinity,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      AgentAvatarImage(
                        avatar: agent.avatar,
                        ink: agent.ink,
                        size: 20,
                      ),
                      const SizedBox(width: 8),
                      Flexible(
                        child: Text(
                          agent.name,
                          overflow: TextOverflow.ellipsis,
                          style: Theme.of(context).textTheme.labelMedium
                              ?.copyWith(
                                color: colors.onSurfaceVariant,
                                fontWeight: FontWeight.w600,
                              ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  ?_attachments(),
                  _agentText(context, colors),
                  ?statusLine,
                ],
              ),
            ),
    );
  }
}

/// The small marker after the last sentence the Profile heard.
/// Shown in the Chat composer while a file is dragged over the window.
class _DropTarget extends StatelessWidget {
  const _DropTarget();

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 6),
      padding: const EdgeInsets.symmetric(vertical: 14),
      decoration: BoxDecoration(
        border: Border.all(color: colors.primary),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Text(
        'Drop to attach',
        textAlign: TextAlign.center,
        style: TextStyle(color: colors.primary),
      ),
    );
  }
}

class _InterruptedMarker extends StatelessWidget {
  const _InterruptedMarker();

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        key: const ValueKey<String>('interrupted-marker'),
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(Icons.pause_circle_outline, size: 14, color: colors.outline),
          const SizedBox(width: 4),
          Text(
            'Interrupted',
            style: TextStyle(
              color: colors.outline,
              fontSize: 11,
              fontStyle: FontStyle.italic,
            ),
          ),
        ],
      ),
    );
  }
}

/// A muted Owner bubble for a message the daemon accepted but the Agent has
/// not picked up yet. It turns into a normal bubble once the Agent does.
class _QueuedBubble extends StatelessWidget {
  const _QueuedBubble({
    required this.message,
    required this.waitingFor,
    super.key,
  });

  final QueuedMessage message;
  final String waitingFor;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final Color muted = colors.onSurfaceVariant;
    return Semantics(
      container: true,
      label: 'Owner (queued): ${message.text}. $waitingFor',
      excludeSemantics: true,
      child: Align(
        alignment: Alignment.centerRight,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 560),
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: colors.surfaceContainerLow,
              border: Border.all(color: colors.outlineVariant),
              borderRadius: BorderRadius.circular(AlfredRadii.bubble),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  if (message.text.isNotEmpty)
                    Text(message.text, style: TextStyle(color: muted)),
                  if (message.attachments.isNotEmpty)
                    Text(
                      message.attachments.length == 1
                          ? '1 attachment'
                          : '${message.attachments.length} attachments',
                      style: TextStyle(color: muted, fontSize: 13),
                    ),
                  const SizedBox(height: 4),
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Icon(PhosphorIconsLight.clock, size: 12, color: muted),
                      const SizedBox(width: 4),
                      Flexible(
                        child: Text(
                          waitingFor,
                          style: TextStyle(
                            color: muted,
                            fontSize: 11,
                            fontStyle: FontStyle.italic,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Marks a Subagent's delegated Thread: it holds the Main Agent's questions.
class _DelegatedHeader extends StatelessWidget {
  const _DelegatedHeader({required this.mainAgentName});

  final String mainAgentName;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
      child: Row(
        children: <Widget>[
          const Icon(PhosphorIconsLight.arrowBendDownRight, size: 18),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              'Delegated from $mainAgentName',
              style: Theme.of(context).textTheme.labelLarge,
            ),
          ),
        ],
      ),
    );
  }
}

/// Stands in for the composer: only the Main Agent asks in a delegated Thread.
class _DelegatedNote extends StatelessWidget {
  const _DelegatedNote({required this.agentName, required this.mainAgentName});

  final String agentName;
  final String mainAgentName;

  @override
  Widget build(BuildContext context) {
    final double bottomInset = MediaQuery.paddingOf(context).bottom;
    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.fromLTRB(16, 8, 16, bottomInset > 0 ? 4 : 16),
        child: Text(
          'Read-only: the questions $mainAgentName delegated to $agentName, and its answers.',
          style: Theme.of(context).textTheme.bodySmall,
          textAlign: TextAlign.center,
        ),
      ),
    );
  }
}

/// Suppresses Flutter's duplicate Cupertino selection handles on iOS Web
/// so the browser's native `<textarea>` selection handles and menu stand alone.
class _IosWebNativeSelectionControls extends CupertinoTextSelectionControls {
  @override
  Widget buildHandle(
    BuildContext context,
    TextSelectionHandleType type,
    double textLineHeight, [
    VoidCallback? onTap,
  ]) => const SizedBox.shrink();
}

Widget _defaultComposerContextMenu(
  BuildContext context,
  EditableTextState editableTextState,
) => AdaptiveTextSelectionToolbar.editableText(
  editableTextState: editableTextState,
);

/// The phone header's backdrop: the scaffold background at the very top,
/// behind the status bar, fading to transparent below the header so the
/// transcript stays faintly visible. Under high contrast it is an opaque
/// surface with a hairline instead.
class _PhoneHeaderScrim extends StatelessWidget {
  const _PhoneHeaderScrim();

  @override
  Widget build(BuildContext context) {
    final Color background = Theme.of(context).scaffoldBackgroundColor;
    if (MediaQuery.highContrastOf(context)) {
      return DecoratedBox(
        key: const ValueKey<String>('phone-header-scrim'),
        decoration: BoxDecoration(
          color: background,
          border: Border(
            bottom: BorderSide(color: FloatingSurface.hairline(context)),
          ),
        ),
        child: const SizedBox.expand(),
      );
    }
    return DecoratedBox(
      key: const ValueKey<String>('phone-header-scrim'),
      decoration: BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: <Color>[
            background,
            background.withValues(alpha: 0.9),
            background.withValues(alpha: 0),
          ],
          stops: const <double>[0, 0.55, 1],
        ),
      ),
      child: const SizedBox.expand(),
    );
  }
}
