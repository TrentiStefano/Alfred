import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;

import 'agent_appearance.dart';
import 'triggers.dart';
import 'ws_protocol.dart'
    show
        ActionPreference,
        RuleChange,
        VoiceApprovalDecisionResponse,
        VoiceApprovalPromptResponse,
        VoiceRuleCommandResponse;

abstract interface class ProfileSessionStorage {
  Future<String?> read(String key);
  Future<void> write(String key, String? token);
}

class SecureProfileSessionStorage implements ProfileSessionStorage {
  const SecureProfileSessionStorage();

  static const FlutterSecureStorage _storage = FlutterSecureStorage(
    mOptions: MacOsOptions(usesDataProtectionKeychain: false),
  );

  @override
  Future<String?> read(String key) => _storage.read(key: key);

  @override
  Future<void> write(String key, String? token) => token == null
      ? _storage.delete(key: key)
      : _storage.write(key: key, value: token);
}

class AlfredProfile {
  const AlfredProfile(this.username, this.owner, this.passwordChangeRequired);

  factory AlfredProfile.fromJson(Object? value) {
    final Map<String, Object?> data = value as Map<String, Object?>;
    return AlfredProfile(
      data['username'] as String,
      data['owner'] as bool,
      data['passwordChangeRequired'] as bool,
    );
  }

  final String username;
  final bool owner;
  final bool passwordChangeRequired;
}

class ProfileSession {
  const ProfileSession(this.token, this.profile);

  factory ProfileSession.fromJson(Object? value) {
    final Map<String, Object?> data = value as Map<String, Object?>;
    return ProfileSession(
      data['token'] as String,
      AlfredProfile.fromJson(data['profile']),
    );
  }

  final String token;
  final AlfredProfile profile;
}

class HostUpdateSettings {
  const HostUpdateSettings({
    required this.enabled,
    required this.installedVersion,
    required this.availableVersion,
    required this.releaseNotes,
    required this.checkedAt,
    required this.checkError,
    required this.showNotice,
  });

  factory HostUpdateSettings.fromJson(Map<String, Object?> data) =>
      HostUpdateSettings(
        enabled: data['enabled'] as bool? ?? false,
        installedVersion: data['installedVersion'] as String?,
        availableVersion: data['availableVersion'] as String?,
        releaseNotes: data['releaseNotes'] as String?,
        checkedAt: data['checkedAt'] as String?,
        checkError: data['checkError'] as String?,
        showNotice: data['showNotice'] as bool? ?? false,
      );

  final bool enabled;
  final String? installedVersion;
  final String? availableVersion;
  final String? releaseNotes;
  final String? checkedAt;
  final String? checkError;
  final bool showNotice;
}

class VoiceProviderCapabilityNote {
  const VoiceProviderCapabilityNote({
    required this.capability,
    required this.supported,
    required this.explanation,
  });

  factory VoiceProviderCapabilityNote.fromJson(Map<String, Object?> data) =>
      VoiceProviderCapabilityNote(
        capability: data['capability'] as String? ?? 'unknown',
        supported: data['supported'] as bool? ?? false,
        explanation: data['explanation'] as String? ?? '',
      );

  final String capability;
  final bool supported;
  final String explanation;
}

class VoiceProviderCapabilities {
  const VoiceProviderCapabilities({
    required this.sampleRateHz,
    required this.frameMs,
    required this.fullDuplex,
    required this.bargeIn,
    required this.partialTranscripts,
    required this.playbackAlignment,
    required this.contextRefresh,
    required this.verbatimDelivery,
    required this.languages,
    required this.unsupportedNotes,
  });

  factory VoiceProviderCapabilities.fromJson(Map<String, Object?> data) {
    final Object? rawPcm = data['pcmFormat'];
    final Map<String, Object?> pcm = rawPcm is Map<String, Object?>
        ? rawPcm
        : const <String, Object?>{};
    final Object? rawNotes = data['unsupportedNotes'];
    final List<VoiceProviderCapabilityNote> notes = rawNotes is List<Object?>
        ? rawNotes
              .whereType<Map<String, Object?>>()
              .map(VoiceProviderCapabilityNote.fromJson)
              .toList()
        : const <VoiceProviderCapabilityNote>[];
    final Object? rawLangs = data['languages'];
    final List<String> langs = rawLangs is List<Object?>
        ? rawLangs.whereType<String>().toList()
        : const <String>['auto', 'en', 'it'];
    return VoiceProviderCapabilities(
      sampleRateHz: (pcm['sampleRateHz'] as num?)?.toInt() ?? 16000,
      frameMs: (pcm['frameMs'] as num?)?.toInt() ?? 20,
      fullDuplex: data['fullDuplex'] as bool? ?? false,
      bargeIn: data['bargeIn'] as bool? ?? false,
      partialTranscripts: data['partialTranscripts'] as bool? ?? false,
      playbackAlignment: data['playbackAlignment'] as bool? ?? false,
      contextRefresh: data['contextRefresh'] as bool? ?? false,
      verbatimDelivery: data['verbatimDelivery'] as bool? ?? false,
      languages: langs,
      unsupportedNotes: notes,
    );
  }

  final int sampleRateHz;
  final int frameMs;
  final bool fullDuplex;
  final bool bargeIn;
  final bool partialTranscripts;
  final bool playbackAlignment;
  final bool contextRefresh;
  final bool verbatimDelivery;
  final List<String> languages;
  final List<VoiceProviderCapabilityNote> unsupportedNotes;
}

class VoiceProviderPublic {
  const VoiceProviderPublic({
    required this.id,
    required this.label,
    required this.kind,
    required this.model,
    required this.voice,
    required this.configured,
    required this.available,
    required this.availabilityReason,
    required this.capabilities,
    required this.active,
    required this.selectedForNextCall,
    required this.isFallback,
  });

  factory VoiceProviderPublic.fromJson(Map<String, Object?> data) =>
      VoiceProviderPublic(
        id: data['id'] as String? ?? '',
        label: data['label'] as String? ?? '',
        kind: data['kind'] as String? ?? 'custom',
        model: data['model'] as String?,
        voice: data['voice'] as String?,
        configured: data['configured'] as bool? ?? false,
        available: data['available'] as bool? ?? false,
        availabilityReason: data['availabilityReason'] as String?,
        capabilities: VoiceProviderCapabilities.fromJson(
          (data['capabilities'] as Map<String, Object?>?) ??
              const <String, Object?>{},
        ),
        active: data['active'] as bool? ?? false,
        selectedForNextCall: data['selectedForNextCall'] as bool? ?? false,
        isFallback: data['isFallback'] as bool? ?? false,
      );

  final String id;
  final String label;
  final String kind;
  final String? model;
  final String? voice;
  final bool configured;
  final bool available;
  final String? availabilityReason;
  final VoiceProviderCapabilities capabilities;
  final bool active;
  final bool selectedForNextCall;
  final bool isFallback;
}

class VoiceProvidersState {
  const VoiceProvidersState({
    required this.canManage,
    required this.selectedProviderId,
    required this.activeSessionProviderId,
    required this.activeSessionCount,
    required this.selectionAppliesImmediately,
    required this.previousProviderId,
    required this.fallbackProviderId,
    required this.lastError,
    required this.providers,
  });

  factory VoiceProvidersState.fromJson(Map<String, Object?> data) {
    final Object? rawProviders = data['providers'];
    final List<VoiceProviderPublic> providers = rawProviders is List<Object?>
        ? rawProviders
              .whereType<Map<String, Object?>>()
              .map(VoiceProviderPublic.fromJson)
              .toList()
        : const <VoiceProviderPublic>[];
    return VoiceProvidersState(
      canManage: data['canManage'] as bool? ?? false,
      selectedProviderId: data['selectedProviderId'] as String?,
      activeSessionProviderId: data['activeSessionProviderId'] as String?,
      activeSessionCount: (data['activeSessionCount'] as num?)?.toInt() ?? 0,
      selectionAppliesImmediately:
          data['selectionAppliesImmediately'] as bool? ?? true,
      previousProviderId: data['previousProviderId'] as String?,
      fallbackProviderId: data['fallbackProviderId'] as String?,
      lastError: data['lastError'] as String?,
      providers: providers,
    );
  }

  final bool canManage;
  final String? selectedProviderId;
  final String? activeSessionProviderId;
  final int activeSessionCount;
  final bool selectionAppliesImmediately;
  final String? previousProviderId;
  final String? fallbackProviderId;
  final String? lastError;
  final List<VoiceProviderPublic> providers;
}

class VoiceProviderTestResult {
  const VoiceProviderTestResult({
    required this.providerId,
    required this.label,
    required this.ok,
    required this.language,
    required this.prompt,
    required this.replyText,
    required this.transcript,
    required this.latencyMs,
    required this.audioBase64,
    required this.durationMs,
    required this.fallbackAvailable,
    required this.fallbackProviderId,
    required this.error,
    required this.unsupportedCapabilities,
  });

  factory VoiceProviderTestResult.fromJson(Map<String, Object?> data) {
    final Object? rawNotes = data['unsupportedCapabilities'];
    final List<VoiceProviderCapabilityNote> notes = rawNotes is List<Object?>
        ? rawNotes
              .whereType<Map<String, Object?>>()
              .map(VoiceProviderCapabilityNote.fromJson)
              .toList()
        : const <VoiceProviderCapabilityNote>[];
    return VoiceProviderTestResult(
      providerId: data['providerId'] as String? ?? '',
      label: data['label'] as String? ?? '',
      ok: data['ok'] as bool? ?? false,
      language: data['language'] as String? ?? 'en',
      prompt: data['prompt'] as String? ?? '',
      replyText: data['replyText'] as String? ?? '',
      transcript: data['transcript'] as String?,
      latencyMs: (data['latencyMs'] as num?)?.toInt() ?? 0,
      audioBase64: data['audioBase64'] as String?,
      durationMs: (data['durationMs'] as num?)?.toInt() ?? 0,
      fallbackAvailable: data['fallbackAvailable'] as bool? ?? false,
      fallbackProviderId: data['fallbackProviderId'] as String?,
      error: data['error'] as String?,
      unsupportedCapabilities: notes,
    );
  }

  final String providerId;
  final String label;
  final bool ok;
  final String language;
  final String prompt;
  final String replyText;
  final String? transcript;
  final int latencyMs;
  final String? audioBase64;
  final int durationMs;
  final bool fallbackAvailable;
  final String? fallbackProviderId;
  final String? error;
  final List<VoiceProviderCapabilityNote> unsupportedCapabilities;
}

class ProfileRequestFailure implements Exception {
  const ProfileRequestFailure(this.status, [this.code]);
  final int status;

  /// The daemon's `{error}` code, such as `rule_owner_only`, when it sent one.
  final String? code;
}

/// The Module or Connector a Tool belongs to.
class ToolSource {
  const ToolSource(this.kind, this.name);

  final String kind;
  final String name;
}

/// One Tool on the Permissions page, with the rules in force for the signed-in Profile.
class ToolRules {
  const ToolRules({
    required this.tool,
    required this.label,
    required this.available,
    this.unavailableReason,
    this.governed = true,
    required this.builtInRisk,
    required this.source,
    required this.baseline,
    this.unclassified = false,
    this.suggestedRisk,
    required this.ownerExplicit,
    required this.effectiveRisk,
    required this.standingAllowed,
    required this.standingApproval,
    this.standingUnattended = false,
    this.standingApprovals = const <String>[],
    this.ownRisk,
    this.profileRisks = const <ProfileRisk>[],
    this.agents = const <ToolAgent>[],
  });

  factory ToolRules.fromJson(Object? value) {
    final Map<String, Object?> data = value as Map<String, Object?>;
    final Map<String, Object?>? source =
        data['source'] as Map<String, Object?>?;
    return ToolRules(
      tool: data['tool'] as String,
      label: data['label'] as String,
      available: data['available'] as bool,
      unavailableReason: data['unavailableReason'] as String?,
      governed: data['governed'] as bool,
      builtInRisk: data['builtInRisk'] as String?,
      source: source == null
          ? null
          : ToolSource(source['kind'] as String, source['name'] as String),
      baseline: data['baseline'] as String?,
      unclassified: data['unclassified'] as bool? ?? false,
      suggestedRisk: data['suggestedRisk'] as String?,
      ownerExplicit: data['ownerExplicit'] as bool,
      effectiveRisk: data['effectiveRisk'] as String,
      standingAllowed: data['standingAllowed'] as bool,
      standingApproval: data['standingApproval'] as bool,
      standingUnattended: data['standingUnattended'] as bool? ?? false,
      standingApprovals:
          (data['standingApprovals'] as List<Object?>?)?.cast<String>() ??
          const <String>[],
      ownRisk: data['ownRisk'] as String?,
      profileRisks: <ProfileRisk>[
        for (final Object? entry
            in data['profileRisks'] as List<Object?>? ?? const <Object?>[])
          ProfileRisk.fromJson(entry),
      ],
      agents: <ToolAgent>[
        for (final Object? entry
            in data['agents'] as List<Object?>? ?? const <Object?>[])
          ToolAgent.fromJson(entry),
      ],
    );
  }

  final String tool;
  final String label;

  /// False when the daemon doesn't install the Tool now, such as one of a
  /// disabled Connector or one Alfred no longer knows; its rules are kept.
  final bool available;

  /// Why a Connector Tool can't be used now (its server is down or refuses
  /// the token); null when it can, or when the Tool is simply not registered.
  final String? unavailableReason;

  /// Whether the Approval rules decide this Tool's calls. One they never route
  /// is listed, but its rules can't be changed.
  final bool governed;
  final String? builtInRisk;
  final ToolSource? source;

  /// The Owner's baseline for every Profile, or null when the built-in Risk level applies.
  final String? baseline;

  /// Whether a remote Connector's Tool still has no Owner baseline, so it stays
  /// destructive until classified.
  final bool unclassified;

  /// The Risk level Alfred suggests for an unclassified Tool; applied only when
  /// the Owner accepts it.
  final String? suggestedRisk;
  final bool ownerExplicit;
  final String effectiveRisk;

  /// Whether the Owner allows Profiles to grant Standing Approval for the Tool.
  final bool standingAllowed;

  /// Whether the signed-in Profile granted its own Standing Approval.
  final bool standingApproval;

  /// Whether the Standing Approval also covers unattended runs (Triggers and Follow-ups).
  final bool standingUnattended;

  /// For the Owner: the other Profiles with a Standing Approval for the Tool.
  final List<String> standingApprovals;

  /// The stricter Risk level the signed-in Profile set for its own calls.
  final String? ownRisk;

  /// Each other Profile's stricter Risk level; only the Owner sees these.
  final List<ProfileRisk> profileRisks;

  /// The signed-in Profile's Agents that have the Tool, by the names it gave
  /// them. A Connector's Tools run in each one's own Environment.
  final List<ToolAgent> agents;
}

/// One of the signed-in Profile's Agents that has a Tool.
class ToolAgent {
  const ToolAgent(this.id, this.name);

  factory ToolAgent.fromJson(Object? value) {
    final Map<String, Object?> data = value as Map<String, Object?>;
    return ToolAgent(data['id'] as String, data['name'] as String);
  }

  final String id;
  final String name;
}

/// A stricter Risk level one Profile set for its own calls to a Tool.
class ProfileRisk {
  const ProfileRisk(this.profile, this.risk);

  factory ProfileRisk.fromJson(Object? value) {
    final Map<String, Object?> data = value as Map<String, Object?>;
    return ProfileRisk(data['profile'] as String, data['risk'] as String);
  }

  final String profile;
  final String risk;
}

/// What the Permissions page shows the signed-in Profile.
class PermissionsPage {
  const PermissionsPage(
    this.tools, {
    required this.regrantNotice,
    this.preferences = const <ActionPreference>[],
  });

  final List<ToolRules> tools;

  /// Whether to tell the Profile, once, that its per-list Shopping List
  /// Standing Approval was removed and it may grant one again here.
  final bool regrantNotice;

  /// Saved individual action preferences visible to the signed-in Profile.
  final List<ActionPreference> preferences;
}

/// One Connector on the Owner's Connectors page. Never carries a secret.
class ConnectorEntry {
  const ConnectorEntry({
    required this.id,
    required this.name,
    required this.url,
    required this.status,
    required this.builtIn,
    required this.toolCount,
    required this.unclassifiedCount,
    this.hasSecret = false,
    this.profiles = const <String>[],
  });

  factory ConnectorEntry.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    return ConnectorEntry(
      id: data['id']! as String,
      name: data['name']! as String,
      url: data['url'] as String?,
      status: data['status']! as String,
      builtIn: data['builtIn']! as bool,
      toolCount: data['toolCount']! as int,
      unclassifiedCount: data['unclassifiedCount']! as int,
      hasSecret: data['hasSecret'] as bool? ?? false,
      profiles: (data['profiles'] as List<Object?>? ?? <Object?>[])
          .cast<String>(),
    );
  }

  final String id;
  final String name;

  /// Where its MCP server listens; a built-in Connector has none.
  final String? url;

  /// `connected`, `unreachable`, `token_rejected` or `not_enabled`.
  final String status;
  final bool builtIn;
  final int toolCount;

  /// Tools with no Owner Risk level yet, which stay `destructive`.
  final int unclassifiedCount;

  /// Whether a token is stored for it. The token itself is never sent back.
  final bool hasSecret;

  /// Usernames, besides the Owner, that may use it.
  final List<String> profiles;
}

/// How a test connection ended: `ok`, `unreachable`, `token_rejected` or
/// `not_mcp`, with the Tool names the server offers when it worked.
class ConnectorTestResult {
  const ConnectorTestResult(this.result, this.tools);

  factory ConnectorTestResult.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    return ConnectorTestResult(
      data['result']! as String,
      (data['tools']! as List<Object?>).cast<String>(),
    );
  }

  final String result;
  final List<String> tools;
}

/// What the Connectors page shows: every Connector and why the last edit of
/// `connectors.yaml` was not applied, if it was not.
class ConnectorsPage {
  const ConnectorsPage(this.connectors, {required this.configError});

  final List<ConnectorEntry> connectors;
  final String? configError;
}

/// One of the signed-in Profile's Agents, as the daemon lists it.
class AgentSummary {
  const AgentSummary({
    required this.id,
    required this.subagent,
    required this.description,
    required this.threadId,
    required this.appearance,
    this.delegatedThreadId,
  });

  factory AgentSummary.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    final String kind = data['kind']! as String;
    if (kind != 'main' && kind != 'sub') {
      throw FormatException('Unknown Agent kind: $kind');
    }
    return AgentSummary(
      id: data['id']! as String,
      subagent: kind == 'sub',
      description: data['description']! as String,
      threadId: data['threadId']! as String,
      delegatedThreadId: data['delegatedThreadId'] as String?,
      appearance: AgentAppearance.fromJson(data['appearance']),
    );
  }

  final String id;

  /// Whether this is a Subagent rather than the Profile's Main Agent.
  final bool subagent;
  final String description;

  /// The Agent's Thread with the Profile: the Main Agent Thread, or the
  /// Subagent's single direct Thread.
  final String threadId;

  /// A Subagent the Main Agent may ask: its read-only Thread of the questions
  /// the Main Agent Thread delegated to it.
  final String? delegatedThreadId;
  final AgentAppearance appearance;

  /// This Agent as it looks once the Profile saved [appearance] for it.
  AgentSummary withAppearance(AgentAppearance appearance) => AgentSummary(
    id: id,
    subagent: subagent,
    description: description,
    threadId: threadId,
    delegatedThreadId: delegatedThreadId,
    appearance: appearance,
  );
}

/// Per-Profile theme preferences synced across all devices of that Profile.
class ThemeSettingsData {
  const ThemeSettingsData({
    required this.activeThemeId,
    required this.defaultDarkThemeId,
    required this.defaultLightThemeId,
    required this.useSystemTheme,
  });

  factory ThemeSettingsData.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    return ThemeSettingsData(
      activeThemeId: data['activeThemeId']! as String,
      defaultDarkThemeId: data['defaultDarkThemeId']! as String,
      defaultLightThemeId: data['defaultLightThemeId']! as String,
      useSystemTheme: data['useSystemTheme']! as bool,
    );
  }

  final String activeThemeId;
  final String defaultDarkThemeId;
  final String defaultLightThemeId;
  final bool useSystemTheme;

  ThemeSettingsData copyWith({
    String? activeThemeId,
    String? defaultDarkThemeId,
    String? defaultLightThemeId,
    bool? useSystemTheme,
  }) => ThemeSettingsData(
    activeThemeId: activeThemeId ?? this.activeThemeId,
    defaultDarkThemeId: defaultDarkThemeId ?? this.defaultDarkThemeId,
    defaultLightThemeId: defaultLightThemeId ?? this.defaultLightThemeId,
    useSystemTheme: useSystemTheme ?? this.useSystemTheme,
  );

  Map<String, Object?> toJson() => <String, Object?>{
    'activeThemeId': activeThemeId,
    'defaultDarkThemeId': defaultDarkThemeId,
    'defaultLightThemeId': defaultLightThemeId,
    'useSystemTheme': useSystemTheme,
  };
}

/// A custom or imported theme stored on the daemon for a Profile.
class CustomThemeEntryData {
  const CustomThemeEntryData({
    required this.id,
    required this.name,
    required this.variant,
    required this.json,
  });

  factory CustomThemeEntryData.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    return CustomThemeEntryData(
      id: data['id']! as String,
      name: data['name']! as String,
      variant: data['variant']! as String,
      json: Map<String, dynamic>.from(data['json']! as Map),
    );
  }

  final String id;
  final String name;
  final String variant;
  final Map<String, dynamic> json;
}

/// Full per-Profile theme state returned by `/auth/theme`.
class ProfileThemeStateData {
  const ProfileThemeStateData({
    required this.settings,
    required this.customThemes,
  });

  factory ProfileThemeStateData.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    return ProfileThemeStateData(
      settings: ThemeSettingsData.fromJson(data['settings']),
      customThemes: (data['customThemes']! as List<Object?>)
          .map(CustomThemeEntryData.fromJson)
          .toList(growable: false),
    );
  }

  final ThemeSettingsData settings;
  final List<CustomThemeEntryData> customThemes;
}

class ProfileClient {
  ProfileClient(this.baseUri, this.httpClient);

  static String _appearancePath(String agentId) =>
      '/auth/agents/$agentId/appearance';

  final Uri baseUri;
  final http.Client httpClient;
  String get storageKey => 'alfred-profile-${baseUri.origin}';

  Future<ProfileSession> restore(String token) async {
    final Object? result = await _request('/auth/session', token: token);
    return ProfileSession(token, AlfredProfile.fromJson(result));
  }

  Future<ProfileSession> signIn(String username, String password) async =>
      ProfileSession.fromJson(
        await _request(
          '/auth/sign-in',
          body: <String, String>{'username': username, 'password': password},
        ),
      );

  Future<void> signOut(String token) async {
    await _request('/auth/sign-out', token: token, body: <String, String>{});
  }

  Future<ProfileSession> changePassword(String token, String password) async =>
      ProfileSession.fromJson(
        await _request(
          '/auth/password',
          token: token,
          body: <String, String>{'password': password},
        ),
      );

  Future<List<AlfredProfile>> profiles(String token) async {
    final Object? result = await _request('/auth/profiles', token: token);
    return (result as List<Object?>).map(AlfredProfile.fromJson).toList();
  }

  Future<Map<String, Object?>> shoppingListSettings(String token) async =>
      (await _request('/auth/shopping-list/settings', token: token))
          as Map<String, Object?>;

  Future<Map<String, Object?>> updateShoppingListSettings(
    String token, {
    required bool enabled,
    String? username,
    String? access,
  }) async {
    final Map<String, Object?> body = <String, Object?>{'enabled': enabled};
    if (username != null) body['username'] = username;
    if (access != null) body['access'] = access;
    return (await _request(
      '/auth/shopping-list/settings',
      token: token,
      body: body,
    )) as Map<String, Object?>;
  }

  Future<HostUpdateSettings> loadHostUpdateSettings(String token) async =>
      HostUpdateSettings.fromJson(
        await _request('/auth/host-updates', token: token)
            as Map<String, Object?>,
      );

  Future<HostUpdateSettings> setHostUpdateChecks(
    String token, {
    required bool enabled,
  }) async => HostUpdateSettings.fromJson(
    await _request(
      '/auth/host-updates',
      token: token,
      method: 'PUT',
      body: <String, Object?>{'enabled': enabled},
    ) as Map<String, Object?>,
  );

  Future<HostUpdateSettings> checkHostUpdates(String token) async =>
      HostUpdateSettings.fromJson(
        await _request(
          '/auth/host-updates/check',
          token: token,
          body: <String, Object?>{},
        ) as Map<String, Object?>,
      );

  Future<HostUpdateSettings> dismissHostUpdate(
    String token,
    String version,
  ) async => HostUpdateSettings.fromJson(
    await _request(
      '/auth/host-updates/dismiss',
      token: token,
      body: <String, Object?>{'version': version},
    ) as Map<String, Object?>,
  );

  Future<VoiceProvidersState> loadVoiceProviders(String token) async =>
      VoiceProvidersState.fromJson(
        await _request('/voice/providers', token: token)
            as Map<String, Object?>,
      );

  Future<VoiceProvidersState> selectVoiceProvider(
    String token,
    String providerId,
  ) async => VoiceProvidersState.fromJson(
    await _request(
      '/voice/providers/select',
      token: token,
      body: <String, Object?>{'providerId': providerId},
    ) as Map<String, Object?>,
  );

  Future<VoiceProvidersState> rollbackVoiceProvider(String token) async =>
      VoiceProvidersState.fromJson(
        await _request(
          '/voice/providers/rollback',
          token: token,
          body: <String, Object?>{},
        ) as Map<String, Object?>,
      );

  Future<VoiceProviderTestResult> testVoiceProvider(
    String token, {
    String? providerId,
    String? language,
    String? prompt,
  }) async => VoiceProviderTestResult.fromJson(
    await _request(
      '/voice/providers/test',
      token: token,
      body: <String, Object?>{
        'providerId': ?providerId,
        'language': ?language,
        'prompt': ?prompt,
      },
    ) as Map<String, Object?>,
  );

  Future<Map<String, Object?>> shoppingList(String token) async =>
      (await _request('/auth/shopping-list', token: token))
          as Map<String, Object?>;

  Future<Map<String, Object?>> updateShoppingList(
    String token,
    Map<String, Object?> change,
  ) async =>
      (await _request('/auth/shopping-list', token: token, body: change))
          as Map<String, Object?>;

  Future<List<Map<String, Object?>>> shoppingListOperations(
    String token,
  ) async {
    final Map<String, Object?> result = (await _request(
      '/auth/shopping-list/operations',
      token: token,
    )) as Map<String, Object?>;
    return (result['operations'] as List<Object?>).cast<Map<String, Object?>>();
  }

  Future<List<Map<String, Object?>>> shoppingListDrafts(String token) async {
    final Map<String, Object?> result = (await _request(
      '/auth/shopping-list/drafts',
      token: token,
    )) as Map<String, Object?>;
    return (result['surfaces'] as List<Object?>).cast<Map<String, Object?>>();
  }

  Future<Map<String, Object?>> sendShoppingListA2uiAction(
    String token,
    String draftId,
    String surfaceId,
    String componentId,
    String name, {
    String? listId,
    String? items,
  }) async => (await _request(
    '/auth/shopping-list/drafts/$draftId',
    token: token,
    body: <String, Object?>{
      'version': '1.0',
      'action': <String, Object?>{
        'name': name,
        'surfaceId': surfaceId,
        'sourceComponentId': componentId,
        'timestamp': DateTime.now().toUtc().toIso8601String(),
        'context': _shoppingListActionContext(listId, items),
      },
    },
  )) as Map<String, Object?>;

  Future<void> decideShoppingListOperation(
    String token,
    String id,
    String decision,
  ) async {
    await _request(
      '/auth/shopping-list/operations/$id',
      token: token,
      body: <String, Object?>{'decision': decision},
    );
  }

  /// The Owner's Connectors; the daemon refuses every other Profile.
  Future<ConnectorsPage> loadConnectors(String token) async {
    final Map<String, Object?> result = await _request(
      '/auth/connectors',
      token: token,
    ) as Map<String, Object?>;
    return ConnectorsPage(
      (result['connectors']! as List<Object?>)
          .map(ConnectorEntry.fromJson)
          .toList(growable: false),
      configError: result['configError'] as String?,
    );
  }

  /// Adds a Connector. The token is sent once and never read back.
  Future<ConnectorEntry> createConnector(
    String token, {
    required String name,
    required String url,
    String? connectorToken,
    List<String> profiles = const <String>[],
  }) async => ConnectorEntry.fromJson(
    await _request(
      '/auth/connectors',
      token: token,
      body: <String, Object?>{
        'name': name,
        'url': url,
        if (connectorToken != null && connectorToken.isNotEmpty)
          'token': connectorToken,
        'profiles': profiles,
      },
    ),
  );

  /// Changes a Connector; without [connectorToken] its stored token is kept.
  Future<ConnectorEntry> updateConnector(
    String token,
    String id, {
    required String name,
    required String url,
    String? connectorToken,
    required List<String> profiles,
  }) async => ConnectorEntry.fromJson(
    await _request(
      '/auth/connectors/$id',
      token: token,
      method: 'PUT',
      body: <String, Object?>{
        'name': name,
        'url': url,
        if (connectorToken != null && connectorToken.isNotEmpty)
          'token': connectorToken,
        'profiles': profiles,
      },
    ),
  );

  Future<void> removeConnector(String token, String id) async {
    await _request('/auth/connectors/$id', token: token, method: 'DELETE');
  }

  /// Tries a draft Connector without saving it. With [id] and no
  /// [connectorToken], the daemon uses the token stored for that Connector.
  Future<ConnectorTestResult> testConnector(
    String token, {
    required String url,
    String? connectorToken,
    String? id,
  }) async => ConnectorTestResult.fromJson(
    await _request(
      '/auth/connectors/test',
      token: token,
      body: <String, Object?>{
        'url': url,
        if (connectorToken != null && connectorToken.isNotEmpty)
          'token': connectorToken,
        'id': ?id,
      },
    ),
  );

  Future<List<ToolRules>> loadPermissions(String token) async =>
      (await loadPermissionsPage(token)).tools;

  Future<PermissionsPage> loadPermissionsPage(String token) async {
    final Map<String, Object?> result = await _request(
      '/auth/permissions',
      token: token,
    ) as Map<String, Object?>;
    final List<Object?>? rawPrefs = result['preferences'] as List<Object?>?;
    return PermissionsPage(
      (result['tools']! as List<Object?>)
          .map(ToolRules.fromJson)
          .toList(growable: false),
      regrantNotice: result['regrantNotice'] as bool? ?? false,
      preferences:
          rawPrefs
              ?.map(ActionPreference.fromJsonObject)
              .toList(growable: false) ??
          const <ActionPreference>[],
    );
  }

  /// Saved individual action preferences visible to the signed-in Profile.
  Future<List<ActionPreference>> loadActionPreferences(String token) async {
    final Map<String, Object?> result = await _request(
      '/auth/permissions/preferences',
      token: token,
    ) as Map<String, Object?>;
    return (result['preferences']! as List<Object?>)
        .map(ActionPreference.fromJsonObject)
        .toList(growable: false);
  }

  /// Dismisses the one-time Shopping List "grant again" notice for good.
  Future<void> dismissRegrantNotice(String token) async {
    await _request(
      '/auth/permissions/regrant-notice',
      token: token,
      body: <String, Object?>{},
    );
  }

  /// Changes one Approval rule; [change] is a rule-change request such as
  /// `{kind: owner_explicit, tool, required}`. Returns the Tool's rules after it.
  Future<ToolRules> changeRule(
    String token,
    Map<String, Object?> change,
  ) async => (await changeRuleDetailed(token, change)).tool;

  /// Changes one Approval rule and returns the updated Tool rules plus any
  /// updated individual action preferences when returned by the daemon.
  Future<({ToolRules tool, List<ActionPreference>? preferences})>
  changeRuleDetailed(String token, Map<String, Object?> change) async {
    final Map<String, Object?> result = await _request(
      '/auth/permissions/rules',
      token: token,
      body: change,
    ) as Map<String, Object?>;
    final List<Object?>? rawPrefs = result['preferences'] as List<Object?>?;
    return (
      tool: ToolRules.fromJson(result['tool']),
      preferences: rawPrefs
          ?.map(ActionPreference.fromJsonObject)
          .toList(growable: false),
    );
  }

  /// Sets each unclassified Tool of the Connector named [connector] to its
  /// suggested Risk level as the Owner's baseline. Returns the Tools it changed.
  Future<List<ToolRules>> acceptSuggestedLevels(
    String token,
    String connector,
  ) async {
    final Map<String, Object?> result = await _request(
      '/auth/permissions/accept-suggestions',
      token: token,
      body: <String, Object?>{'connector': connector},
    ) as Map<String, Object?>;
    return (result['tools']! as List<Object?>)
        .map(ToolRules.fromJson)
        .toList(growable: false);
  }

  /// The rule-change history the signed-in Profile may read, oldest first:
  /// every change for the Owner, the changes that affect a Profile's calls.
  Future<List<RuleChange>> loadRuleHistory(String token) async {
    final Map<String, Object?> result = await _request(
      '/auth/permissions/history',
      token: token,
    ) as Map<String, Object?>;
    return (result['changes']! as List<Object?>)
        .map(RuleChange.fromJsonObject)
        .toList(growable: false);
  }

  /// The signed-in Profile's Agents, Main Agent first, then its Subagents.
  Future<List<AgentSummary>> loadAgents(String token) async {
    final Map<String, Object?> result =
        await _request('/auth/agents', token: token) as Map<String, Object?>;
    return (result['agents']! as List<Object?>)
        .map(AgentSummary.fromJson)
        .toList(growable: false);
  }

  Future<List<Trigger>> loadTriggers(String token) async {
    final Map<String, Object?> result =
        await _request('/auth/triggers', token: token) as Map<String, Object?>;
    return (result['triggers']! as List<Object?>)
        .map(Trigger.fromJson)
        .toList(growable: false);
  }

  /// Adds a Trigger on a [schedule], or on a Connector event ([event]):
  /// exactly one of them. Throws [ProfileRequestFailure] with code
  /// `invalid_request`, `unknown_agent`, `connector_not_available`,
  /// `unknown_event`, `invalid_minutes` or `trigger_limit` (the Profile has
  /// 50 Triggers) when the daemon refuses it. [alfredEvent] is one of Alfred's
  /// own events, such as "New Attachment".
  Future<Trigger> createTrigger(
    String token, {
    required String name,
    required String agentId,
    required String instructions,
    TriggerSchedule? schedule,
    TriggerEventChoice? event,
    TriggerAlfredEventChoice? alfredEvent,
    bool webhook = false,
    String notify = 'always',
    bool showContent = false,
    bool postInMainChat = false,
  }) async => Trigger.fromJson(
    await _request(
      '/auth/triggers',
      token: token,
      success: 201,
      body: <String, Object?>{
        'name': name,
        'agentId': agentId,
        'instructions': instructions,
        'schedule': ?schedule?.toJson(),
        'event': ?event?.toJson(),
        'alfredEvent': ?alfredEvent?.toJson(),
        if (webhook) 'webhook': <String, Object?>{},
        'notify': notify,
        'showContent': showContent,
        if (postInMainChat) 'postInMainChat': true,
      },
    ),
  );

  /// Changes the given fields of a Trigger; `paused` pauses or resumes it.
  /// Throws [ProfileRequestFailure] with code `invalid_request` or
  /// `unknown_agent` when the daemon refuses it.
  Future<Trigger> updateTrigger(
    String token,
    String id, {
    String? name,
    String? agentId,
    String? instructions,
    TriggerSchedule? schedule,
    bool? paused,
    String? notify,
    bool? showContent,
    bool? postInMainChat,
  }) async => Trigger.fromJson(
    await _request(
      '/auth/triggers/$id',
      token: token,
      method: 'PATCH',
      body: <String, Object?>{
        'name': ?name,
        'agentId': ?agentId,
        'instructions': ?instructions,
        'schedule': ?schedule?.toJson(),
        'paused': ?paused,
        'notify': ?notify,
        'showContent': ?showContent,
        'postInMainChat': ?postInMainChat,
      },
    ),
  );

  /// The named events of the Connectors the Profile may use.
  Future<List<ConnectorEvents>> loadTriggerEvents(String token) async {
    final Map<String, Object?> result = await _request(
      '/auth/trigger-events',
      token: token,
    ) as Map<String, Object?>;
    return (result['connectors']! as List<Object?>)
        .map(ConnectorEvents.fromJson)
        .toList(growable: false);
  }

  /// Replaces a webhook Trigger's token. The returned Trigger carries the new
  /// token this once ([Trigger.webhookToken]); the old one stops working.
  Future<Trigger> regenerateWebhookToken(String token, String id) async =>
      Trigger.fromJson(
        await _request(
          '/auth/triggers/$id/webhook-token',
          token: token,
          body: <String, Object?>{},
        ),
      );

  /// The full address a webhook Trigger is called at, from its [path].
  String webhookUrl(String path) => baseUri.resolve(path).toString();

  /// Deletes a Trigger; its Thread is kept.
  Future<void> deleteTrigger(String token, String id) async {
    await _request('/auth/triggers/$id', token: token, method: 'DELETE');
  }

  /// Cancels a pending Follow-up so it never runs.
  Future<void> cancelFollowUp(String token, String id) async {
    await _request('/auth/follow-ups/$id', token: token, method: 'DELETE');
  }

  /// Starts a run at once.
  Future<TriggerRun> runTrigger(String token, String id) async =>
      TriggerRun.fromJson(
        await _request(
          '/auth/triggers/$id/run',
          token: token,
          body: <String, Object?>{},
          success: 202,
        ),
      );

  /// Answers a missed run's card with "Run now": the missed due time runs.
  Future<TriggerRun> runMissedTrigger(
    String token,
    String triggerId,
    String runId,
  ) async => TriggerRun.fromJson(
    await _request(
      '/auth/triggers/$triggerId/runs/$runId/run',
      token: token,
      body: <String, Object?>{},
      success: 202,
    ),
  );

  /// Answers a missed run's card with "Skip": the due time is recorded skipped.
  Future<TriggerRun> skipMissedTrigger(
    String token,
    String triggerId,
    String runId,
  ) async => TriggerRun.fromJson(
    await _request(
      '/auth/triggers/$triggerId/runs/$runId/skip',
      token: token,
      body: <String, Object?>{},
    ),
  );

  /// A Trigger's runs, newest first.
  Future<List<TriggerRun>> loadTriggerRuns(String token, String id) async {
    final Map<String, Object?> result = await _request(
      '/auth/triggers/$id/runs',
      token: token,
    ) as Map<String, Object?>;
    return (result['runs']! as List<Object?>)
        .map(TriggerRun.fromJson)
        .toList(growable: false);
  }

  Future<AgentAppearance?> loadAgentAppearance(String token) async {
    final Object? result = await _request(
      _appearancePath('main'),
      token: token,
    );
    return result == null ? null : AgentAppearance.fromJson(result);
  }

  /// Saves how one of the Profile's Agents looks: its Main Agent unless
  /// [agentId] names a Subagent.
  Future<AgentAppearance> saveAgentAppearance(
    String token,
    AgentAppearance appearance, {
    String agentId = 'main',
  }) async {
    try {
      return AgentAppearance.fromJson(
        await _request(
          _appearancePath(agentId),
          token: token,
          body: appearance.toJson(),
        ),
      );
    } on ProfileRequestFailure catch (error) {
      if (error.status == 409) throw const DuplicateAgentName();
      rethrow;
    }
  }

  Future<void> saveProfile(
    String token,
    String username,
    String password, {
    required bool reset,
  }) async {
    await _request(
      reset ? '/auth/reset' : '/auth/profiles',
      token: token,
      body: <String, String>{'username': username, 'password': password},
    );
  }

  Future<ProfileThemeStateData> loadThemeState(String token) async =>
      ProfileThemeStateData.fromJson(
        await _request('/auth/theme', token: token),
      );

  Future<ProfileThemeStateData> saveThemeSettings(
    String token,
    ThemeSettingsData settings,
  ) async => ProfileThemeStateData.fromJson(
    await _request(
      '/auth/theme/settings',
      token: token,
      body: settings.toJson(),
    ),
  );

  Future<ProfileThemeStateData> saveCustomTheme(
    String token, {
    required String id,
    required String name,
    required String variant,
    required Map<String, dynamic> json,
    bool activate = true,
  }) async => ProfileThemeStateData.fromJson(
    await _request(
      '/auth/theme/custom',
      token: token,
      body: <String, Object?>{
        'id': id,
        'name': name,
        'variant': variant,
        'json': json,
        'activate': activate,
      },
    ),
  );

  Future<ProfileThemeStateData> deleteCustomTheme(
    String token,
    String themeId,
  ) async => ProfileThemeStateData.fromJson(
    await _request(
      '/auth/theme/custom/${Uri.encodeComponent(themeId)}',
      token: token,
      method: 'DELETE',
    ),
  );

  Future<VoiceApprovalPromptResponse?> requestVoiceApprovalPrompt(
    String token, {
    required String voiceSessionId,
    required String threadId,
    required String approvalId,
    required String digest,
    required String language,
    required String fallbackLanguage,
    required bool muted,
  }) async {
    final Uri uri = baseUri.resolve('/voice/approval/prompt');
    final http.Response response = await httpClient
        .post(
          uri,
          headers: <String, String>{
            'authorization': 'Bearer $token',
            'content-type': 'application/json',
          },
          body: jsonEncode(<String, Object>{
            'voiceSessionId': voiceSessionId,
            'threadId': threadId,
            'approvalId': approvalId,
            'digest': digest,
            'language': language,
            'fallbackLanguage': fallbackLanguage,
            'muted': muted,
          }),
        )
        .timeout(const Duration(seconds: 15));
    if (response.statusCode == 404) return null;
    if (response.statusCode != 200) {
      throw ProfileRequestFailure(
        response.statusCode,
        _errorCode(response.body),
      );
    }
    return VoiceApprovalPromptResponse.fromJsonObject(
      jsonDecode(response.body),
    );
  }

  Future<VoiceApprovalDecisionResponse> submitVoiceApprovalDecision(
    String token, {
    required String voiceSessionId,
    required String windowId,
    required String threadId,
    required String approvalId,
    required String digest,
    required String transcript,
    required bool isFinal,
    String source = 'asr_final',
    String? language,
    bool? speak,
  }) async {
    final Uri uri = baseUri.resolve('/voice/approval/decide');
    final http.Response response = await httpClient
        .post(
          uri,
          headers: <String, String>{
            'authorization': 'Bearer $token',
            'content-type': 'application/json',
          },
          body: jsonEncode(<String, Object?>{
            'voiceSessionId': voiceSessionId,
            'windowId': windowId,
            'threadId': threadId,
            'approvalId': approvalId,
            'digest': digest,
            'transcript': transcript,
            'isFinal': isFinal,
            'source': source,
            'language': ?language,
            'speak': ?speak,
          }),
        )
        .timeout(const Duration(seconds: 10));
    if (response.statusCode != 200 &&
        response.statusCode != 403 &&
        response.statusCode != 409) {
      throw ProfileRequestFailure(
        response.statusCode,
        _errorCode(response.body),
      );
    }
    return VoiceApprovalDecisionResponse.fromJsonObject(
      jsonDecode(response.body),
    );
  }

  Future<VoiceRuleCommandResponse> submitVoiceRuleCommand(
    String token, {
    required String voiceSessionId,
    required String transcript,
    required bool isFinal,
    String source = 'asr_final',
    String language = 'auto',
    String? fallbackLanguage,
    bool? muted,
    bool? speak,
    String? preferenceId,
  }) async {
    final Uri uri = baseUri.resolve('/voice/approval/rules');
    final http.Response response = await httpClient
        .post(
          uri,
          headers: <String, String>{
            'authorization': 'Bearer $token',
            'content-type': 'application/json',
          },
          body: jsonEncode(<String, Object?>{
            'voiceSessionId': voiceSessionId,
            'transcript': transcript,
            'isFinal': isFinal,
            'source': source,
            'language': language,
            'fallbackLanguage': ?fallbackLanguage,
            'muted': ?muted,
            'speak': ?speak,
            'preferenceId': ?preferenceId,
          }),
        )
        .timeout(const Duration(seconds: 10));
    if (response.statusCode != 200 &&
        response.statusCode != 403 &&
        response.statusCode != 409) {
      throw ProfileRequestFailure(
        response.statusCode,
        _errorCode(response.body),
      );
    }
    return VoiceRuleCommandResponse.fromJsonObject(jsonDecode(response.body));
  }

  Future<void> updateVoiceApprovalState(
    String token, {
    required String voiceSessionId,
    String? windowId,
    bool? muted,
    bool? playbackActive,
    bool? cancelled,
  }) async {
    final Uri uri = baseUri.resolve('/voice/approval/state');
    await httpClient.post(
      uri,
      headers: <String, String>{
        'authorization': 'Bearer $token',
        'content-type': 'application/json',
      },
      body: jsonEncode(<String, Object?>{
        'voiceSessionId': voiceSessionId,
        'windowId': ?windowId,
        'muted': ?muted,
        'playbackActive': ?playbackActive,
        'cancelled': ?cancelled,
      }),
    );
  }

  Future<Object?> _request(
    String path, {
    String? token,
    Map<String, Object?>? body,
    String? method,
    int success = 200,
  }) async {
    final Uri uri = baseUri.resolve(path);
    final Map<String, String> headers = <String, String>{
      if (token != null) 'authorization': 'Bearer $token',
      if (body != null) 'content-type': 'application/json',
    };
    final http.Request request =
        http.Request(method ?? (body == null ? 'GET' : 'POST'), uri)
          ..followRedirects = false
          ..headers.addAll(headers);
    if (body != null) request.body = jsonEncode(body);
    final http.Response response = await httpClient
        .send(request)
        .then(http.Response.fromStream)
        .timeout(const Duration(seconds: 10));
    if (response.statusCode != success) {
      throw ProfileRequestFailure(
        response.statusCode,
        _errorCode(response.body),
      );
    }
    return jsonDecode(response.body);
  }
}

String? _errorCode(String body) {
  try {
    final Object? decoded = jsonDecode(body);
    if (decoded is Map<String, Object?> && decoded['error'] is String) {
      return decoded['error']! as String;
    }
  } on FormatException {
    return null;
  }
  return null;
}

Map<String, Object?> _shoppingListActionContext(String? listId, String? items) {
  final Map<String, Object?> context = <String, Object?>{};
  if (listId != null) {
    context['listId'] = listId;
  }
  if (items != null) {
    context['itemsText'] = items;
  }
  return context;
}
