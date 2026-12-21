import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import 'daemon_health.dart';
import 'ws_protocol.dart';

typedef WebSocketChannelFactory = WebSocketChannel Function(Uri uri);
typedef ReconnectDelayBuilder = Duration Function(int attempt);

enum ThreadConnectionStatus {
  connecting('Connecting'),
  connected('Connected'),
  streaming('Streaming'),
  reconnecting('Reconnecting'),
  disconnected('Disconnected'),
  error('Error');

  const ThreadConnectionStatus(this.label);
  final String label;
}

class PendingSubmission {
  const PendingSubmission({
    required this.threadId,
    required this.requestId,
    required this.text,
    this.attachments = const <AttachmentRef>[],
  });

  final String threadId;
  final String requestId;
  final String text;
  final List<AttachmentRef> attachments;
}

/// A message the daemon refused because of its Attachments, handed back so
/// the Chat composer can restore it with the reason.
class RefusedSubmission {
  const RefusedSubmission({required this.submission, required this.reason});

  final PendingSubmission submission;
  final String reason;
}

Duration _defaultReconnectDelay(int attempt) {
  final int shift = (attempt - 1).clamp(0, 5);
  return Duration(milliseconds: 500 * (1 << shift));
}

/// Converts an HTTP(S) or WS(S) daemon base URI into its `/ws` endpoint URI.
Uri deriveWebSocketUri(Uri daemonBaseUri) {
  final String wsScheme = switch (daemonBaseUri.scheme) {
    'http' => 'ws',
    'https' => 'wss',
    'ws' => 'ws',
    'wss' => 'wss',
    _ => throw ArgumentError.value(
      daemonBaseUri,
      'daemonBaseUri',
      'Unsupported daemon URI scheme "${daemonBaseUri.scheme}".',
    ),
  };
  return daemonBaseUri.resolve('/ws').replace(scheme: wsScheme);
}

String _defaultRequestIdGenerator() {
  return 'req-${DateTime.now().microsecondsSinceEpoch}';
}

/// Client boundary managing the daemon WebSocket handshake and Thread state.
class AlfredWsClient extends ChangeNotifier {
  AlfredWsClient({
    required this.daemonBaseUri,
    WebSocketChannelFactory? channelFactory,
    String Function()? requestIdGenerator,
    ReconnectDelayBuilder? reconnectDelay,
    this.maxReconnectAttempts = 5,
    this.sessionToken,
    this.onSessionExpired,
    this.onSnapshot,
  }) : _channelFactory = channelFactory ?? WebSocketChannel.connect,
       _requestIdGenerator = requestIdGenerator ?? _defaultRequestIdGenerator,
       _reconnectDelay = reconnectDelay ?? _defaultReconnectDelay;

  final Uri daemonBaseUri;
  final String? sessionToken;
  final VoidCallback? onSessionExpired;
  final VoidCallback? onSnapshot;
  final WebSocketChannelFactory _channelFactory;
  final String Function() _requestIdGenerator;
  final ReconnectDelayBuilder _reconnectDelay;
  final int maxReconnectAttempts;

  WebSocketChannel? _channel;
  StreamSubscription<Object?>? _subscription;
  Timer? _reconnectTimer;
  bool _disposed = false;
  bool _handshaked = false;
  bool _allowAutoReconnect = true;
  bool _fatalProtocolError = false;
  int _reconnectAttempt = 0;

  ThreadConnectionStatus _status = ThreadConnectionStatus.disconnected;
  ThreadSnapshot? _thread;

  /// The Thread this client asks the daemon for; the Main Agent Thread when
  /// null.
  String? _threadId;
  String? get threadId => _threadId;
  int? _lastSeq;

  /// Approval answers awaiting the daemon, by requestId → approvalId.
  final Map<String, String> _answering = <String, String>{};
  String? _approvalErrorMessage;

  /// Why the daemon refused the last Approval answer, if it did.
  String? get approvalErrorMessage => _approvalErrorMessage;
  String? _errorMessage;
  String? _turnErrorMessage;
  PendingSubmission? _pendingSubmission;

  int _rulesRevision = 0;

  /// Grows whenever the Approval rules may have changed: a live rule change, or a new snapshot
  /// after a reconnect that could have missed one. Views of the rules read them again when it does.
  int get rulesRevision => _rulesRevision;

  int _themeRevision = 0;

  /// Grows whenever the signed-in Profile's theme may have changed on another device.
  int get themeRevision => _themeRevision;

  ThreadConnectionStatus get status => _status;
  ThreadSnapshot? get thread => _thread;
  int? get lastSeq => _lastSeq;

  /// Connection-level problem (handshake, transport, protocol). Shown with a Reconnect action.
  String? get errorMessage => _errorMessage;

  /// The last turn failed (provider, auth, interrupted) while the socket stayed open.
  String? get turnErrorMessage => _turnErrorMessage;
  String? get pendingRequestId => _pendingSubmission?.requestId;
  bool get canSubmit =>
      !_disposed &&
      _channel != null &&
      _handshaked &&
      !_fatalProtocolError &&
      (_status == ThreadConnectionStatus.connected ||
          _status == ThreadConnectionStatus.streaming ||
          _status == ThreadConnectionStatus.error);

  /// Serves [threadId] from now on, such as a Subagent's direct Thread: the
  /// connection starts again on it, and the last Thread's state is dropped.
  void openThread(String threadId) {
    if (_disposed) return;
    _threadId = threadId;
    _thread = null;
    _lastSeq = null;
    _pendingSubmission = null;
    _answering.clear();
    _approvalErrorMessage = null;
    _turnErrorMessage = null;
    connect();
  }

  void connect() {
    if (_disposed) {
      return;
    }
    _cancelReconnectTimer();
    _reconnectAttempt = 0;
    _allowAutoReconnect = true;
    _fatalProtocolError = false;
    _openChannel(ThreadConnectionStatus.connecting);
  }

  void _openChannel(ThreadConnectionStatus initialStatus) {
    if (_disposed) {
      return;
    }
    unawaited(_closeCurrentChannel());

    _handshaked = false;
    _status = initialStatus;
    if (initialStatus == ThreadConnectionStatus.connecting) {
      _errorMessage = null;
    }
    notifyListeners();

    final WebSocketChannel channel;
    try {
      channel = _channelFactory(deriveWebSocketUri(daemonBaseUri));
    } catch (error) {
      _scheduleReconnect(errorMessage: error.toString());
      return;
    }

    _channel = channel;
    _subscription = channel.stream.listen(
      (Object? data) => _handleIncoming(channel, data),
      onError: (Object error) => _handleStreamError(channel, error),
      onDone: () => _handleStreamDone(channel),
    );

    unawaited(_sendHelloWhenReady(channel));
  }

  Future<void> _sendHelloWhenReady(WebSocketChannel channel) async {
    try {
      await channel.ready;
      if (_disposed || _channel != channel) {
        return;
      }
      final ClientHelloMessage hello = ClientHelloMessage(
        protocolVersion: kExpectedProtocolVersion,
        sessionToken: sessionToken,
        threadId: _threadId,
        client: const HelloClientInfo(
          name: 'alfred-client',
          version: '1.0.0',
          platform: 'flutter',
        ),
      );
      channel.sink.add(jsonEncode(hello.toJson()));
    } catch (error) {
      if (_disposed || _channel != channel) {
        return;
      }
      _onChannelLost(channel, errorMessage: error.toString());
    }
  }

  void _handleIncoming(WebSocketChannel channel, Object? raw) {
    if (_disposed || _channel != channel) {
      return;
    }

    final DaemonMessage message;
    try {
      final String text = switch (raw) {
        String s => s,
        List<int> bytes => utf8.decode(bytes),
        _ => throw FormatException(
          'Unexpected WebSocket frame type ${raw.runtimeType}.',
        ),
      };
      message = DaemonMessage.fromJsonObject(jsonDecode(text));
    } catch (error) {
      _status = ThreadConnectionStatus.error;
      _errorMessage = error.toString();
      notifyListeners();
      return;
    }

    switch (message) {
      case DaemonSnapshotMessage():
        _handleSnapshot(channel, message);
      case DaemonDeltaMessage():
        _handleDelta(channel, message);
      case DaemonAckMessage():
        if (_pendingSubmission?.requestId == message.requestId) {
          _pendingSubmission = null;
          notifyListeners();
        }
      case DaemonErrorMessage():
        _handleDaemonError(message);
      case DaemonRulesChangedMessage():
        _rulesRevision += 1;
        notifyListeners();
      case DaemonThemeChangedMessage():
        _themeRevision += 1;
        notifyListeners();
    }
  }

  void _handleProtocolVersionMismatch(int actualVersion) {
    _fatalProtocolError = true;
    _allowAutoReconnect = false;
    _cancelReconnectTimer();
    _status = ThreadConnectionStatus.error;
    _errorMessage =
        'Incompatible protocol v$actualVersion (expected v$kExpectedProtocolVersion).';
    unawaited(_closeCurrentChannel());
    notifyListeners();
  }

  void _handleSnapshot(
    WebSocketChannel channel,
    DaemonSnapshotMessage message,
  ) {
    if (message.protocolVersion != kExpectedProtocolVersion) {
      _handleProtocolVersionMismatch(message.protocolVersion);
      return;
    }

    _handshaked = true;
    _reconnectAttempt = 0;
    _thread = message.thread;
    _lastSeq = message.seq;
    // A fresh snapshot is the truth: answers sent before it either landed or can be sent again.
    _answering.clear();
    _rulesRevision += 1;
    _themeRevision += 1;
    _errorMessage = null;
    // A Thread whose last turn failed is still reachable: the connection is fine.
    _status = message.thread.status == ThreadStatus.streaming
        ? ThreadConnectionStatus.streaming
        : ThreadConnectionStatus.connected;
    _turnErrorMessage = message.thread.status == ThreadStatus.error
        ? _lastAgentText(message.thread)
        : null;

    final PendingSubmission? pending = _pendingSubmission;
    if (pending != null && pending.threadId == message.thread.id) {
      final bool alreadyPersisted =
          message.thread.messages.any(
            (ThreadMessage msg) => msg.requestId == pending.requestId,
          ) ||
          (message.thread.queued ?? const <QueuedMessage>[]).any(
            (QueuedMessage msg) => msg.requestId == pending.requestId,
          );
      if (alreadyPersisted) {
        _pendingSubmission = null;
      } else {
        final ClientSubmitMessage retrySubmit = ClientSubmitMessage(
          threadId: pending.threadId,
          requestId: pending.requestId,
          text: pending.text,
        );
        channel.sink.add(jsonEncode(retrySubmit.toJson()));
      }
    }

    onSnapshot?.call();
    notifyListeners();
  }

  void _handleDelta(WebSocketChannel channel, DaemonDeltaMessage message) {
    if (message.protocolVersion != kExpectedProtocolVersion) {
      _handleProtocolVersionMismatch(message.protocolVersion);
      return;
    }

    final ThreadSnapshot? currentThread = _thread;
    if (currentThread != null && message.threadId != currentThread.id) {
      return;
    }

    final int? lastSeq = _lastSeq;
    if (lastSeq != null && message.seq <= lastSeq) {
      return;
    }
    if (lastSeq != null && message.seq > lastSeq + 1) {
      _triggerResyncReconnect();
      return;
    }

    _lastSeq = message.seq;
    final List<ThreadMessage> messages = List<ThreadMessage>.of(
      currentThread?.messages ?? const <ThreadMessage>[],
    );
    List<Approval>? approvals = currentThread?.approvals;
    List<QueuedMessage>? queued = currentThread?.queued;
    AgentActivity? activity = currentThread?.activity;
    List<Interruption>? interruptions = currentThread?.interruptions;
    List<FollowUp>? followUps = currentThread?.followUps;
    List<UncertainCall>? uncertainCalls = currentThread?.uncertainCalls;
    ThreadConnectionStatus nextStatus = _status;
    bool turnFailed = false;

    switch (message.event) {
      case DeltaApprovalEvent(:final Approval approval):
        approvals = _withApproval(approvals ?? const <Approval>[], approval);
        if (approval.status != ApprovalStatus.pending) {
          _answering.removeWhere((String _, String id) => id == approval.id);
        }
        // The Profile answering a call of that Tool settles its unknown outcome;
        // the next snapshot says exactly which remain.
        if (approval.status == ApprovalStatus.approved ||
            approval.status == ApprovalStatus.rejected) {
          final List<UncertainCall> left = <UncertainCall>[
            ...?uncertainCalls?.where(
              (UncertainCall call) => call.tool != approval.tool,
            ),
          ];
          uncertainCalls = left.isEmpty ? null : left;
        }
      case DeltaQueuedEvent(:final List<QueuedMessage> messages):
        queued = messages;
      case DeltaActivityEvent(activity: final AgentActivity? next):
        activity = next;
      case DeltaInterruptedEvent(:final Interruption interruption):
        interruptions = <Interruption>[
          ...?interruptions?.where(
            (Interruption known) => known.requestId != interruption.requestId,
          ),
          interruption,
        ];
      case DeltaFollowUpsEvent(followUps: final List<FollowUp> next):
        followUps = next;
      case DeltaHandoffEvent(
        :final String messageId,
        :final HandoffSuggestion handoff,
        :final String createdAt,
      ):
        if (!messages.any((ThreadMessage m) => m.id == messageId)) {
          messages.add(
            ThreadMessage(
              id: messageId,
              role: ThreadMessageRole.agent,
              text: '',
              status: ThreadMessageStatus.complete,
              handoff: handoff,
              createdAt: createdAt,
            ),
          );
        }
      case DeltaSurfaceEvent(
        :final String messageId,
        :final Map<String, Object?> surface,
        :final String createdAt,
      ):
        if (!messages.any((ThreadMessage m) => m.id == messageId)) {
          messages.add(
            ThreadMessage(
              id: messageId,
              role: ThreadMessageRole.agent,
              text: '',
              status: ThreadMessageStatus.complete,
              surface: surface,
              createdAt: createdAt,
            ),
          );
        }
      case DeltaSurfaceUpdateEvent(
        :final Map<String, Object?> surface,
        updatedAt: _,
      ):
        final Object? surfaceId = surface['surfaceId'];
        if (surfaceId is String) {
          final int index = messages.indexWhere(
            (ThreadMessage m) => m.surface?['surfaceId'] == surfaceId,
          );
          if (index >= 0) {
            final ThreadMessage existing = messages[index];
            messages[index] = ThreadMessage(
              id: existing.id,
              role: existing.role,
              text: existing.text,
              status: existing.status,
              requestId: existing.requestId,
              handoff: existing.handoff,
              surface: surface,
              triggerRun: existing.triggerRun,
              triggerCard: existing.triggerCard,
              triggerNote: existing.triggerNote,
              attachments: existing.attachments,
              createdAt: existing.createdAt,
            );
          }
        }
      case DeltaTriggerCardEvent(
        :final String messageId,
        :final TriggerResultCard triggerCard,
        :final String createdAt,
      ):
        if (!messages.any((ThreadMessage m) => m.id == messageId)) {
          messages.add(
            ThreadMessage(
              id: messageId,
              role: ThreadMessageRole.agent,
              text: triggerCard.text,
              status: ThreadMessageStatus.complete,
              triggerCard: triggerCard,
              createdAt: createdAt,
            ),
          );
        }
      case DeltaTriggerNoteEvent(
        :final String messageId,
        :final TriggerNoteCard triggerNote,
        :final String createdAt,
      ):
        if (!messages.any((ThreadMessage m) => m.id == messageId)) {
          messages.add(
            ThreadMessage(
              id: messageId,
              role: ThreadMessageRole.agent,
              text: triggerNote.text,
              status: ThreadMessageStatus.complete,
              triggerNote: triggerNote,
              createdAt: createdAt,
            ),
          );
        }
      case DeltaTurnStartEvent(:final String messageId):
        final DeltaTurnStartEvent start = message.event as DeltaTurnStartEvent;
        if (start.requestId != null &&
            _pendingSubmission?.requestId == start.requestId) {
          _pendingSubmission = null;
        }
        // The Agent picked up a queued message: it is a normal message now.
        if (start.requestId != null && queued != null) {
          queued = List<QueuedMessage>.unmodifiable(
            queued.where((QueuedMessage q) => q.requestId != start.requestId),
          );
        }
        final int existingIndex = messages.indexWhere(
          (ThreadMessage m) => m.id == messageId,
        );
        final ThreadMessage created = ThreadMessage(
          id: messageId,
          role: start.role,
          text: start.text ?? '',
          status: ThreadMessageStatus.streaming,
          requestId: start.requestId,
          triggerRun: start.triggerRun,
          attachments: start.attachments,
          createdAt: start.createdAt,
        );
        if (existingIndex >= 0) {
          messages[existingIndex] = created;
        } else {
          messages.add(created);
        }
        if (start.role == ThreadMessageRole.agent) {
          nextStatus = ThreadConnectionStatus.streaming;
          _errorMessage = null;
          _turnErrorMessage = null;
        }
      case DeltaTextDeltaEvent(:final String messageId, :final String delta):
        final int index = messages.indexWhere(
          (ThreadMessage m) => m.id == messageId,
        );
        if (index >= 0) {
          final ThreadMessage existing = messages[index];
          messages[index] = ThreadMessage(
            id: existing.id,
            role: existing.role,
            text: '${existing.text}$delta',
            status: ThreadMessageStatus.streaming,
            requestId: existing.requestId,
            triggerRun: existing.triggerRun,
            attachments: existing.attachments,
            createdAt: existing.createdAt,
          );
        } else {
          messages.add(
            ThreadMessage(
              id: messageId,
              role: ThreadMessageRole.agent,
              text: delta,
              status: ThreadMessageStatus.streaming,
              createdAt: DateTime.now().toUtc().toIso8601String(),
            ),
          );
        }
        nextStatus = ThreadConnectionStatus.streaming;
      case DeltaTurnFinishEvent(:final String messageId):
        final int index = messages.indexWhere(
          (ThreadMessage m) => m.id == messageId,
        );
        ThreadMessageRole? finishedRole;
        if (index >= 0) {
          final ThreadMessage existing = messages[index];
          finishedRole = existing.role;
          messages[index] = ThreadMessage(
            id: existing.id,
            role: existing.role,
            text: existing.text,
            status: ThreadMessageStatus.complete,
            requestId: existing.requestId,
            triggerRun: existing.triggerRun,
            attachments: existing.attachments,
            createdAt: existing.createdAt,
          );
        }
        final bool anyAgentStreaming = messages.any(
          (ThreadMessage m) =>
              m.role == ThreadMessageRole.agent &&
              m.status == ThreadMessageStatus.streaming,
        );
        if (!anyAgentStreaming &&
            (finishedRole == ThreadMessageRole.agent ||
                _status == ThreadConnectionStatus.streaming)) {
          nextStatus = ThreadConnectionStatus.connected;
          _errorMessage = null;
        }
      case DeltaTurnErrorEvent(
        :final String messageId,
        :final ThreadMessageStatus status,
        :final String message,
      ):
        final int index = messages.indexWhere(
          (ThreadMessage m) => m.id == messageId,
        );
        if (index >= 0) {
          final ThreadMessage existing = messages[index];
          messages[index] = ThreadMessage(
            id: existing.id,
            role: existing.role,
            text: existing.text.isEmpty ? message : existing.text,
            status: status,
            requestId: existing.requestId,
            triggerRun: existing.triggerRun,
            attachments: existing.attachments,
            createdAt: existing.createdAt,
          );
        } else {
          messages.add(
            ThreadMessage(
              id: messageId,
              role: ThreadMessageRole.agent,
              text: message,
              status: status,
              createdAt: DateTime.now().toUtc().toIso8601String(),
            ),
          );
        }
        // The turn failed, not the socket: stay connected so the Owner can send again.
        nextStatus = ThreadConnectionStatus.connected;
        turnFailed = true;
        _turnErrorMessage = message;
    }

    _status = nextStatus;
    _thread = ThreadSnapshot(
      id: currentThread?.id ?? message.threadId,
      agentName: currentThread?.agentName ?? kDefaultMainAgentName,
      agentId: currentThread?.agentId,
      kind: currentThread?.kind,
      delegatedFrom: currentThread?.delegatedFrom,
      status: turnFailed
          ? ThreadStatus.error
          : nextStatus == ThreadConnectionStatus.streaming
          ? ThreadStatus.streaming
          : ThreadStatus.idle,
      messages: List<ThreadMessage>.unmodifiable(messages),
      approvals: approvals,
      queued: queued,
      activity: activity,
      interruptions: interruptions,
      followUps: followUps,
      uncertainCalls: uncertainCalls,
    );
    notifyListeners();
  }

  void _handleDaemonError(DaemonErrorMessage message) {
    final String formatted = _formatDaemonError(message);
    final String? answeredRequest = message.requestId;
    if (answeredRequest != null && _answering.containsKey(answeredRequest)) {
      // A refused Approval answer: the Thread itself is fine and the card stays.
      _answering.remove(answeredRequest);
      _approvalErrorMessage = formatted;
      notifyListeners();
      return;
    }
    if (message.code == ProtocolErrorCode.unsupportedProtocolVersion) {
      _errorMessage = formatted;
      _fatalProtocolError = true;
      _allowAutoReconnect = false;
      _cancelReconnectTimer();
      _status = ThreadConnectionStatus.error;
      unawaited(_closeCurrentChannel());
    } else if (!_handshaked ||
        message.code == ProtocolErrorCode.handshakeRequired) {
      _errorMessage = formatted;
      _status = ThreadConnectionStatus.error;
      // A Thread the Profile does not have stays unknown however often we ask.
      if (message.code == ProtocolErrorCode.unknownThread) {
        _allowAutoReconnect = false;
        _cancelReconnectTimer();
      }
    } else if (message.code == ProtocolErrorCode.attachmentRefused &&
        _pendingSubmission != null &&
        _pendingSubmission!.requestId == message.requestId) {
      // Nothing was sent: the Chat composer gets the message back to fix.
      _refusedSubmission = RefusedSubmission(
        submission: _pendingSubmission!,
        reason: formatted,
      );
    } else {
      // e.g. runtime_error / unknown_thread on a live, handshaked socket: a turn problem.
      _turnErrorMessage = formatted;
    }
    if (message.requestId != null &&
        _pendingSubmission?.requestId == message.requestId) {
      _pendingSubmission = null;
    }
    notifyListeners();
  }

  static String? _lastAgentText(ThreadSnapshot thread) {
    for (final ThreadMessage message in thread.messages.reversed) {
      if (message.role == ThreadMessageRole.agent) {
        return message.text.isEmpty ? null : message.text;
      }
    }
    return null;
  }

  String _formatDaemonError(DaemonErrorMessage error) {
    if (error.code == ProtocolErrorCode.unsupportedProtocolVersion) {
      final int expected =
          error.expectedProtocolVersion ?? kExpectedProtocolVersion;
      return '${error.message} (expected v$expected)';
    }
    return error.message;
  }

  void _handleStreamError(WebSocketChannel channel, Object error) {
    _onChannelLost(channel, errorMessage: error.toString());
  }

  void _handleStreamDone(WebSocketChannel channel) {
    if (!_disposed && _channel == channel && channel.closeCode == 4001) {
      _allowAutoReconnect = false;
      onSessionExpired?.call();
    }
    _onChannelLost(channel);
  }

  void _onChannelLost(WebSocketChannel channel, {String? errorMessage}) {
    if (_disposed || _channel != channel) {
      return;
    }
    final StreamSubscription<Object?>? sub = _subscription;
    _channel = null;
    _subscription = null;
    _handshaked = false;
    if (sub != null) {
      unawaited(sub.cancel());
    }

    if (_fatalProtocolError) {
      _status = ThreadConnectionStatus.error;
      if (errorMessage != null && _errorMessage == null) {
        _errorMessage = errorMessage;
      }
      notifyListeners();
      return;
    }

    if (!_allowAutoReconnect) {
      _status = ThreadConnectionStatus.disconnected;
      notifyListeners();
      return;
    }

    _scheduleReconnect(errorMessage: errorMessage);
  }

  void _scheduleReconnect({String? errorMessage}) {
    if (_disposed || !_allowAutoReconnect || _fatalProtocolError) {
      return;
    }
    _cancelReconnectTimer();
    _reconnectAttempt += 1;
    if (_reconnectAttempt > maxReconnectAttempts) {
      _status = ThreadConnectionStatus.disconnected;
      if (errorMessage != null) {
        _errorMessage = errorMessage;
      }
      notifyListeners();
      return;
    }

    _status = ThreadConnectionStatus.reconnecting;
    if (errorMessage != null) {
      _errorMessage = errorMessage;
    }
    notifyListeners();

    final Duration delay = _reconnectDelay(_reconnectAttempt);
    _reconnectTimer = Timer(delay, () {
      _reconnectTimer = null;
      if (_disposed || !_allowAutoReconnect || _fatalProtocolError) {
        return;
      }
      _openChannel(ThreadConnectionStatus.reconnecting);
    });
  }

  void _triggerResyncReconnect() {
    if (_disposed || !_allowAutoReconnect || _fatalProtocolError) {
      return;
    }
    _cancelReconnectTimer();
    _reconnectAttempt = 0;
    _openChannel(ThreadConnectionStatus.reconnecting);
  }

  /// Owner messages the daemon accepted that the Agent has not picked up
  /// yet, oldest first.
  List<QueuedMessage> get queuedMessages =>
      _thread?.queued ?? const <QueuedMessage>[];

  /// What the Thread's Agent is doing right now; null while it is not working.
  AgentActivity? get activity => _thread?.activity;

  /// Approvals the Thread is waiting for, oldest first.
  List<Approval> get pendingApprovals =>
      _thread?.approvals ?? const <Approval>[];

  /// Whether an answer for [approvalId] was sent and not yet confirmed.
  bool isAnswering(String approvalId) => _answering.containsValue(approvalId);

  /// Answers [approval] exactly as it was shown. The daemon confirms with an
  /// `approval` delta, or refuses with an error carrying the same requestId.
  /// Approving a destructive call also sends the Profile's [password].
  /// [allowFromNowOn] also grants the Profile's Standing Approval for the Tool.
  /// [preference] applies a scoped individual action preference atomically.
  void answerApproval(
    Approval approval,
    ApprovalDecision decision, {
    String? note,
    String? password,
    bool allowFromNowOn = false,
    ApprovalDecisionPreference? preference,
  }) {
    final WebSocketChannel? channel = _channel;
    if (_disposed || channel == null || !_handshaked) return;
    if (isAnswering(approval.id)) return;
    final String? trimmedNote = note?.trim();
    final String requestId = _requestIdGenerator();
    final ClientApprovalDecisionMessage message = ClientApprovalDecisionMessage(
      requestId: requestId,
      approvalId: approval.id,
      decision: decision,
      digest: approval.digest,
      note: trimmedNote == null || trimmedNote.isEmpty ? null : trimmedNote,
      password: password == null || password.isEmpty ? null : password,
      allowFromNowOn: allowFromNowOn ? true : null,
      preference: preference,
    );
    _answering[requestId] = approval.id;
    _approvalErrorMessage = null;
    channel.sink.add(jsonEncode(message.toJson()));
    notifyListeners();
  }

  static List<Approval> _withApproval(
    List<Approval> approvals,
    Approval changed,
  ) {
    final List<Approval> next = approvals
        .where((Approval approval) => approval.id != changed.id)
        .toList();
    if (changed.status == ApprovalStatus.pending) next.add(changed);
    return List<Approval>.unmodifiable(next);
  }

  /// Whether the Agent is working on a turn in this Thread that the Profile
  /// may stop. A delegated Thread is read-only: its Main Agent Thread stops it.
  bool get canStop =>
      !_disposed &&
      _channel != null &&
      _handshaked &&
      !_fatalProtocolError &&
      _thread?.kind != ThreadKind.delegated &&
      _thread?.kind != ThreadKind.trigger &&
      (_thread?.activity != null ||
          _status == ThreadConnectionStatus.streaming);

  /// Stops the Agent's current turn in the active Thread, cancelling its
  /// in-flight Delegations. The Thread's deltas show the turn ending.
  void stopTurn() {
    final WebSocketChannel? channel = _channel;
    if (!canStop || channel == null) return;
    final String threadId = _thread?.id ?? _threadId ?? kDefaultMainThreadId;
    channel.sink.add(
      jsonEncode(ClientStopMessage(threadId: threadId).toJson()),
    );
  }

  /// The last message refused for its Attachments, once: reading it clears it.
  RefusedSubmission? takeRefusedSubmission() {
    final RefusedSubmission? refused = _refusedSubmission;
    _refusedSubmission = null;
    return refused;
  }

  RefusedSubmission? _refusedSubmission;

  /// Sends an Owner prompt on the active Thread with a unique `requestId`,
  /// with any [attachments] already uploaded to the Profile's store. The text
  /// may be blank when there are attachments.
  String? submitPrompt(
    String text, {
    List<AttachmentRef> attachments = const <AttachmentRef>[],
  }) {
    final WebSocketChannel? channel = _channel;
    if (!canSubmit ||
        channel == null ||
        (text.trim().isEmpty && attachments.isEmpty)) {
      return null;
    }
    final String requestId = _requestIdGenerator();
    final String threadId = _thread?.id ?? _threadId ?? kDefaultMainThreadId;
    final ClientSubmitMessage submit = ClientSubmitMessage(
      threadId: threadId,
      requestId: requestId,
      text: text,
      attachments: <String>[
        for (final AttachmentRef attachment in attachments) attachment.id,
      ],
    );
    _errorMessage = null;
    _turnErrorMessage = null;
    _refusedSubmission = null;
    _pendingSubmission = PendingSubmission(
      threadId: threadId,
      requestId: requestId,
      text: text,
      attachments: attachments,
    );
    channel.sink.add(jsonEncode(submit.toJson()));
    notifyListeners();
    return requestId;
  }

  /// Dispatches an interactive A2UI Surface `read` action with the latest
  /// local [dataModel] values to the active Thread without creating an Owner chat bubble.
  String? sendSurfaceAction({
    required String surfaceId,
    required String actionName,
    required Map<String, Object?> dataModel,
  }) {
    final WebSocketChannel? channel = _channel;
    if (_disposed ||
        channel == null ||
        !_handshaked ||
        _fatalProtocolError ||
        _thread?.kind == ThreadKind.delegated ||
        _thread?.kind == ThreadKind.trigger) {
      return null;
    }
    final String requestId = _requestIdGenerator();
    final String threadId = _thread?.id ?? _threadId ?? kDefaultMainThreadId;
    final ClientSurfaceActionMessage message = ClientSurfaceActionMessage(
      threadId: threadId,
      requestId: requestId,
      surfaceId: surfaceId,
      actionName: actionName,
      dataModel: dataModel,
    );
    _errorMessage = null;
    _turnErrorMessage = null;
    channel.sink.add(jsonEncode(message.toJson()));
    notifyListeners();
    return requestId;
  }

  void _cancelReconnectTimer() {
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
  }

  Future<void> _closeCurrentChannel() async {
    final StreamSubscription<Object?>? sub = _subscription;
    final WebSocketChannel? channel = _channel;
    _subscription = null;
    _channel = null;
    _handshaked = false;
    if (sub != null) {
      await sub.cancel();
    }
    if (channel != null) {
      await channel.sink.close();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _allowAutoReconnect = false;
    _cancelReconnectTimer();
    unawaited(_closeCurrentChannel());
    super.dispose();
  }
}
