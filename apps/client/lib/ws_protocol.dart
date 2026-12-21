import 'daemon_health.dart';

const String kDefaultMainThreadId = 'main';
const String kDefaultMainAgentName = 'Alfred';

enum ThreadMessageRole {
  owner('owner'),
  agent('agent');

  const ThreadMessageRole(this.wireValue);
  final String wireValue;

  static ThreadMessageRole parse(Object? value) {
    for (final ThreadMessageRole role in values) {
      if (role.wireValue == value) {
        return role;
      }
    }
    throw FormatException('Invalid thread message role: $value');
  }
}

enum ThreadMessageStatus {
  complete('complete'),
  streaming('streaming'),
  error('error'),
  interrupted('interrupted');

  const ThreadMessageStatus(this.wireValue);
  final String wireValue;

  static ThreadMessageStatus parse(Object? value) {
    for (final ThreadMessageStatus status in values) {
      if (status.wireValue == value) {
        return status;
      }
    }
    throw FormatException('Invalid thread message status: $value');
  }
}

enum ThreadStatus {
  idle('idle'),
  streaming('streaming'),
  error('error');

  const ThreadStatus(this.wireValue);
  final String wireValue;

  static ThreadStatus parse(Object? value) {
    for (final ThreadStatus status in values) {
      if (status.wireValue == value) {
        return status;
      }
    }
    throw FormatException('Invalid thread status: $value');
  }
}

/// The Main Agent Thread, a Subagent's direct Thread, a Subagent's read-only
/// Thread for questions a Main Agent Thread delegated, or a Trigger's
/// read-only Thread of its runs.
enum ThreadKind {
  main('main'),
  direct('direct'),
  delegated('delegated'),
  trigger('trigger');

  const ThreadKind(this.wireValue);
  final String wireValue;

  static ThreadKind parse(Object? value) {
    for (final ThreadKind kind in values) {
      if (kind.wireValue == value) {
        return kind;
      }
    }
    throw FormatException('Invalid thread kind: $value');
  }
}

enum ProtocolErrorCode {
  handshakeRequired('handshake_required'),
  unsupportedProtocolVersion('unsupported_protocol_version'),
  invalidMessage('invalid_message'),
  unknownThread('unknown_thread'),
  invalidState('invalid_state'),
  runtimeError('runtime_error'),
  approvalUnavailable('approval_unavailable'),
  approvalMismatch('approval_mismatch'),
  approvalPasswordRequired('approval_password_required'),
  approvalPasswordRejected('approval_password_rejected'),
  approvalStandingUnavailable('approval_standing_unavailable'),
  attachmentRefused('attachment_refused');

  const ProtocolErrorCode(this.wireValue);
  final String wireValue;

  static ProtocolErrorCode parse(Object? value) {
    for (final ProtocolErrorCode code in values) {
      if (code.wireValue == value) {
        return code;
      }
    }
    throw FormatException('Invalid protocol error code: $value');
  }
}

class HelloClientInfo {
  const HelloClientInfo({required this.name, this.version, this.platform});

  final String name;
  final String? version;
  final String? platform;

  static HelloClientInfo fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'name', 'version', 'platform'},
      context: 'HelloClientInfo',
    );
    return HelloClientInfo(
      name: _expectNonEmptyString(map['name'], 'client.name'),
      version: _expectOptionalNonEmptyString(map['version'], 'client.version'),
      platform: _expectOptionalNonEmptyString(
        map['platform'],
        'client.platform',
      ),
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'name': name,
      if (version != null) 'version': version,
      if (platform != null) 'platform': platform,
    };
  }
}

sealed class ClientMessage {
  const ClientMessage();

  Map<String, Object?> toJson();

  static ClientMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectObject(decoded, 'ClientMessage');
    final Object? type = map['type'];
    return switch (type) {
      'hello' => ClientHelloMessage.fromJsonObject(map),
      'submit' => ClientSubmitMessage.fromJsonObject(map),
      'surface_action' => ClientSurfaceActionMessage.fromJsonObject(map),
      'stop' => ClientStopMessage.fromJsonObject(map),
      'approval_decision' => ClientApprovalDecisionMessage.fromJsonObject(map),
      _ => throw FormatException('Unknown client message type: $type'),
    };
  }
}

final class ClientHelloMessage extends ClientMessage {
  const ClientHelloMessage({
    this.protocolVersion = kExpectedProtocolVersion,
    this.client,
    this.sessionToken,
    this.threadId,
  });

  final int protocolVersion;
  final HelloClientInfo? client;
  final String? sessionToken;

  /// The Thread this connection serves; the Main Agent Thread when null.
  final String? threadId;

  static ClientHelloMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'type',
        'protocolVersion',
        'client',
        'sessionToken',
        'threadId',
      },
      context: 'hello',
    );
    _expectLiteral(map['type'], 'hello', 'hello.type');
    final int version = _expectPositiveInt(
      map['protocolVersion'],
      'hello.protocolVersion',
    );
    final Object? rawClient = map['client'];
    return ClientHelloMessage(
      protocolVersion: version,
      sessionToken: map['sessionToken'] as String?,
      threadId: _expectOptionalNonEmptyString(
        map['threadId'],
        'hello.threadId',
      ),
      client: rawClient == null
          ? null
          : HelloClientInfo.fromJsonObject(rawClient),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'hello',
      'protocolVersion': protocolVersion,
      if (client != null) 'client': client!.toJson(),
      if (sessionToken != null) 'sessionToken': sessionToken,
      if (threadId != null) 'threadId': threadId,
    };
  }
}

final class ClientSubmitMessage extends ClientMessage {
  const ClientSubmitMessage({
    required this.threadId,
    required this.requestId,
    required this.text,
    this.attachments = const <String>[],
  });

  final String threadId;
  final String requestId;

  /// May be blank when the message carries [attachments].
  final String text;

  /// Ids of Attachments already in the Profile's store, sent with this message.
  final List<String> attachments;

  static ClientSubmitMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'type',
        'threadId',
        'requestId',
        'text',
        'attachments',
      },
      context: 'submit',
    );
    _expectLiteral(map['type'], 'submit', 'submit.type');
    final List<String> attachments = map['attachments'] == null
        ? const <String>[]
        : _expectAttachmentIds(map['attachments'], 'submit.attachments');
    final Object? text = map['text'];
    if (text is! String) {
      throw const FormatException('submit.text must be a string.');
    }
    if (text.trim().isEmpty && attachments.isEmpty) {
      throw const FormatException(
        'submit.text must not be blank without attachments.',
      );
    }
    return ClientSubmitMessage(
      threadId: _expectNonEmptyString(map['threadId'], 'submit.threadId'),
      requestId: _expectNonEmptyString(map['requestId'], 'submit.requestId'),
      text: text,
      attachments: attachments,
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'submit',
      'threadId': threadId,
      'requestId': requestId,
      'text': text,
      if (attachments.isNotEmpty) 'attachments': attachments,
    };
  }
}

final class ClientSurfaceActionMessage extends ClientMessage {
  const ClientSurfaceActionMessage({
    required this.threadId,
    required this.requestId,
    required this.surfaceId,
    required this.actionName,
    this.dataModel = const <String, Object?>{},
  });

  final String threadId;
  final String requestId;
  final String surfaceId;
  final String actionName;
  final Map<String, Object?> dataModel;

  static ClientSurfaceActionMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'type',
        'threadId',
        'requestId',
        'surfaceId',
        'actionName',
        'dataModel',
      },
      context: 'surface_action',
    );
    _expectLiteral(map['type'], 'surface_action', 'surface_action.type');
    return ClientSurfaceActionMessage(
      threadId: _expectNonEmptyString(
        map['threadId'],
        'surface_action.threadId',
      ),
      requestId: _expectNonEmptyString(
        map['requestId'],
        'surface_action.requestId',
      ),
      surfaceId: _expectNonEmptyString(
        map['surfaceId'],
        'surface_action.surfaceId',
      ),
      actionName: _expectNonEmptyString(
        map['actionName'],
        'surface_action.actionName',
      ),
      dataModel: map['dataModel'] == null
          ? const <String, Object?>{}
          : _expectObject(map['dataModel'], 'surface_action.dataModel'),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'surface_action',
      'threadId': threadId,
      'requestId': requestId,
      'surfaceId': surfaceId,
      'actionName': actionName,
      'dataModel': dataModel,
    };
  }
}

/// At most this many Attachments go out with one message.
const int maxAttachmentsPerMessage = 10;

/// The largest Attachment the daemon stores, in bytes.
const int maxAttachmentBytes = 10 * 1024 * 1024;

final RegExp _attachmentIdPattern = RegExp(r'^att_[A-Za-z0-9_-]{8,64}$');

List<String> _expectAttachmentIds(Object? value, String field) {
  if (value is! List<Object?> ||
      value.isEmpty ||
      value.length > maxAttachmentsPerMessage) {
    throw FormatException(
      '$field must list 1-$maxAttachmentsPerMessage attachment ids.',
    );
  }
  return List<String>.unmodifiable(
    value.map((Object? id) {
      if (id is! String || !_attachmentIdPattern.hasMatch(id)) {
        throw FormatException('$field holds an invalid attachment id: $id');
      }
      return id;
    }),
  );
}

/// A photo reaches the model as an image; a file as its text.
enum AttachmentKind {
  photo('photo'),
  file('file');

  const AttachmentKind(this.wireValue);
  final String wireValue;

  static AttachmentKind parse(Object? value) {
    for (final AttachmentKind kind in values) {
      if (kind.wireValue == value) return kind;
    }
    throw FormatException('Invalid attachment kind: $value');
  }
}

/// What a Thread shows of an Attachment: enough to draw a thumbnail or a chip
/// and to fetch it from the Profile's store.
class AttachmentRef {
  const AttachmentRef({
    required this.id,
    required this.name,
    required this.kind,
    required this.mediaType,
    required this.size,
    this.removed = false,
  });

  final String id;
  final String name;
  final AttachmentKind kind;
  final String mediaType;
  final int size;

  /// Removed from the Profile's store: old messages show "Removed".
  final bool removed;

  static AttachmentRef fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'id',
        'name',
        'kind',
        'mediaType',
        'size',
        'removed',
      },
      context: context,
    );
    final String id = _expectNonEmptyString(map['id'], '$context.id');
    if (!_attachmentIdPattern.hasMatch(id)) {
      throw FormatException('$context.id is not an attachment id: $id');
    }
    final Object? removed = map['removed'];
    if (removed != null && removed is! bool) {
      throw FormatException('$context.removed must be a boolean.');
    }
    return AttachmentRef(
      id: id,
      name: _expectNonEmptyString(map['name'], '$context.name'),
      kind: AttachmentKind.parse(map['kind']),
      mediaType: _expectNonEmptyString(map['mediaType'], '$context.mediaType'),
      size: _expectNonNegativeInt(map['size'], '$context.size'),
      removed: removed == true,
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'id': id,
      'name': name,
      'kind': kind.wireValue,
      'mediaType': mediaType,
      'size': size,
      if (removed) 'removed': true,
    };
  }
}

List<AttachmentRef> _expectAttachmentRefs(Object? value, String field) {
  if (value is! List<Object?>) {
    throw FormatException('$field must be a list.');
  }
  return List<AttachmentRef>.unmodifiable(<AttachmentRef>[
    for (int i = 0; i < value.length; i++)
      AttachmentRef.fromJsonObject(value[i], '$field[$i]'),
  ]);
}

/// Stops the Agent's current turn in [threadId], cancelling its in-flight
/// Delegations.
final class ClientStopMessage extends ClientMessage {
  const ClientStopMessage({required this.threadId});

  final String threadId;

  static ClientStopMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'type', 'threadId'},
      context: 'stop',
    );
    _expectLiteral(map['type'], 'stop', 'stop.type');
    return ClientStopMessage(
      threadId: _expectNonEmptyString(map['threadId'], 'stop.threadId'),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{'type': 'stop', 'threadId': threadId};
  }
}

enum ApprovalDecision {
  approve('approve'),
  reject('reject');

  const ApprovalDecision(this.wireValue);
  final String wireValue;

  static ApprovalDecision parse(Object? value) {
    for (final ApprovalDecision decision in values) {
      if (decision.wireValue == value) return decision;
    }
    throw FormatException('Invalid approval decision: $value');
  }
}

/// Choice for an individual action preference on an Approval decision or rule change.
enum ActionPreferenceChoice {
  remember('remember'),
  alwaysAsk('always_ask'),
  useDefault('use_default');

  const ActionPreferenceChoice(this.wireValue);
  final String wireValue;

  static ActionPreferenceChoice parse(Object? value) {
    for (final ActionPreferenceChoice choice in values) {
      if (choice.wireValue == value) return choice;
    }
    throw FormatException('Invalid action preference choice: $value');
  }
}

/// Saved individual action preference mode.
enum ActionPreferenceMode {
  remember('remember'),
  alwaysAsk('always_ask');

  const ActionPreferenceMode(this.wireValue);
  final String wireValue;

  static ActionPreferenceMode parse(Object? value) {
    for (final ActionPreferenceMode mode in values) {
      if (mode.wireValue == value) return mode;
    }
    throw FormatException('Invalid action preference mode: $value');
  }
}

/// Why an effective Approval rule applies to a Tool or action.
enum EffectiveRuleSource {
  ownerBaseline('owner_baseline'),
  profileRisk('profile_risk'),
  ownerExplicit('owner_explicit'),
  alwaysAsk('always_ask'),
  scopedStanding('scoped_standing'),
  broaderStanding('broader_standing');

  const EffectiveRuleSource(this.wireValue);
  final String wireValue;

  static EffectiveRuleSource parse(Object? value) {
    for (final EffectiveRuleSource source in values) {
      if (source.wireValue == value) return source;
    }
    throw FormatException('Invalid effective rule source: $value');
  }
}

/// What the effective rule does for matching calls.
enum EffectiveRuleEffect {
  allow('allow'),
  ask('ask'),
  askOwner('ask_owner');

  const EffectiveRuleEffect(this.wireValue);
  final String wireValue;

  static EffectiveRuleEffect parse(Object? value) {
    for (final EffectiveRuleEffect effect in values) {
      if (effect.wireValue == value) return effect;
    }
    throw FormatException('Invalid effective rule effect: $value');
  }
}

/// The Module or Connector an action preference belongs to.
class ActionToolSource {
  const ActionToolSource({required this.kind, required this.name});

  final String kind;
  final String name;

  static ActionToolSource fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'name'},
      context: context,
    );
    final String kind = _expectNonEmptyString(map['kind'], '$context.kind');
    if (kind != 'module' && kind != 'connector') {
      throw FormatException('$context.kind must be "module" or "connector".');
    }
    return ActionToolSource(
      kind: kind,
      name: _expectNonEmptyString(map['name'], '$context.name'),
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'kind': kind,
    'name': name,
  };
}

/// A stable target identifier extracted from a Tool call's arguments.
class ActionTarget {
  const ActionTarget({required this.key, required this.value});

  final String key;
  final Object? value;

  static ActionTarget fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'key', 'value'},
      context: context,
    );
    if (!map.containsKey('value')) {
      throw FormatException('$context.value is required.');
    }
    return ActionTarget(
      key: _expectNonEmptyString(map['key'], '$context.key'),
      value: map['value'],
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'key': key,
    'value': value,
  };
}

/// Tight scope of an individual action preference.
class ActionPreferenceScope {
  const ActionPreferenceScope({
    required this.agentId,
    required this.agentName,
    this.source,
    required this.tool,
    required this.toolLabel,
    required this.target,
    required this.conditions,
  });

  final String agentId;
  final String agentName;
  final ActionToolSource? source;
  final String tool;
  final String toolLabel;
  final ActionTarget? target;
  final Map<String, Object?> conditions;

  static ActionPreferenceScope fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'agentId',
        'agentName',
        'source',
        'tool',
        'toolLabel',
        'target',
        'conditions',
      },
      context: context,
    );
    if (!map.containsKey('target')) {
      throw FormatException('$context.target is required.');
    }
    final Object? rawTarget = map['target'];
    final Object? rawSource = map['source'];
    return ActionPreferenceScope(
      agentId: _expectAgentId(map['agentId'], '$context.agentId'),
      agentName: _expectNonEmptyString(map['agentName'], '$context.agentName'),
      source: rawSource == null
          ? null
          : ActionToolSource.fromJsonObject(rawSource, '$context.source'),
      tool: _expectNonEmptyString(map['tool'], '$context.tool'),
      toolLabel: _expectNonEmptyString(map['toolLabel'], '$context.toolLabel'),
      target: rawTarget == null
          ? null
          : ActionTarget.fromJsonObject(rawTarget, '$context.target'),
      conditions: _expectObject(map['conditions'], '$context.conditions'),
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'agentId': agentId,
    'agentName': agentName,
    if (source != null) 'source': source!.toJson(),
    'tool': tool,
    'toolLabel': toolLabel,
    'target': target?.toJson(),
    'conditions': conditions,
  };
}

/// Effective rule summary for a Tool or scoped action.
class EffectiveRuleSummary {
  const EffectiveRuleSummary({
    required this.effect,
    required this.risk,
    required this.source,
    required this.passwordRequired,
  });

  final EffectiveRuleEffect effect;
  final String risk;
  final EffectiveRuleSource source;
  final bool passwordRequired;

  static EffectiveRuleSummary fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'effect',
        'risk',
        'source',
        'passwordRequired',
      },
      context: context,
    );
    final String risk = _expectNonEmptyString(map['risk'], '$context.risk');
    if (!kRiskLevels.contains(risk)) {
      throw FormatException('$context.risk is not a Risk level: $risk');
    }
    final Object? passwordRequired = map['passwordRequired'];
    if (passwordRequired is! bool) {
      throw FormatException('$context.passwordRequired must be a boolean.');
    }
    return EffectiveRuleSummary(
      effect: EffectiveRuleEffect.parse(map['effect']),
      risk: risk,
      source: EffectiveRuleSource.parse(map['source']),
      passwordRequired: passwordRequired,
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'effect': effect.wireValue,
    'risk': risk,
    'source': source.wireValue,
    'passwordRequired': passwordRequired,
  };
}

/// Effective rule, scope, and permitted preference choices for a pending Approval.
class ApprovalPolicy {
  const ApprovalPolicy({
    required this.effectiveRule,
    required this.defaultRule,
    required this.preference,
    this.preferenceId,
    required this.scope,
    required this.canRemember,
    this.rememberUnavailableReason,
    required this.canAlwaysAsk,
    this.alwaysAskUnavailableReason,
  });

  final EffectiveRuleSummary effectiveRule;
  final EffectiveRuleSummary defaultRule;
  final ActionPreferenceMode? preference;
  final String? preferenceId;
  final ActionPreferenceScope scope;
  final bool canRemember;
  final String? rememberUnavailableReason;
  final bool canAlwaysAsk;
  final String? alwaysAskUnavailableReason;

  static ApprovalPolicy fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'effectiveRule',
        'defaultRule',
        'preference',
        'preferenceId',
        'scope',
        'canRemember',
        'rememberUnavailableReason',
        'canAlwaysAsk',
        'alwaysAskUnavailableReason',
      },
      context: context,
    );
    if (!map.containsKey('preference')) {
      throw FormatException('$context.preference is required.');
    }
    final Object? canRemember = map['canRemember'];
    final Object? canAlwaysAsk = map['canAlwaysAsk'];
    if (canRemember is! bool || canAlwaysAsk is! bool) {
      throw FormatException('$context capability flags must be booleans.');
    }
    return ApprovalPolicy(
      effectiveRule: EffectiveRuleSummary.fromJsonObject(
        map['effectiveRule'],
        '$context.effectiveRule',
      ),
      defaultRule: EffectiveRuleSummary.fromJsonObject(
        map['defaultRule'],
        '$context.defaultRule',
      ),
      preference: map['preference'] == null
          ? null
          : ActionPreferenceMode.parse(map['preference']),
      preferenceId: _expectOptionalNonEmptyString(
        map['preferenceId'],
        '$context.preferenceId',
      ),
      scope: ActionPreferenceScope.fromJsonObject(
        map['scope'],
        '$context.scope',
      ),
      canRemember: canRemember,
      rememberUnavailableReason: _expectOptionalNonEmptyString(
        map['rememberUnavailableReason'],
        '$context.rememberUnavailableReason',
      ),
      canAlwaysAsk: canAlwaysAsk,
      alwaysAskUnavailableReason: _expectOptionalNonEmptyString(
        map['alwaysAskUnavailableReason'],
        '$context.alwaysAskUnavailableReason',
      ),
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'effectiveRule': effectiveRule.toJson(),
    'defaultRule': defaultRule.toJson(),
    'preference': preference?.wireValue,
    if (preferenceId != null) 'preferenceId': preferenceId,
    'scope': scope.toJson(),
    'canRemember': canRemember,
    if (rememberUnavailableReason != null)
      'rememberUnavailableReason': rememberUnavailableReason,
    'canAlwaysAsk': canAlwaysAsk,
    if (alwaysAskUnavailableReason != null)
      'alwaysAskUnavailableReason': alwaysAskUnavailableReason,
  };
}

/// One saved individual action preference for a Profile.
class ActionPreference {
  const ActionPreference({
    required this.id,
    required this.profile,
    this.own = true,
    required this.scopeKey,
    required this.scope,
    required this.mode,
    required this.unattended,
    required this.expiresAt,
    required this.expired,
    required this.createdAt,
    required this.updatedAt,
    required this.effectiveRule,
    required this.defaultRule,
  });

  final String id;
  final String profile;
  final bool own;
  final String scopeKey;
  final ActionPreferenceScope scope;
  final ActionPreferenceMode mode;
  final bool unattended;
  final String? expiresAt;
  final bool expired;
  final String createdAt;
  final String updatedAt;
  final EffectiveRuleSummary effectiveRule;
  final EffectiveRuleSummary defaultRule;

  static ActionPreference fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'id',
        'profile',
        'own',
        'scopeKey',
        'scope',
        'mode',
        'unattended',
        'expiresAt',
        'expired',
        'createdAt',
        'updatedAt',
        'effectiveRule',
        'defaultRule',
      },
      context: 'preference',
    );
    final Object? unattended = map['unattended'];
    final Object? expired = map['expired'];
    final Object? own = map['own'];
    if (unattended is! bool || expired is! bool) {
      throw const FormatException(
        'preference boolean fields must be booleans.',
      );
    }
    if (own != null && own is! bool) {
      throw const FormatException('preference.own must be a boolean.');
    }
    return ActionPreference(
      id: _expectNonEmptyString(map['id'], 'preference.id'),
      profile: _expectNonEmptyString(map['profile'], 'preference.profile'),
      own: (own as bool?) ?? true,
      scopeKey: _expectDigest(map['scopeKey'], 'preference.scopeKey'),
      scope: ActionPreferenceScope.fromJsonObject(
        map['scope'],
        'preference.scope',
      ),
      mode: ActionPreferenceMode.parse(map['mode']),
      unattended: unattended,
      expiresAt: map['expiresAt'] == null
          ? null
          : _expectTimestamp(map['expiresAt'], 'preference.expiresAt'),
      expired: expired,
      createdAt: _expectTimestamp(map['createdAt'], 'preference.createdAt'),
      updatedAt: _expectTimestamp(map['updatedAt'], 'preference.updatedAt'),
      effectiveRule: EffectiveRuleSummary.fromJsonObject(
        map['effectiveRule'],
        'preference.effectiveRule',
      ),
      defaultRule: EffectiveRuleSummary.fromJsonObject(
        map['defaultRule'],
        'preference.defaultRule',
      ),
    );
  }
}

/// Individual action preference update attached to an `approval_decision`.
class ApprovalDecisionPreference {
  const ApprovalDecisionPreference({
    required this.choice,
    this.unattended,
    this.expiresAt,
    this.hasExpiresAt = false,
  });

  final ActionPreferenceChoice choice;
  final bool? unattended;
  final String? expiresAt;
  final bool hasExpiresAt;

  static ApprovalDecisionPreference fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'choice', 'unattended', 'expiresAt'},
      context: 'approval_decision.preference',
    );
    final Object? rawUnattended = map['unattended'];
    if (rawUnattended != null && rawUnattended is! bool) {
      throw FormatException(
        'Invalid approval_decision.preference.unattended: $rawUnattended',
      );
    }
    final bool hasExpiresAt = map.containsKey('expiresAt');
    final Object? rawExpiresAt = map['expiresAt'];
    return ApprovalDecisionPreference(
      choice: ActionPreferenceChoice.parse(map['choice']),
      unattended: rawUnattended as bool?,
      expiresAt: rawExpiresAt == null
          ? null
          : _expectTimestamp(
              rawExpiresAt,
              'approval_decision.preference.expiresAt',
            ),
      hasExpiresAt: hasExpiresAt,
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'choice': choice.wireValue,
    if (unattended != null) 'unattended': unattended,
    if (hasExpiresAt || expiresAt != null) 'expiresAt': expiresAt,
  };
}

/// Answers a pending Approval exactly as it was shown, identified by [digest].
final class ClientApprovalDecisionMessage extends ClientMessage {
  const ClientApprovalDecisionMessage({
    required this.requestId,
    required this.approvalId,
    required this.decision,
    required this.digest,
    this.note,
    this.password,
    this.allowFromNowOn,
    this.preference,
  });

  final String requestId;
  final String approvalId;
  final ApprovalDecision decision;
  final String digest;
  final String? note;

  /// The answering Profile's password, needed to approve a destructive call.
  final String? password;

  /// Whether approving also grants the Profile's Standing Approval for the
  /// Tool, in the same step.
  final bool? allowFromNowOn;

  /// Individual action preference change applied atomically with this decision.
  final ApprovalDecisionPreference? preference;

  static ClientApprovalDecisionMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'type',
        'requestId',
        'approvalId',
        'decision',
        'digest',
        'note',
        'password',
        'allowFromNowOn',
        'preference',
      },
      context: 'approval_decision',
    );
    _expectLiteral(map['type'], 'approval_decision', 'approval_decision.type');
    final Object? rawPreference = map['preference'];
    return ClientApprovalDecisionMessage(
      requestId: _expectNonEmptyString(
        map['requestId'],
        'approval_decision.requestId',
      ),
      approvalId: _expectNonEmptyString(
        map['approvalId'],
        'approval_decision.approvalId',
      ),
      decision: ApprovalDecision.parse(map['decision']),
      digest: _expectDigest(map['digest'], 'approval_decision.digest'),
      note: _expectOptionalNote(map['note'], 'approval_decision.note'),
      password: _expectOptionalNonEmptyString(
        map['password'],
        'approval_decision.password',
      ),
      allowFromNowOn: switch (map['allowFromNowOn']) {
        null => null,
        final bool value => value,
        final Object? other => throw FormatException(
          'Invalid approval_decision.allowFromNowOn: $other',
        ),
      },
      preference: rawPreference == null
          ? null
          : ApprovalDecisionPreference.fromJsonObject(rawPreference),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'approval_decision',
      'requestId': requestId,
      'approvalId': approvalId,
      'decision': decision.wireValue,
      'digest': digest,
      if (note != null) 'note': note,
      if (password != null) 'password': password,
      if (allowFromNowOn != null) 'allowFromNowOn': allowFromNowOn,
      if (preference != null) 'preference': preference!.toJson(),
    };
  }
}

enum ApprovalRisk {
  write('write'),
  destructive('destructive');

  const ApprovalRisk(this.wireValue);
  final String wireValue;

  static ApprovalRisk parse(Object? value) {
    for (final ApprovalRisk risk in values) {
      if (risk.wireValue == value) return risk;
    }
    throw FormatException('Invalid approval risk level: $value');
  }
}

enum ApprovalStatus {
  pending('pending'),
  approved('approved'),
  rejected('rejected'),
  expired('expired'),

  /// The work that asked was stopped before anyone answered.
  cancelled('cancelled');

  const ApprovalStatus(this.wireValue);
  final String wireValue;

  static ApprovalStatus parse(Object? value) {
    for (final ApprovalStatus status in values) {
      if (status.wireValue == value) return status;
    }
    throw FormatException('Invalid approval status: $value');
  }
}

/// A parked Tool call waiting for, or answered by, an Approval.
class Approval {
  const Approval({
    required this.id,
    required this.agentName,
    required this.threadId,
    required this.tool,
    required this.toolLabel,
    required this.risk,
    required this.arguments,
    this.attachments = const <AttachmentRef>[],
    required this.digest,
    required this.status,
    required this.createdAt,
    required this.expiresAt,
    this.note,
    this.requestedBy,
    this.agentId,
    this.delegatedFrom,
    this.policy,
  });

  final String id;
  final String agentName;

  /// The requesting Agent, as the Agents list names it.
  final String? agentId;

  /// The Thread the call was made in.
  final String threadId;

  /// For a call a Subagent made while answering a delegated question: the
  /// Main Agent Thread that delegated it, where the Approval also belongs.
  final String? delegatedFrom;
  final String tool;
  final String toolLabel;
  final ApprovalRisk risk;

  /// The exact JSON arguments the call will run with.
  final Map<String, Object?> arguments;

  /// The Attachments the call refers to, shown on the card.
  final List<AttachmentRef> attachments;
  final String digest;
  final ApprovalStatus status;
  final String? note;
  final String createdAt;
  final String expiresAt;

  /// The Profile whose Agent asked, when an Owner rule sent the Approval to
  /// someone else. Such an Approval belongs in the inbox, not in a Thread.
  final String? requestedBy;

  /// Effective rule, scope and preference choices computed by the daemon.
  final ApprovalPolicy? policy;

  static Approval fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'id',
        'agentName',
        'agentId',
        'threadId',
        'delegatedFrom',
        'tool',
        'toolLabel',
        'risk',
        'arguments',
        'attachments',
        'digest',
        'status',
        'note',
        'createdAt',
        'expiresAt',
        'requestedBy',
        'policy',
      },
      context: 'Approval',
    );
    final Object? rawArguments = map['arguments'];
    if (rawArguments is! Map<String, Object?>) {
      throw const FormatException('Approval.arguments must be an object.');
    }
    final Object? rawPolicy = map['policy'];
    return Approval(
      id: _expectNonEmptyString(map['id'], 'Approval.id'),
      agentName: _expectNonEmptyString(map['agentName'], 'Approval.agentName'),
      agentId: map['agentId'] == null
          ? null
          : _expectAgentId(map['agentId'], 'Approval.agentId'),
      threadId: _expectNonEmptyString(map['threadId'], 'Approval.threadId'),
      delegatedFrom: _expectOptionalNonEmptyString(
        map['delegatedFrom'],
        'Approval.delegatedFrom',
      ),
      tool: _expectNonEmptyString(map['tool'], 'Approval.tool'),
      toolLabel: _expectNonEmptyString(map['toolLabel'], 'Approval.toolLabel'),
      risk: ApprovalRisk.parse(map['risk']),
      arguments: rawArguments,
      attachments: map['attachments'] == null
          ? const <AttachmentRef>[]
          : _expectAttachmentRefs(map['attachments'], 'Approval.attachments'),
      digest: _expectDigest(map['digest'], 'Approval.digest'),
      status: ApprovalStatus.parse(map['status']),
      note: _expectOptionalNote(map['note'], 'Approval.note'),
      createdAt: _expectTimestamp(map['createdAt'], 'Approval.createdAt'),
      expiresAt: _expectTimestamp(map['expiresAt'], 'Approval.expiresAt'),
      requestedBy: _expectOptionalNonEmptyString(
        map['requestedBy'],
        'Approval.requestedBy',
      ),
      policy: rawPolicy == null
          ? null
          : ApprovalPolicy.fromJsonObject(rawPolicy, 'Approval.policy'),
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'id': id,
      'agentName': agentName,
      if (agentId != null) 'agentId': agentId,
      'threadId': threadId,
      if (delegatedFrom != null) 'delegatedFrom': delegatedFrom,
      'tool': tool,
      'toolLabel': toolLabel,
      'risk': risk.wireValue,
      'arguments': arguments,
      if (attachments.isNotEmpty)
        'attachments': <Object?>[
          for (final AttachmentRef a in attachments) a.toJson(),
        ],
      'digest': digest,
      'status': status.wireValue,
      if (note != null) 'note': note,
      'createdAt': createdAt,
      'expiresAt': expiresAt,
      if (requestedBy != null) 'requestedBy': requestedBy,
      if (policy != null) 'policy': policy!.toJson(),
    };
  }
}

final RegExp _agentIdPattern = RegExp(r'^[a-z0-9][a-z0-9-]{0,63}$');

/// The Main Agent's suggestion to continue with one of the Profile's
/// Subagents, carrying a brief it wrote. Nothing is sent: the Profile may send
/// the brief, edited or not, in that Subagent's direct Thread.
class HandoffSuggestion {
  const HandoffSuggestion({required this.agentId, required this.brief});

  /// The Subagent, as the Agents list names it.
  final String agentId;
  final String brief;

  static HandoffSuggestion fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'agentId', 'brief'},
      context: context,
    );
    final String agentId = _expectNonEmptyString(
      map['agentId'],
      '$context.agentId',
    );
    if (!_agentIdPattern.hasMatch(agentId)) {
      throw FormatException('$context.agentId is not an Agent id: $agentId');
    }
    final String brief = _expectNonEmptyString(map['brief'], '$context.brief');
    if (brief.trim().isEmpty) {
      throw FormatException('$context.brief must not be blank.');
    }
    return HandoffSuggestion(agentId: agentId, brief: brief);
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{'agentId': agentId, 'brief': brief};
  }
}

/// One item an event brought, such as a calendar event or a to-do.
class TriggerEventItem {
  const TriggerEventItem({
    required this.id,
    required this.title,
    this.at,
    this.detail,
  });

  final String id;
  final String title;

  /// When the item starts or is due, as an ISO-8601 timestamp.
  final String? at;
  final String? detail;

  static TriggerEventItem fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'id', 'title', 'at', 'detail'},
      context: context,
    );
    final Object? title = map['title'];
    if (title is! String) {
      throw FormatException('$context.title must be a string.');
    }
    return TriggerEventItem(
      id: _expectNonEmptyString(map['id'], '$context.id'),
      title: title,
      at: _expectOptionalNonEmptyString(map['at'], '$context.at'),
      detail: map['detail'] as String?,
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'id': id,
    'title': title,
    if (at != null) 'at': at,
    if (detail != null) 'detail': detail,
  };
}

/// The event behind a run an event started, with every item it brought.
class TriggerRunEvent {
  const TriggerRunEvent({
    required this.name,
    required this.items,
    this.connectorName,
  });

  /// The event's name, such as "Event starts in 15 minutes".
  final String name;
  final String? connectorName;
  final List<TriggerEventItem> items;

  static TriggerRunEvent fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'name', 'connectorName', 'items'},
      context: context,
    );
    final Object? rawItems = map['items'];
    if (rawItems is! List<Object?>) {
      throw FormatException('$context.items must be a list.');
    }
    return TriggerRunEvent(
      name: _expectNonEmptyString(map['name'], '$context.name'),
      connectorName: _expectOptionalNonEmptyString(
        map['connectorName'],
        '$context.connectorName',
      ),
      items: <TriggerEventItem>[
        for (int i = 0; i < rawItems.length; i++)
          TriggerEventItem.fromJsonObject(rawItems[i], '$context.items[$i]'),
      ],
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'name': name,
    if (connectorName != null) 'connectorName': connectorName,
    'items': <Object?>[
      for (final TriggerEventItem item in items) item.toJson(),
    ],
  };
}

/// What a run card at the start of a run in a Trigger's Thread says: which
/// Trigger, when and why. Its status comes from the Trigger's runs list.
class TriggerRunCard {
  const TriggerRunCard({
    required this.triggerId,
    required this.runId,
    required this.triggerName,
    required this.reason,
    this.scheduledFor,
    this.event,
  });

  final String triggerId;
  final String runId;
  final String triggerName;

  /// `scheduled` when its time came due, `manual` for "Run now", `event`
  /// when a Connector event brought items.
  final String reason;

  /// The event and items an event run is about.
  final TriggerRunEvent? event;

  /// The due time a scheduled run was for, as an ISO-8601 timestamp.
  final String? scheduledFor;

  static TriggerRunCard fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'triggerId',
        'runId',
        'triggerName',
        'reason',
        'scheduledFor',
        'event',
      },
      context: context,
    );
    final String reason = _expectNonEmptyString(
      map['reason'],
      '$context.reason',
    );
    if (reason != 'scheduled' && reason != 'manual' && reason != 'event') {
      throw FormatException('$context.reason is not a run reason: $reason');
    }
    final String? scheduledFor = _expectOptionalNonEmptyString(
      map['scheduledFor'],
      '$context.scheduledFor',
    );
    if (scheduledFor != null && DateTime.tryParse(scheduledFor) == null) {
      throw FormatException(
        '$context.scheduledFor must be an ISO-8601 timestamp: $scheduledFor',
      );
    }
    return TriggerRunCard(
      triggerId: _expectNonEmptyString(map['triggerId'], '$context.triggerId'),
      runId: _expectNonEmptyString(map['runId'], '$context.runId'),
      triggerName: _expectNonEmptyString(
        map['triggerName'],
        '$context.triggerName',
      ),
      reason: reason,
      scheduledFor: scheduledFor,
      event: map['event'] == null
          ? null
          : TriggerRunEvent.fromJsonObject(map['event'], '$context.event'),
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'triggerId': triggerId,
    'runId': runId,
    'triggerName': triggerName,
    'reason': reason,
    if (scheduledFor != null) 'scheduledFor': scheduledFor,
    if (event != null) 'event': event!.toJson(),
  };
}

/// A finished Trigger run's card posted in the Profile's Main Agent Thread.
class TriggerResultCard {
  const TriggerResultCard({
    required this.triggerId,
    required this.runId,
    required this.triggerName,
    required this.threadId,
    required this.finishedAt,
    required this.status,
    required this.text,
  });

  final String triggerId;
  final String runId;
  final String triggerName;
  final String threadId;
  final String finishedAt;

  /// `done` or `failed`.
  final String status;
  final String text;

  static TriggerResultCard fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'triggerId',
        'runId',
        'triggerName',
        'threadId',
        'finishedAt',
        'status',
        'text',
      },
      context: context,
    );
    final String finishedAt = _expectNonEmptyString(
      map['finishedAt'],
      '$context.finishedAt',
    );
    if (DateTime.tryParse(finishedAt) == null) {
      throw FormatException(
        '$context.finishedAt must be an ISO-8601 timestamp: $finishedAt',
      );
    }
    final String status = _expectNonEmptyString(
      map['status'],
      '$context.status',
    );
    if (status != 'done' && status != 'failed') {
      throw FormatException('Unknown $context.status: $status');
    }
    return TriggerResultCard(
      triggerId: _expectNonEmptyString(map['triggerId'], '$context.triggerId'),
      runId: _expectNonEmptyString(map['runId'], '$context.runId'),
      triggerName: _expectNonEmptyString(
        map['triggerName'],
        '$context.triggerName',
      ),
      threadId: _expectNonEmptyString(map['threadId'], '$context.threadId'),
      finishedAt: finishedAt,
      status: status,
      text: map['text'] is String
          ? map['text']! as String
          : throw FormatException('$context.text must be a string'),
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'triggerId': triggerId,
    'runId': runId,
    'triggerName': triggerName,
    'threadId': threadId,
    'finishedAt': finishedAt,
    'status': status,
    'text': text,
  };
}

/// A due time that did not run, as a card in the Trigger's Thread: `missed`
/// (Alfred was off; Run now or Skip) or `skipped` (the previous run was still
/// going). Whether a missed card is still open is its run's status, from the
/// Trigger's runs list.
class TriggerNoteCard {
  const TriggerNoteCard({
    required this.kind,
    required this.triggerId,
    required this.runId,
    required this.triggerName,
    required this.scheduledFor,
    required this.text,
  });

  /// `missed` or `skipped`.
  final String kind;
  final String triggerId;
  final String runId;
  final String triggerName;

  /// The due time that did not run, as an ISO-8601 timestamp.
  final String scheduledFor;
  final String text;

  bool get missed => kind == 'missed';

  static TriggerNoteCard fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'kind',
        'triggerId',
        'runId',
        'triggerName',
        'scheduledFor',
        'text',
      },
      context: context,
    );
    final String kind = _expectNonEmptyString(map['kind'], '$context.kind');
    if (kind != 'missed' && kind != 'skipped') {
      throw FormatException('Unknown $context.kind: $kind');
    }
    final String scheduledFor = _expectNonEmptyString(
      map['scheduledFor'],
      '$context.scheduledFor',
    );
    if (DateTime.tryParse(scheduledFor) == null) {
      throw FormatException(
        '$context.scheduledFor must be an ISO-8601 timestamp: $scheduledFor',
      );
    }
    return TriggerNoteCard(
      kind: kind,
      triggerId: _expectNonEmptyString(map['triggerId'], '$context.triggerId'),
      runId: _expectNonEmptyString(map['runId'], '$context.runId'),
      triggerName: _expectNonEmptyString(
        map['triggerName'],
        '$context.triggerName',
      ),
      scheduledFor: scheduledFor,
      text: _expectNonEmptyString(map['text'], '$context.text'),
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'kind': kind,
    'triggerId': triggerId,
    'runId': runId,
    'triggerName': triggerName,
    'scheduledFor': scheduledFor,
    'text': text,
  };
}

class ThreadMessage {
  const ThreadMessage({
    required this.id,
    required this.role,
    required this.text,
    required this.status,
    required this.createdAt,
    this.requestId,
    this.handoff,
    this.surface,
    this.triggerRun,
    this.triggerCard,
    this.triggerNote,
    this.attachments = const <AttachmentRef>[],
  });

  final String id;
  final ThreadMessageRole role;
  final String text;
  final ThreadMessageStatus status;
  final String? requestId;

  /// Set on an Agent item that is a Handoff suggestion rather than a reply.
  final HandoffSuggestion? handoff;

  /// Set on an Agent item carrying an interactive A2UI Surface.
  final Map<String, Object?>? surface;

  /// Set on the item that starts a Trigger run: the run card.
  final TriggerRunCard? triggerRun;

  /// Set on a finished Trigger run's card posted in the Main Agent Thread.
  final TriggerResultCard? triggerCard;

  /// Set on a missed or skipped due time's card in a Trigger's Thread.
  final TriggerNoteCard? triggerNote;

  /// Photos and files sent with the message.
  final List<AttachmentRef> attachments;
  final String createdAt;

  static ThreadMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'id',
        'role',
        'text',
        'status',
        'requestId',
        'handoff',
        'surface',
        'triggerRun',
        'triggerCard',
        'triggerNote',
        'attachments',
        'createdAt',
      },
      context: 'ThreadMessage',
    );
    final Object? rawText = map['text'];
    if (rawText is! String) {
      throw const FormatException('ThreadMessage.text must be a string.');
    }
    final String createdAt = _expectNonEmptyString(
      map['createdAt'],
      'ThreadMessage.createdAt',
    );
    if (DateTime.tryParse(createdAt) == null) {
      throw FormatException(
        'ThreadMessage.createdAt must be an ISO-8601 timestamp: $createdAt',
      );
    }
    return ThreadMessage(
      id: _expectNonEmptyString(map['id'], 'ThreadMessage.id'),
      role: ThreadMessageRole.parse(map['role']),
      text: rawText,
      status: ThreadMessageStatus.parse(map['status']),
      requestId: _expectOptionalNonEmptyString(
        map['requestId'],
        'ThreadMessage.requestId',
      ),
      handoff: map['handoff'] == null
          ? null
          : HandoffSuggestion.fromJsonObject(
              map['handoff'],
              'ThreadMessage.handoff',
            ),
      surface: map['surface'] == null
          ? null
          : _expectObject(map['surface'], 'ThreadMessage.surface'),
      triggerRun: map['triggerRun'] == null
          ? null
          : TriggerRunCard.fromJsonObject(
              map['triggerRun'],
              'ThreadMessage.triggerRun',
            ),
      triggerCard: map['triggerCard'] == null
          ? null
          : TriggerResultCard.fromJsonObject(
              map['triggerCard'],
              'ThreadMessage.triggerCard',
            ),
      triggerNote: map['triggerNote'] == null
          ? null
          : TriggerNoteCard.fromJsonObject(
              map['triggerNote'],
              'ThreadMessage.triggerNote',
            ),
      attachments: map['attachments'] == null
          ? const <AttachmentRef>[]
          : _expectAttachmentRefs(
              map['attachments'],
              'ThreadMessage.attachments',
            ),
      createdAt: createdAt,
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'id': id,
      'role': role.wireValue,
      'text': text,
      'status': status.wireValue,
      if (requestId != null) 'requestId': requestId,
      if (handoff != null) 'handoff': handoff!.toJson(),
      if (surface != null) 'surface': surface,
      if (triggerRun != null) 'triggerRun': triggerRun!.toJson(),
      if (triggerNote != null) 'triggerNote': triggerNote!.toJson(),
      if (attachments.isNotEmpty)
        'attachments': <Object?>[
          for (final AttachmentRef attachment in attachments)
            attachment.toJson(),
        ],
      'createdAt': createdAt,
    };
  }
}

/// Where the Profile stopped listening to a spoken reply: they interrupted
/// Alfred after sentence [afterSentence] (-1 when none finished) of the reply
/// to [requestId]. The Thread shows an Interrupted marker at [offset], a
/// character offset into the reply: the texts of the Agent messages answering
/// that turn, each trimmed, joined with a blank line.
class Interruption {
  const Interruption({
    required this.requestId,
    required this.afterSentence,
    required this.offset,
    this.partial = false,
    this.uncertain = false,
  });

  final String requestId;
  final int afterSentence;
  final int offset;
  final bool partial;
  final bool uncertain;

  static Interruption fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'requestId',
        'afterSentence',
        'offset',
        'partial',
        'uncertain',
      },
      context: context,
    );
    final Object? after = map['afterSentence'];
    if (after is! int || after < -1) {
      throw FormatException('$context.afterSentence must be an integer >= -1.');
    }
    return Interruption(
      requestId: _expectNonEmptyString(map['requestId'], '$context.requestId'),
      afterSentence: after,
      offset: _expectNonNegativeInt(map['offset'], '$context.offset'),
      partial: _expectOptionalBool(map['partial'], '$context.partial') ?? false,
      uncertain:
          _expectOptionalBool(map['uncertain'], '$context.uncertain') ?? false,
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'requestId': requestId,
      'afterSentence': afterSentence,
      'offset': offset,
      if (partial) 'partial': true,
      if (uncertain) 'uncertain': true,
    };
  }
}

/// An Owner message the daemon admitted but the Agent has not picked up yet,
/// for example while its turn waits for an Approval. It becomes a normal
/// Owner message with the same [requestId] once the Agent picks it up.
class QueuedMessage {
  const QueuedMessage({
    required this.id,
    required this.requestId,
    required this.text,
    this.attachments = const <AttachmentRef>[],
  });

  final String id;
  final String requestId;
  final String text;
  final List<AttachmentRef> attachments;

  static QueuedMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'id', 'requestId', 'text', 'attachments'},
      context: 'QueuedMessage',
    );
    final Object? rawText = map['text'];
    if (rawText is! String) {
      throw const FormatException('QueuedMessage.text must be a string.');
    }
    return QueuedMessage(
      id: _expectNonEmptyString(map['id'], 'QueuedMessage.id'),
      requestId: _expectNonEmptyString(
        map['requestId'],
        'QueuedMessage.requestId',
      ),
      text: rawText,
      attachments: map['attachments'] == null
          ? const <AttachmentRef>[]
          : _expectAttachmentRefs(
              map['attachments'],
              'QueuedMessage.attachments',
            ),
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'id': id,
      'requestId': requestId,
      'text': text,
      if (attachments.isNotEmpty)
        'attachments': <Object?>[
          for (final AttachmentRef attachment in attachments)
            attachment.toJson(),
        ],
    };
  }
}

List<QueuedMessage> _expectQueuedMessages(Object? value, String field) {
  if (value is! List<Object?>) {
    throw FormatException('$field must be a list.');
  }
  return List<QueuedMessage>.unmodifiable(
    value.map(QueuedMessage.fromJsonObject),
  );
}

/// The Subagent a Delegation asks, and its delegated Thread answering.
class ActivityDelegation {
  const ActivityDelegation({required this.agentId, required this.threadId});

  /// The Subagent, as the Agents list names it.
  final String agentId;
  final String threadId;

  static ActivityDelegation fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'agentId', 'threadId'},
      context: context,
    );
    return ActivityDelegation(
      agentId: _expectAgentId(map['agentId'], '$context.agentId'),
      threadId: _expectNonEmptyString(map['threadId'], '$context.threadId'),
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{'agentId': agentId, 'threadId': threadId};
  }
}

/// What an Agent is doing right now in a Thread, for a live status line.
class AgentActivity {
  const AgentActivity({
    required this.agentId,
    required this.label,
    this.delegation,
  });

  /// The acting Agent, as the Agents list names it.
  final String agentId;

  /// A short action label such as "Thinking…".
  final String label;

  /// During a Delegation: the Subagent asked and its delegated Thread.
  final ActivityDelegation? delegation;

  static AgentActivity fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'agentId', 'label', 'delegation'},
      context: context,
    );
    return AgentActivity(
      agentId: _expectAgentId(map['agentId'], '$context.agentId'),
      label: _expectNonEmptyString(map['label'], '$context.label'),
      delegation: map['delegation'] == null
          ? null
          : ActivityDelegation.fromJsonObject(
              map['delegation'],
              '$context.delegation',
            ),
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'agentId': agentId,
      'label': label,
      if (delegation != null) 'delegation': delegation!.toJson(),
    };
  }
}

String _expectAgentId(Object? value, String context) {
  final String agentId = _expectNonEmptyString(value, context);
  if (!_agentIdPattern.hasMatch(agentId)) {
    throw FormatException('$context is not an Agent id: $agentId');
  }
  return agentId;
}

/// A one-time Follow-up scheduled by an Agent in a Thread.
class FollowUp {
  const FollowUp({
    required this.id,
    required this.threadId,
    required this.agentId,
    required this.dueAt,
    required this.note,
    required this.createdAt,
  });

  final String id;
  final String threadId;
  final String agentId;
  final String dueAt;
  final String note;
  final String createdAt;

  static FollowUp fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'id',
        'threadId',
        'agentId',
        'dueAt',
        'note',
        'createdAt',
      },
      context: context,
    );
    final String dueAt = _expectNonEmptyString(map['dueAt'], '$context.dueAt');
    if (DateTime.tryParse(dueAt) == null) {
      throw FormatException(
        '$context.dueAt must be an ISO-8601 timestamp: $dueAt',
      );
    }
    final String createdAt = _expectNonEmptyString(
      map['createdAt'],
      '$context.createdAt',
    );
    if (DateTime.tryParse(createdAt) == null) {
      throw FormatException(
        '$context.createdAt must be an ISO-8601 timestamp: $createdAt',
      );
    }
    return FollowUp(
      id: _expectNonEmptyString(map['id'], '$context.id'),
      threadId: _expectNonEmptyString(map['threadId'], '$context.threadId'),
      agentId: _expectAgentId(map['agentId'], '$context.agentId'),
      dueAt: dueAt,
      note: _expectNonEmptyString(map['note'], '$context.note'),
      createdAt: createdAt,
    );
  }

  Map<String, Object?> toJson() => <String, Object?>{
    'id': id,
    'threadId': threadId,
    'agentId': agentId,
    'dueAt': dueAt,
    'note': note,
    'createdAt': createdAt,
  };
}

/// A gated call a restart cut off after it started: whether its change
/// happened is unknown, and the same call asks again before it runs.
class UncertainCall {
  const UncertainCall({
    required this.tool,
    required this.toolLabel,
    required this.since,
  });

  final String tool;
  final String toolLabel;

  /// When the call was cut off, ISO 8601.
  final String since;

  Map<String, Object?> toJson() => <String, Object?>{
    'tool': tool,
    'toolLabel': toolLabel,
    'since': since,
  };

  static UncertainCall fromJsonObject(Object? decoded, String context) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'tool', 'toolLabel', 'since'},
      context: context,
    );
    return UncertainCall(
      tool: _expectNonEmptyString(map['tool'], '$context.tool'),
      toolLabel: _expectNonEmptyString(map['toolLabel'], '$context.toolLabel'),
      since: _expectNonEmptyString(map['since'], '$context.since'),
    );
  }
}

class ThreadSnapshot {
  const ThreadSnapshot({
    required this.id,
    required this.agentName,
    required this.status,
    required this.messages,
    this.approvals,
    this.queued,
    this.agentId,
    this.kind,
    this.delegatedFrom,
    this.activity,
    this.interruptions,
    this.followUps,
    this.uncertainCalls,
  });

  final String id;
  final String agentName;

  /// Where the Profile stopped listening to spoken replies, oldest first;
  /// null when never.
  final List<Interruption>? interruptions;

  /// What the Agent is doing right now; null while it is not working.
  final AgentActivity? activity;

  /// For a delegated Thread: the Main Agent Thread whose questions it holds.
  final String? delegatedFrom;

  /// The Agent this Thread belongs to, as the Agents list names it.
  final String? agentId;

  /// What the Thread is; null from a daemon that does not say.
  final ThreadKind? kind;
  final ThreadStatus status;
  final List<ThreadMessage> messages;

  /// Approvals this Thread is waiting for; null when the daemon sent none.
  final List<Approval>? approvals;

  /// Owner messages waiting for the Agent, oldest first; null when none.
  final List<QueuedMessage>? queued;

  /// Pending Follow-ups scheduled in this Thread, soonest first.
  final List<FollowUp>? followUps;

  /// Calls in this Thread whose outcome a restart left unknown, oldest first.
  final List<UncertainCall>? uncertainCalls;

  static ThreadSnapshot fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'id',
        'agentName',
        'agentId',
        'kind',
        'delegatedFrom',
        'status',
        'messages',
        'approvals',
        'queued',
        'activity',
        'interruptions',
        'followUps',
        'uncertainCalls',
      },
      context: 'ThreadSnapshot',
    );
    final Object? rawMessages = map['messages'];
    if (rawMessages is! List<Object?>) {
      throw const FormatException('ThreadSnapshot.messages must be a list.');
    }
    final Object? rawApprovals = map['approvals'];
    if (rawApprovals != null && rawApprovals is! List<Object?>) {
      throw const FormatException('ThreadSnapshot.approvals must be a list.');
    }
    final Object? rawQueued = map['queued'];
    final Object? rawInterruptions = map['interruptions'];
    if (rawInterruptions != null && rawInterruptions is! List<Object?>) {
      throw const FormatException(
        'ThreadSnapshot.interruptions must be a list.',
      );
    }
    final Object? rawFollowUps = map['followUps'];
    if (rawFollowUps != null && rawFollowUps is! List<Object?>) {
      throw const FormatException('ThreadSnapshot.followUps must be a list.');
    }
    final Object? rawUncertain = map['uncertainCalls'];
    if (rawUncertain != null && rawUncertain is! List<Object?>) {
      throw const FormatException(
        'ThreadSnapshot.uncertainCalls must be a list.',
      );
    }
    return ThreadSnapshot(
      uncertainCalls: (rawUncertain as List<Object?>?)
          ?.map(
            (Object? item) => UncertainCall.fromJsonObject(
              item,
              'ThreadSnapshot.uncertainCalls',
            ),
          )
          .toList(growable: false),
      followUps: (rawFollowUps as List<Object?>?)
          ?.map(
            (Object? item) =>
                FollowUp.fromJsonObject(item, 'ThreadSnapshot.followUps'),
          )
          .toList(growable: false),
      interruptions: (rawInterruptions as List<Object?>?)
          ?.map(
            (Object? item) => Interruption.fromJsonObject(
              item,
              'ThreadSnapshot.interruptions',
            ),
          )
          .toList(growable: false),
      queued: rawQueued == null
          ? null
          : _expectQueuedMessages(rawQueued, 'ThreadSnapshot.queued'),
      approvals: (rawApprovals as List<Object?>?)
          ?.map(Approval.fromJsonObject)
          .toList(growable: false),
      id: _expectNonEmptyString(map['id'], 'ThreadSnapshot.id'),
      agentName: _expectNonEmptyString(
        map['agentName'],
        'ThreadSnapshot.agentName',
      ),
      agentId: map['agentId'] == null
          ? null
          : _expectAgentId(map['agentId'], 'ThreadSnapshot.agentId'),
      kind: map['kind'] == null ? null : ThreadKind.parse(map['kind']),
      delegatedFrom: _expectOptionalNonEmptyString(
        map['delegatedFrom'],
        'ThreadSnapshot.delegatedFrom',
      ),
      activity: map['activity'] == null
          ? null
          : AgentActivity.fromJsonObject(
              map['activity'],
              'ThreadSnapshot.activity',
            ),
      status: ThreadStatus.parse(map['status']),
      messages: rawMessages
          .map(ThreadMessage.fromJsonObject)
          .toList(growable: false),
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'id': id,
      'agentName': agentName,
      if (agentId != null) 'agentId': agentId,
      if (kind != null) 'kind': kind!.wireValue,
      if (delegatedFrom != null) 'delegatedFrom': delegatedFrom,
      'status': status.wireValue,
      'messages': messages
          .map((ThreadMessage message) => message.toJson())
          .toList(growable: false),
      if (approvals != null)
        'approvals': approvals!
            .map((Approval approval) => approval.toJson())
            .toList(growable: false),
      if (queued != null)
        'queued': queued!
            .map((QueuedMessage message) => message.toJson())
            .toList(growable: false),
      if (activity != null) 'activity': activity!.toJson(),
      if (interruptions != null)
        'interruptions': interruptions!
            .map((Interruption interruption) => interruption.toJson())
            .toList(growable: false),
      if (uncertainCalls != null)
        'uncertainCalls': uncertainCalls!
            .map((UncertainCall call) => call.toJson())
            .toList(growable: false),
    };
  }
}

sealed class DeltaEvent {
  const DeltaEvent();

  Map<String, Object?> toJson();

  static DeltaEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectObject(decoded, 'DeltaEvent');
    final Object? kind = map['kind'];
    return switch (kind) {
      'turn_start' => DeltaTurnStartEvent.fromJsonObject(map),
      'text_delta' => DeltaTextDeltaEvent.fromJsonObject(map),
      'turn_finish' => DeltaTurnFinishEvent.fromJsonObject(map),
      'turn_error' => DeltaTurnErrorEvent.fromJsonObject(map),
      'approval' => DeltaApprovalEvent.fromJsonObject(map),
      'queued' => DeltaQueuedEvent.fromJsonObject(map),
      'handoff' => DeltaHandoffEvent.fromJsonObject(map),
      'surface' => DeltaSurfaceEvent.fromJsonObject(map),
      'surface_update' => DeltaSurfaceUpdateEvent.fromJsonObject(map),
      'trigger_card' => DeltaTriggerCardEvent.fromJsonObject(map),
      'trigger_note' => DeltaTriggerNoteEvent.fromJsonObject(map),
      'activity' => DeltaActivityEvent.fromJsonObject(map),
      'interrupted' => DeltaInterruptedEvent.fromJsonObject(map),
      'follow_ups' => DeltaFollowUpsEvent.fromJsonObject(map),
      _ => throw FormatException('Unknown delta event kind: $kind'),
    };
  }
}

final class DeltaTurnStartEvent extends DeltaEvent {
  const DeltaTurnStartEvent({
    required this.messageId,
    required this.role,
    required this.createdAt,
    this.text,
    this.requestId,
    this.triggerRun,
    this.attachments = const <AttachmentRef>[],
  });

  final String messageId;
  final ThreadMessageRole role;
  final String? text;
  final String? requestId;

  /// Set when this item starts a Trigger run: the run card.
  final TriggerRunCard? triggerRun;
  final List<AttachmentRef> attachments;
  final String createdAt;

  static DeltaTurnStartEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'kind',
        'messageId',
        'role',
        'text',
        'requestId',
        'triggerRun',
        'attachments',
        'createdAt',
      },
      context: 'delta.event(turn_start)',
    );
    _expectLiteral(map['kind'], 'turn_start', 'delta.event.kind');
    final Object? rawText = map['text'];
    if (rawText != null && rawText is! String) {
      throw const FormatException('delta.event.text must be a string.');
    }
    final String createdAt = _expectNonEmptyString(
      map['createdAt'],
      'delta.event.createdAt',
    );
    if (DateTime.tryParse(createdAt) == null) {
      throw FormatException(
        'delta.event.createdAt must be an ISO-8601 timestamp: $createdAt',
      );
    }
    return DeltaTurnStartEvent(
      messageId: _expectNonEmptyString(
        map['messageId'],
        'delta.event.messageId',
      ),
      role: ThreadMessageRole.parse(map['role']),
      text: rawText as String?,
      requestId: _expectOptionalNonEmptyString(
        map['requestId'],
        'delta.event.requestId',
      ),
      triggerRun: map['triggerRun'] == null
          ? null
          : TriggerRunCard.fromJsonObject(
              map['triggerRun'],
              'delta.event.triggerRun',
            ),
      attachments: map['attachments'] == null
          ? const <AttachmentRef>[]
          : _expectAttachmentRefs(
              map['attachments'],
              'delta.event.attachments',
            ),
      createdAt: createdAt,
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'turn_start',
      'messageId': messageId,
      'role': role.wireValue,
      if (text != null) 'text': text,
      if (requestId != null) 'requestId': requestId,
      if (triggerRun != null) 'triggerRun': triggerRun!.toJson(),
      if (attachments.isNotEmpty)
        'attachments': <Object?>[
          for (final AttachmentRef attachment in attachments)
            attachment.toJson(),
        ],
      'createdAt': createdAt,
    };
  }
}

final class DeltaTextDeltaEvent extends DeltaEvent {
  const DeltaTextDeltaEvent({required this.messageId, required this.delta});

  final String messageId;
  final String delta;

  static DeltaTextDeltaEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'messageId', 'delta'},
      context: 'delta.event(text_delta)',
    );
    _expectLiteral(map['kind'], 'text_delta', 'delta.event.kind');
    return DeltaTextDeltaEvent(
      messageId: _expectNonEmptyString(
        map['messageId'],
        'delta.event.messageId',
      ),
      delta: _expectNonEmptyString(map['delta'], 'delta.event.delta'),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'text_delta',
      'messageId': messageId,
      'delta': delta,
    };
  }
}

final class DeltaTurnFinishEvent extends DeltaEvent {
  const DeltaTurnFinishEvent({
    required this.messageId,
    this.status = ThreadMessageStatus.complete,
  });

  final String messageId;
  final ThreadMessageStatus status;

  static DeltaTurnFinishEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'messageId', 'status'},
      context: 'delta.event(turn_finish)',
    );
    _expectLiteral(map['kind'], 'turn_finish', 'delta.event.kind');
    _expectLiteral(map['status'], 'complete', 'delta.event.status');
    return DeltaTurnFinishEvent(
      messageId: _expectNonEmptyString(
        map['messageId'],
        'delta.event.messageId',
      ),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'turn_finish',
      'messageId': messageId,
      'status': status.wireValue,
    };
  }
}

final class DeltaTurnErrorEvent extends DeltaEvent {
  const DeltaTurnErrorEvent({
    required this.messageId,
    required this.status,
    required this.message,
  });

  final String messageId;
  final ThreadMessageStatus status;
  final String message;

  static DeltaTurnErrorEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'messageId', 'status', 'message'},
      context: 'delta.event(turn_error)',
    );
    _expectLiteral(map['kind'], 'turn_error', 'delta.event.kind');
    final ThreadMessageStatus status = ThreadMessageStatus.parse(map['status']);
    if (status != ThreadMessageStatus.error &&
        status != ThreadMessageStatus.interrupted) {
      throw FormatException(
        'delta.event.status must be "error" or "interrupted": ${status.wireValue}',
      );
    }
    return DeltaTurnErrorEvent(
      messageId: _expectNonEmptyString(
        map['messageId'],
        'delta.event.messageId',
      ),
      status: status,
      message: _expectNonEmptyString(map['message'], 'delta.event.message'),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'turn_error',
      'messageId': messageId,
      'status': status.wireValue,
      'message': message,
    };
  }
}

/// An Approval was created or changed status.
final class DeltaApprovalEvent extends DeltaEvent {
  const DeltaApprovalEvent({required this.approval});

  final Approval approval;

  static DeltaApprovalEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'approval'},
      context: 'delta.approval',
    );
    _expectLiteral(map['kind'], 'approval', 'delta.approval.kind');
    return DeltaApprovalEvent(
      approval: Approval.fromJsonObject(map['approval']),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{'kind': 'approval', 'approval': approval.toJson()};
  }
}

/// The Thread's queued Owner messages changed; [messages] replaces the list.
final class DeltaQueuedEvent extends DeltaEvent {
  const DeltaQueuedEvent({required this.messages});

  final List<QueuedMessage> messages;

  static DeltaQueuedEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'messages'},
      context: 'delta.queued',
    );
    _expectLiteral(map['kind'], 'queued', 'delta.queued.kind');
    return DeltaQueuedEvent(
      messages: _expectQueuedMessages(map['messages'], 'delta.queued.messages'),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'queued',
      'messages': messages
          .map((QueuedMessage message) => message.toJson())
          .toList(growable: false),
    };
  }
}

/// The Agent suggested a Handoff: a complete Agent item carrying it joins the
/// Thread.
final class DeltaHandoffEvent extends DeltaEvent {
  const DeltaHandoffEvent({
    required this.messageId,
    required this.handoff,
    required this.createdAt,
  });

  final String messageId;
  final HandoffSuggestion handoff;
  final String createdAt;

  static DeltaHandoffEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'messageId', 'handoff', 'createdAt'},
      context: 'delta.handoff',
    );
    _expectLiteral(map['kind'], 'handoff', 'delta.handoff.kind');
    final String createdAt = _expectNonEmptyString(
      map['createdAt'],
      'delta.handoff.createdAt',
    );
    if (DateTime.tryParse(createdAt) == null) {
      throw FormatException(
        'delta.handoff.createdAt must be an ISO-8601 timestamp: $createdAt',
      );
    }
    return DeltaHandoffEvent(
      messageId: _expectNonEmptyString(
        map['messageId'],
        'delta.handoff.messageId',
      ),
      handoff: HandoffSuggestion.fromJsonObject(
        map['handoff'],
        'delta.handoff.handoff',
      ),
      createdAt: createdAt,
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'handoff',
      'messageId': messageId,
      'handoff': handoff.toJson(),
      'createdAt': createdAt,
    };
  }
}

/// The Agent rendered a general A2UI Surface: a complete Agent item joins the Thread.
final class DeltaSurfaceEvent extends DeltaEvent {
  const DeltaSurfaceEvent({
    required this.messageId,
    required this.surface,
    required this.createdAt,
  });

  final String messageId;
  final Map<String, Object?> surface;
  final String createdAt;

  static DeltaSurfaceEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'messageId', 'surface', 'createdAt'},
      context: 'delta.surface',
    );
    _expectLiteral(map['kind'], 'surface', 'delta.surface.kind');
    final String createdAt = _expectNonEmptyString(
      map['createdAt'],
      'delta.surface.createdAt',
    );
    if (DateTime.tryParse(createdAt) == null) {
      throw FormatException(
        'delta.surface.createdAt must be an ISO-8601 timestamp: $createdAt',
      );
    }
    return DeltaSurfaceEvent(
      messageId: _expectNonEmptyString(
        map['messageId'],
        'delta.surface.messageId',
      ),
      surface: _expectObject(map['surface'], 'delta.surface.surface'),
      createdAt: createdAt,
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'surface',
      'messageId': messageId,
      'surface': surface,
      'createdAt': createdAt,
    };
  }
}

/// An existing A2UI Surface was updated in-place in the Thread.
final class DeltaSurfaceUpdateEvent extends DeltaEvent {
  const DeltaSurfaceUpdateEvent({
    required this.surface,
    required this.updatedAt,
  });

  final Map<String, Object?> surface;
  final String updatedAt;

  static DeltaSurfaceUpdateEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'surface', 'updatedAt'},
      context: 'delta.surface_update',
    );
    _expectLiteral(map['kind'], 'surface_update', 'delta.surface_update.kind');
    final String updatedAt = _expectNonEmptyString(
      map['updatedAt'],
      'delta.surface_update.updatedAt',
    );
    if (DateTime.tryParse(updatedAt) == null) {
      throw FormatException(
        'delta.surface_update.updatedAt must be an ISO-8601 timestamp: $updatedAt',
      );
    }
    return DeltaSurfaceUpdateEvent(
      surface: _expectObject(map['surface'], 'delta.surface_update.surface'),
      updatedAt: updatedAt,
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'surface_update',
      'surface': surface,
      'updatedAt': updatedAt,
    };
  }
}

/// A finished Trigger run's card posted in the Profile's Main Agent Thread.
final class DeltaTriggerCardEvent extends DeltaEvent {
  const DeltaTriggerCardEvent({
    required this.messageId,
    required this.triggerCard,
    required this.createdAt,
  });

  final String messageId;
  final TriggerResultCard triggerCard;
  final String createdAt;

  static DeltaTriggerCardEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'kind',
        'messageId',
        'triggerCard',
        'createdAt',
      },
      context: 'delta.trigger_card',
    );
    final String createdAt = _expectNonEmptyString(
      map['createdAt'],
      'delta.trigger_card.createdAt',
    );
    if (DateTime.tryParse(createdAt) == null) {
      throw FormatException(
        'delta.trigger_card.createdAt must be an ISO-8601 timestamp: $createdAt',
      );
    }
    return DeltaTriggerCardEvent(
      messageId: _expectNonEmptyString(
        map['messageId'],
        'delta.trigger_card.messageId',
      ),
      triggerCard: TriggerResultCard.fromJsonObject(
        map['triggerCard'],
        'delta.trigger_card.triggerCard',
      ),
      createdAt: createdAt,
    );
  }

  @override
  Map<String, Object?> toJson() => <String, Object?>{
    'kind': 'trigger_card',
    'messageId': messageId,
    'triggerCard': triggerCard.toJson(),
    'createdAt': createdAt,
  };
}

/// A due time that did not run: its card joins the Trigger's Thread.
final class DeltaTriggerNoteEvent extends DeltaEvent {
  const DeltaTriggerNoteEvent({
    required this.messageId,
    required this.triggerNote,
    required this.createdAt,
  });

  final String messageId;
  final TriggerNoteCard triggerNote;
  final String createdAt;

  static DeltaTriggerNoteEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'kind',
        'messageId',
        'triggerNote',
        'createdAt',
      },
      context: 'delta.trigger_note',
    );
    final String createdAt = _expectNonEmptyString(
      map['createdAt'],
      'delta.trigger_note.createdAt',
    );
    if (DateTime.tryParse(createdAt) == null) {
      throw FormatException(
        'delta.trigger_note.createdAt must be an ISO-8601 timestamp: $createdAt',
      );
    }
    return DeltaTriggerNoteEvent(
      messageId: _expectNonEmptyString(
        map['messageId'],
        'delta.trigger_note.messageId',
      ),
      triggerNote: TriggerNoteCard.fromJsonObject(
        map['triggerNote'],
        'delta.trigger_note.triggerNote',
      ),
      createdAt: createdAt,
    );
  }

  @override
  Map<String, Object?> toJson() => <String, Object?>{
    'kind': 'trigger_note',
    'messageId': messageId,
    'triggerNote': triggerNote.toJson(),
    'createdAt': createdAt,
  };
}

/// The Agent's activity changed; a null [activity] means it stopped working.
final class DeltaActivityEvent extends DeltaEvent {
  const DeltaActivityEvent({this.activity});

  final AgentActivity? activity;

  static DeltaActivityEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'activity'},
      context: 'delta.activity',
    );
    _expectLiteral(map['kind'], 'activity', 'delta.activity.kind');
    return DeltaActivityEvent(
      activity: map['activity'] == null
          ? null
          : AgentActivity.fromJsonObject(
              map['activity'],
              'delta.activity.activity',
            ),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'activity',
      if (activity != null) 'activity': activity!.toJson(),
    };
  }
}

/// The Profile interrupted a spoken reply: the Thread shows an Interrupted
/// marker there.
final class DeltaInterruptedEvent extends DeltaEvent {
  const DeltaInterruptedEvent({required this.interruption});

  final Interruption interruption;

  static DeltaInterruptedEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'interruption'},
      context: 'delta.interrupted',
    );
    _expectLiteral(map['kind'], 'interrupted', 'delta.interrupted.kind');
    return DeltaInterruptedEvent(
      interruption: Interruption.fromJsonObject(
        map['interruption'],
        'delta.interrupted.interruption',
      ),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'kind': 'interrupted',
      'interruption': interruption.toJson(),
    };
  }
}

/// Pending Follow-ups in this Thread changed (scheduled, ran, or cancelled).
final class DeltaFollowUpsEvent extends DeltaEvent {
  const DeltaFollowUpsEvent({required this.followUps});

  final List<FollowUp> followUps;

  static DeltaFollowUpsEvent fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'kind', 'followUps'},
      context: 'delta.follow_ups',
    );
    final Object? raw = map['followUps'];
    if (raw is! List<Object?>) {
      throw const FormatException('delta.follow_ups.followUps must be a list.');
    }
    return DeltaFollowUpsEvent(
      followUps: raw
          .map(
            (Object? item) =>
                FollowUp.fromJsonObject(item, 'delta.follow_ups.followUps'),
          )
          .toList(growable: false),
    );
  }

  @override
  Map<String, Object?> toJson() => <String, Object?>{
    'kind': 'follow_ups',
    'followUps': followUps
        .map((FollowUp f) => f.toJson())
        .toList(growable: false),
  };
}

sealed class DaemonMessage {
  const DaemonMessage();

  Map<String, Object?> toJson();

  static DaemonMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectObject(decoded, 'DaemonMessage');
    final Object? type = map['type'];
    return switch (type) {
      'snapshot' => DaemonSnapshotMessage.fromJsonObject(map),
      'delta' => DaemonDeltaMessage.fromJsonObject(map),
      'ack' => DaemonAckMessage.fromJsonObject(map),
      'error' => DaemonErrorMessage.fromJsonObject(map),
      'rules_changed' => DaemonRulesChangedMessage.fromJsonObject(map),
      'theme_changed' => DaemonThemeChangedMessage.fromJsonObject(map),
      _ => throw FormatException('Unknown daemon message type: $type'),
    };
  }
}

final class DaemonDeltaMessage extends DaemonMessage {
  const DaemonDeltaMessage({
    required this.protocolVersion,
    required this.threadId,
    required this.seq,
    required this.event,
  });

  final int protocolVersion;
  final String threadId;
  final int seq;
  final DeltaEvent event;

  static DaemonDeltaMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'type',
        'protocolVersion',
        'threadId',
        'seq',
        'event',
      },
      context: 'delta',
    );
    _expectLiteral(map['type'], 'delta', 'delta.type');
    return DaemonDeltaMessage(
      protocolVersion: _expectPositiveInt(
        map['protocolVersion'],
        'delta.protocolVersion',
      ),
      threadId: _expectNonEmptyString(map['threadId'], 'delta.threadId'),
      seq: _expectPositiveInt(map['seq'], 'delta.seq'),
      event: DeltaEvent.fromJsonObject(map['event']),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'delta',
      'protocolVersion': protocolVersion,
      'threadId': threadId,
      'seq': seq,
      'event': event.toJson(),
    };
  }
}

final class DaemonSnapshotMessage extends DaemonMessage {
  const DaemonSnapshotMessage({
    required this.protocolVersion,
    required this.seq,
    required this.thread,
  });

  final int protocolVersion;
  final int seq;
  final ThreadSnapshot thread;

  static DaemonSnapshotMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'type', 'protocolVersion', 'seq', 'thread'},
      context: 'snapshot',
    );
    _expectLiteral(map['type'], 'snapshot', 'snapshot.type');
    return DaemonSnapshotMessage(
      protocolVersion: _expectPositiveInt(
        map['protocolVersion'],
        'snapshot.protocolVersion',
      ),
      seq: _expectNonNegativeInt(map['seq'], 'snapshot.seq'),
      thread: ThreadSnapshot.fromJsonObject(map['thread']),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'snapshot',
      'protocolVersion': protocolVersion,
      'seq': seq,
      'thread': thread.toJson(),
    };
  }
}

final class DaemonAckMessage extends DaemonMessage {
  const DaemonAckMessage({
    required this.threadId,
    required this.requestId,
    required this.submissionId,
    this.deduplicated,
  });

  final String threadId;
  final String requestId;
  final String submissionId;
  final bool? deduplicated;

  static DaemonAckMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'type',
        'threadId',
        'requestId',
        'submissionId',
        'deduplicated',
      },
      context: 'ack',
    );
    _expectLiteral(map['type'], 'ack', 'ack.type');
    final Object? rawDeduplicated = map['deduplicated'];
    if (rawDeduplicated != null && rawDeduplicated is! bool) {
      throw const FormatException('ack.deduplicated must be a boolean.');
    }
    return DaemonAckMessage(
      threadId: _expectNonEmptyString(map['threadId'], 'ack.threadId'),
      requestId: _expectNonEmptyString(map['requestId'], 'ack.requestId'),
      submissionId: _expectNonEmptyString(
        map['submissionId'],
        'ack.submissionId',
      ),
      deduplicated: rawDeduplicated as bool?,
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'ack',
      'threadId': threadId,
      'requestId': requestId,
      'submissionId': submissionId,
      if (deduplicated != null) 'deduplicated': deduplicated,
    };
  }
}

final class DaemonErrorMessage extends DaemonMessage {
  const DaemonErrorMessage({
    required this.code,
    required this.message,
    this.protocolVersion,
    this.expectedProtocolVersion,
    this.threadId,
    this.requestId,
  });

  final ProtocolErrorCode code;
  final String message;
  final int? protocolVersion;
  final int? expectedProtocolVersion;
  final String? threadId;
  final String? requestId;

  static DaemonErrorMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'type',
        'code',
        'message',
        'protocolVersion',
        'expectedProtocolVersion',
        'threadId',
        'requestId',
      },
      context: 'error',
    );
    _expectLiteral(map['type'], 'error', 'error.type');
    return DaemonErrorMessage(
      code: ProtocolErrorCode.parse(map['code']),
      message: _expectNonEmptyString(map['message'], 'error.message'),
      protocolVersion: _expectOptionalPositiveInt(
        map['protocolVersion'],
        'error.protocolVersion',
      ),
      expectedProtocolVersion: _expectOptionalPositiveInt(
        map['expectedProtocolVersion'],
        'error.expectedProtocolVersion',
      ),
      threadId: _expectOptionalNonEmptyString(
        map['threadId'],
        'error.threadId',
      ),
      requestId: _expectOptionalNonEmptyString(
        map['requestId'],
        'error.requestId',
      ),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'error',
      'code': code.wireValue,
      'message': message,
      if (protocolVersion != null) 'protocolVersion': protocolVersion,
      if (expectedProtocolVersion != null)
        'expectedProtocolVersion': expectedProtocolVersion,
      if (threadId != null) 'threadId': threadId,
      if (requestId != null) 'requestId': requestId,
    };
  }
}

/// A Tool call's consequence, as the daemon names it, least strict first.
const List<String> kRiskLevels = <String>['read', 'write', 'destructive'];

/// The kinds of Approval rule a change can touch.
const Set<String> kRuleKinds = <String>{
  'risk_level',
  'owner_explicit',
  'standing_allowed',
  'standing_approval',
  'standing_unattended',
  'action_preference',
  'action_preference_unattended',
  'profile_risk_level',
  'shopping_list_automatic',
};

/// One entry of the daemon's append-only Approval rule-change history.
class RuleChange {
  const RuleChange({
    required this.id,
    required this.at,
    required this.actor,
    required this.tool,
    required this.kind,
    required this.profile,
    required this.from,
    required this.to,
    this.channel,
    this.scope,
  });

  final int id;
  final String at;

  /// The username of the Profile who made the change, or null when Alfred made it.
  final String? actor;
  final String tool;
  final String kind;

  /// The username of the Profile the rule applies to, or null for every Profile.
  final String? profile;

  /// A Risk level, an action preference mode, a switch, or null for the default.
  final Object? from;
  final Object? to;

  /// Source channel (`ui`, `voice`, or `system`) when reported by the daemon.
  final String? channel;

  /// Scope of an `action_preference` or `action_preference_unattended` change.
  final ActionPreferenceScope? scope;

  static RuleChange fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{
        'id',
        'at',
        'actor',
        'tool',
        'kind',
        'profile',
        'from',
        'to',
        'channel',
        'scope',
      },
      context: 'change',
    );
    for (final String key in <String>['actor', 'profile', 'from', 'to']) {
      if (!map.containsKey(key)) {
        throw FormatException('change.$key is required.');
      }
    }
    final String kind = _expectNonEmptyString(map['kind'], 'change.kind');
    if (!kRuleKinds.contains(kind)) {
      throw FormatException('change.kind is not a rule kind: $kind');
    }
    final Object? rawScope = map['scope'];
    return RuleChange(
      id: _expectPositiveInt(map['id'], 'change.id'),
      at: _expectTimestamp(map['at'], 'change.at'),
      actor: _expectOptionalNonEmptyString(map['actor'], 'change.actor'),
      tool: _expectNonEmptyString(map['tool'], 'change.tool'),
      kind: kind,
      profile: _expectOptionalNonEmptyString(map['profile'], 'change.profile'),
      from: _expectRuleValue(map['from'], 'change.from'),
      to: _expectRuleValue(map['to'], 'change.to'),
      channel: _expectOptionalNonEmptyString(map['channel'], 'change.channel'),
      scope: rawScope == null
          ? null
          : ActionPreferenceScope.fromJsonObject(rawScope, 'change.scope'),
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'id': id,
      'at': at,
      'actor': actor,
      'tool': tool,
      'kind': kind,
      'profile': profile,
      'from': from,
      'to': to,
      if (channel != null) 'channel': channel,
      if (scope != null) 'scope': scope!.toJson(),
    };
  }
}

Object? _expectRuleValue(Object? value, String field) {
  if (value == null || value is bool) return value;
  if (value is String &&
      (kRiskLevels.contains(value) ||
          value == 'remember' ||
          value == 'always_ask')) {
    return value;
  }
  throw FormatException(
    '$field must be a Risk level, an action preference, a boolean or null.',
  );
}

/// An Approval rule changed; the client reads the rules again.
final class DaemonRulesChangedMessage extends DaemonMessage {
  const DaemonRulesChangedMessage({
    required this.protocolVersion,
    required this.change,
  });

  final int protocolVersion;
  final RuleChange change;

  static DaemonRulesChangedMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'type', 'protocolVersion', 'change'},
      context: 'rules_changed',
    );
    _expectLiteral(map['type'], 'rules_changed', 'rules_changed.type');
    return DaemonRulesChangedMessage(
      protocolVersion: _expectPositiveInt(
        map['protocolVersion'],
        'rules_changed.protocolVersion',
      ),
      change: RuleChange.fromJsonObject(map['change']),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'rules_changed',
      'protocolVersion': protocolVersion,
      'change': change.toJson(),
    };
  }
}

/// A Profile's theme settings or custom themes changed on another device.
final class DaemonThemeChangedMessage extends DaemonMessage {
  const DaemonThemeChangedMessage({required this.protocolVersion});

  final int protocolVersion;

  static DaemonThemeChangedMessage fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectStrictObject(
      decoded,
      allowedKeys: const <String>{'type', 'protocolVersion'},
      context: 'theme_changed',
    );
    _expectLiteral(map['type'], 'theme_changed', 'theme_changed.type');
    return DaemonThemeChangedMessage(
      protocolVersion: _expectPositiveInt(
        map['protocolVersion'],
        'theme_changed.protocolVersion',
      ),
    );
  }

  @override
  Map<String, Object?> toJson() {
    return <String, Object?>{
      'type': 'theme_changed',
      'protocolVersion': protocolVersion,
    };
  }
}

Map<String, Object?> _expectObject(Object? decoded, String context) {
  if (decoded is! Map<Object?, Object?>) {
    throw FormatException('$context must be a JSON object.');
  }
  final Map<String, Object?> result = <String, Object?>{};
  for (final MapEntry<Object?, Object?> entry in decoded.entries) {
    final Object? key = entry.key;
    if (key is! String) {
      throw FormatException('$context keys must be strings.');
    }
    result[key] = entry.value;
  }
  return result;
}

Map<String, Object?> _expectStrictObject(
  Object? decoded, {
  required Set<String> allowedKeys,
  required String context,
}) {
  final Map<String, Object?> map = _expectObject(decoded, context);
  for (final String key in map.keys) {
    if (!allowedKeys.contains(key)) {
      throw FormatException('$context contains unexpected field "$key".');
    }
  }
  return map;
}

void _expectLiteral(Object? value, String expected, String field) {
  if (value != expected) {
    throw FormatException('$field must equal "$expected".');
  }
}

String _expectNonEmptyString(Object? value, String field) {
  if (value is! String || value.isEmpty) {
    throw FormatException('$field must be a non-empty string.');
  }
  return value;
}

String? _expectOptionalNonEmptyString(Object? value, String field) {
  if (value == null) {
    return null;
  }
  return _expectNonEmptyString(value, field);
}

final RegExp _digestPattern = RegExp(r'^[0-9a-f]{64}$');

String _expectDigest(Object? value, String field) {
  if (value is! String || !_digestPattern.hasMatch(value)) {
    throw FormatException('$field must be a lowercase SHA-256 hex digest.');
  }
  return value;
}

String? _expectOptionalNote(Object? value, String field) {
  if (value == null) return null;
  if (value is! String || value.trim().isEmpty || value.trim().length > 500) {
    throw FormatException('$field must be 1-500 characters.');
  }
  return value;
}

String _expectTimestamp(Object? value, String field) {
  final String timestamp = _expectNonEmptyString(value, field);
  if (DateTime.tryParse(timestamp) == null) {
    throw FormatException('$field must be an ISO-8601 timestamp: $timestamp');
  }
  return timestamp;
}

int _expectPositiveInt(Object? value, String field) {
  if (value is! int || value <= 0) {
    throw FormatException('$field must be a positive integer.');
  }
  return value;
}

int? _expectOptionalPositiveInt(Object? value, String field) {
  if (value == null) {
    return null;
  }
  return _expectPositiveInt(value, field);
}

int _expectNonNegativeInt(Object? value, String field) {
  if (value is! int || value < 0) {
    throw FormatException('$field must be a non-negative integer.');
  }
  return value;
}

bool? _expectOptionalBool(Object? value, String field) {
  if (value == null) {
    return null;
  }
  if (value is! bool) {
    throw FormatException('$field must be a boolean.');
  }
  return value;
}

enum VoiceApprovalWindowStatus {
  eligible('eligible'),
  passwordRequired('password_required'),
  ownerOnly('owner_only'),
  voiceDisabled('voice_disabled'),
  multiplePending('multiple_pending'),
  muted('muted'),
  unavailable('unavailable');

  const VoiceApprovalWindowStatus(this.wireValue);
  final String wireValue;

  static VoiceApprovalWindowStatus parse(Object? value) {
    for (final VoiceApprovalWindowStatus status in values) {
      if (status.wireValue == value) return status;
    }
    throw FormatException('Invalid voice approval status: $value');
  }
}

class VoiceApprovalSentence {
  const VoiceApprovalSentence({
    required this.index,
    required this.text,
    required this.language,
    required this.durationMs,
    required this.audio,
  });

  final int index;
  final String text;
  final String language;
  final int durationMs;
  final String? audio;

  static VoiceApprovalSentence fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectObject(
      decoded,
      'VoiceApprovalSentence',
    );
    return VoiceApprovalSentence(
      index: _expectNonNegativeInt(map['index'], 'sentence.index'),
      text: _expectNonEmptyString(map['text'], 'sentence.text'),
      language: _expectNonEmptyString(map['language'], 'sentence.language'),
      durationMs: _expectNonNegativeInt(
        map['durationMs'],
        'sentence.durationMs',
      ),
      audio: map['audio'] as String?,
    );
  }
}

class VoiceApprovalPromptResponse {
  const VoiceApprovalPromptResponse({
    required this.eligible,
    required this.status,
    required this.captureAllowed,
    required this.voiceSessionId,
    required this.approvalId,
    required this.threadId,
    required this.digest,
    required this.language,
    required this.promptText,
    this.windowId,
    this.expiresAt,
    this.sentences = const <VoiceApprovalSentence>[],
    this.message,
  });

  final bool eligible;
  final VoiceApprovalWindowStatus status;
  final bool captureAllowed;
  final String voiceSessionId;
  final String? windowId;
  final String approvalId;
  final String threadId;
  final String digest;
  final String language;
  final String promptText;
  final DateTime? expiresAt;
  final List<VoiceApprovalSentence> sentences;
  final String? message;

  static VoiceApprovalPromptResponse fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectObject(
      decoded,
      'VoiceApprovalPromptResponse',
    );
    final Object? rawSentences = map['sentences'];
    final List<VoiceApprovalSentence> sentences = rawSentences is List<Object?>
        ? rawSentences
              .map(VoiceApprovalSentence.fromJsonObject)
              .toList(growable: false)
        : const <VoiceApprovalSentence>[];
    final String? rawExpiresAt = map['expiresAt'] as String?;
    return VoiceApprovalPromptResponse(
      eligible: map['eligible']! as bool,
      status: VoiceApprovalWindowStatus.parse(map['status']),
      captureAllowed: map['captureAllowed']! as bool,
      voiceSessionId: _expectNonEmptyString(
        map['voiceSessionId'],
        'prompt.voiceSessionId',
      ),
      windowId: _expectOptionalNonEmptyString(
        map['windowId'],
        'prompt.windowId',
      ),
      approvalId: _expectNonEmptyString(map['approvalId'], 'prompt.approvalId'),
      threadId: _expectNonEmptyString(map['threadId'], 'prompt.threadId'),
      digest: _expectDigest(map['digest'], 'prompt.digest'),
      language: _expectNonEmptyString(map['language'], 'prompt.language'),
      promptText: _expectNonEmptyString(map['promptText'], 'prompt.promptText'),
      expiresAt: rawExpiresAt == null ? null : DateTime.parse(rawExpiresAt),
      sentences: sentences,
      message: _expectOptionalNonEmptyString(map['message'], 'prompt.message'),
    );
  }
}

class VoiceApprovalDecisionResponse {
  const VoiceApprovalDecisionResponse({
    required this.accepted,
    required this.approvalId,
    required this.message,
    this.decision,
    this.preference,
    this.savedPreference,
    this.status,
    this.reason,
    this.clarify = false,
    this.sentences = const <VoiceApprovalSentence>[],
  });

  final bool accepted;
  final ApprovalDecision? decision;
  final String? preference;
  final ActionPreference? savedPreference;
  final String approvalId;
  final ApprovalStatus? status;
  final String? reason;
  final String message;
  final bool clarify;
  final List<VoiceApprovalSentence> sentences;

  static VoiceApprovalDecisionResponse fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectObject(
      decoded,
      'VoiceApprovalDecisionResponse',
    );
    final List<Object?>? rawSentences = map['sentences'] as List<Object?>?;
    return VoiceApprovalDecisionResponse(
      accepted: map['accepted']! as bool,
      decision: map['decision'] == null
          ? null
          : ApprovalDecision.parse(map['decision']),
      preference: _expectOptionalNonEmptyString(
        map['preference'],
        'decision.preference',
      ),
      savedPreference: map['savedPreference'] == null
          ? null
          : ActionPreference.fromJsonObject(map['savedPreference']),
      approvalId: _expectNonEmptyString(
        map['approvalId'],
        'decision.approvalId',
      ),
      status: map['status'] == null
          ? null
          : ApprovalStatus.parse(map['status']),
      reason: _expectOptionalNonEmptyString(map['reason'], 'decision.reason'),
      message: _expectNonEmptyString(map['message'], 'decision.message'),
      clarify: map['clarify'] as bool? ?? false,
      sentences: rawSentences == null
          ? const <VoiceApprovalSentence>[]
          : rawSentences
                .map(VoiceApprovalSentence.fromJsonObject)
                .toList(growable: false),
    );
  }
}

class VoiceRuleMatch {
  const VoiceRuleMatch({
    required this.kind,
    required this.tool,
    required this.toolLabel,
    required this.profile,
    required this.mode,
    required this.summary,
    this.preferenceId,
    this.agentName,
  });

  final String kind;
  final String? preferenceId;
  final String tool;
  final String toolLabel;
  final String? agentName;
  final String profile;
  final String mode;
  final String summary;

  static VoiceRuleMatch fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectObject(decoded, 'VoiceRuleMatch');
    return VoiceRuleMatch(
      kind: _expectNonEmptyString(map['kind'], 'match.kind'),
      preferenceId: _expectOptionalNonEmptyString(
        map['preferenceId'],
        'match.preferenceId',
      ),
      tool: _expectNonEmptyString(map['tool'], 'match.tool'),
      toolLabel: _expectNonEmptyString(map['toolLabel'], 'match.toolLabel'),
      agentName: _expectOptionalNonEmptyString(
        map['agentName'],
        'match.agentName',
      ),
      profile: _expectNonEmptyString(map['profile'], 'match.profile'),
      mode: _expectNonEmptyString(map['mode'], 'match.mode'),
      summary: _expectNonEmptyString(map['summary'], 'match.summary'),
    );
  }
}

class VoiceRuleCommandResponse {
  const VoiceRuleCommandResponse({
    required this.handled,
    required this.ok,
    required this.status,
    required this.language,
    required this.message,
    this.kind,
    this.appliedPreference,
    this.ruleChange,
    this.matches = const <VoiceRuleMatch>[],
    this.sentences = const <VoiceApprovalSentence>[],
  });

  final bool handled;
  final bool ok;
  final String status;
  final String? kind;
  final String language;
  final String message;
  final ActionPreference? appliedPreference;
  final RuleChange? ruleChange;
  final List<VoiceRuleMatch> matches;
  final List<VoiceApprovalSentence> sentences;

  static VoiceRuleCommandResponse fromJsonObject(Object? decoded) {
    final Map<String, Object?> map = _expectObject(
      decoded,
      'VoiceRuleCommandResponse',
    );
    final List<Object?>? rawMatches = map['matches'] as List<Object?>?;
    final List<Object?>? rawSentences = map['sentences'] as List<Object?>?;
    return VoiceRuleCommandResponse(
      handled: map['handled']! as bool,
      ok: map['ok']! as bool,
      status: _expectNonEmptyString(map['status'], 'ruleCommand.status'),
      kind: _expectOptionalNonEmptyString(map['kind'], 'ruleCommand.kind'),
      language: _expectNonEmptyString(map['language'], 'ruleCommand.language'),
      message: _expectNonEmptyString(map['message'], 'ruleCommand.message'),
      appliedPreference: map['appliedPreference'] == null
          ? null
          : ActionPreference.fromJsonObject(map['appliedPreference']),
      ruleChange: map['ruleChange'] == null
          ? null
          : RuleChange.fromJsonObject(map['ruleChange']),
      matches: rawMatches == null
          ? const <VoiceRuleMatch>[]
          : rawMatches
                .map(VoiceRuleMatch.fromJsonObject)
                .toList(growable: false),
      sentences: rawSentences == null
          ? const <VoiceApprovalSentence>[]
          : rawSentences
                .map(VoiceApprovalSentence.fromJsonObject)
                .toList(growable: false),
    );
  }
}
