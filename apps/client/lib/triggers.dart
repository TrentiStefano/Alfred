/// A Trigger and its runs, as the daemon lists them, and how the app words
/// their times and results.
library;

import 'ws_protocol.dart' show TriggerRunEvent;

/// One run of a Trigger.
class TriggerRun {
  const TriggerRun({
    required this.id,
    required this.triggerId,
    required this.reason,
    required this.startedAt,
    required this.status,
    this.scheduledFor,
    this.finishedAt,
    this.error,
    this.event,
  });

  factory TriggerRun.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    final String status = data['status']! as String;
    if (!const <String>{'running', 'done', 'failed'}.contains(status)) {
      throw FormatException('Unknown run status: $status');
    }
    return TriggerRun(
      id: data['id']! as String,
      triggerId: data['triggerId']! as String,
      reason: data['reason']! as String,
      scheduledFor: data['scheduledFor'] as String?,
      startedAt: DateTime.parse(data['startedAt']! as String),
      finishedAt: data['finishedAt'] == null
          ? null
          : DateTime.parse(data['finishedAt']! as String),
      status: status,
      error: data['error'] as String?,
      event: data['event'] == null
          ? null
          : TriggerRunEvent.fromJsonObject(data['event'], 'TriggerRun.event'),
    );
  }

  final String id;
  final String triggerId;

  /// `scheduled`, `manual` or `event`.
  final String reason;

  /// The event and items an event run is about.
  final TriggerRunEvent? event;
  final String? scheduledFor;
  final DateTime startedAt;
  final DateTime? finishedAt;

  /// `running`, `done` or `failed`.
  final String status;

  /// Why a failed run failed, in plain words.
  final String? error;

  bool get running => status == 'running';
  bool get failed => status == 'failed';
}

/// The Connector event a Trigger waits for.
class TriggerEventSource {
  const TriggerEventSource({
    required this.connectorId,
    required this.connectorName,
    required this.key,
    required this.label,
    required this.intervalMinutes,
    this.minutes,
  });

  factory TriggerEventSource.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    return TriggerEventSource(
      connectorId: data['connectorId']! as String,
      connectorName: data['connectorName']! as String,
      key: data['key']! as String,
      label: data['label']! as String,
      intervalMinutes: data['intervalMinutes']! as int,
      minutes: data['minutes'] as int?,
    );
  }

  final String connectorId;
  final String connectorName;
  final String key;

  /// The event's name with its minutes, such as "Event starts in 15 minutes".
  final String label;
  final int intervalMinutes;
  final int? minutes;
}

/// The named events of one Connector the Profile may use.
class ConnectorEvents {
  const ConnectorEvents({
    required this.connectorId,
    required this.connectorName,
    required this.events,
  });

  factory ConnectorEvents.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    return ConnectorEvents(
      connectorId: data['connectorId']! as String,
      connectorName: data['connectorName']! as String,
      events: (data['events']! as List<Object?>)
          .map(NamedEvent.fromJson)
          .toList(growable: false),
    );
  }

  final String connectorId;
  final String connectorName;
  final List<NamedEvent> events;
}

/// One event a Profile can pick for a Connector.
class NamedEvent {
  const NamedEvent({
    required this.key,
    required this.name,
    this.defaultMinutes,
    this.minMinutes,
    this.maxMinutes,
  });

  factory NamedEvent.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    final Map<String, Object?>? minutes =
        data['minutes'] as Map<String, Object?>?;
    return NamedEvent(
      key: data['key']! as String,
      name: data['name']! as String,
      defaultMinutes: minutes?['default'] as int?,
      minMinutes: minutes?['min'] as int?,
      maxMinutes: minutes?['max'] as int?,
    );
  }

  final String key;

  /// The name, with "N" where the minutes go.
  final String name;

  /// Set when the event takes a number of minutes.
  final int? defaultMinutes;
  final int? minMinutes;
  final int? maxMinutes;

  bool get takesMinutes => defaultMinutes != null;
}

/// The Connector event a Profile picked in the Add form, as the daemon takes it.
class TriggerEventChoice {
  const TriggerEventChoice({
    required this.connectorId,
    required this.key,
    required this.intervalMinutes,
    this.minutes,
  });

  final String connectorId;
  final String key;
  final int intervalMinutes;
  final int? minutes;

  Map<String, Object?> toJson() => <String, Object?>{
    'connectorId': connectorId,
    'key': key,
    'intervalMinutes': intervalMinutes,
    if (minutes != null) 'minutes': minutes,
  };
}

/// The fewest minutes between two checks of a polled event.
const int kMinPollMinutes = 5;

/// A Trigger of the signed-in Profile.
class Trigger {
  const Trigger({
    required this.id,
    required this.name,
    required this.agentId,
    required this.agentName,
    required this.instructions,
    required this.threadId,
    required this.createdAt,
    required this.updatedAt,
    this.time,
    this.event,
    this.nextRunAt,
    this.lastRun,
  });

  factory Trigger.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    final Map<String, Object?>? schedule =
        data['schedule'] as Map<String, Object?>?;
    if (schedule != null && schedule['kind'] != 'daily') {
      throw FormatException('Unknown schedule: ${schedule['kind']}');
    }
    if (schedule == null && data['event'] == null) {
      throw const FormatException('A Trigger has a schedule or an event.');
    }
    return Trigger(
      id: data['id']! as String,
      name: data['name']! as String,
      agentId: data['agentId']! as String,
      agentName: data['agentName']! as String,
      instructions: data['instructions']! as String,
      time: schedule?['time'] as String?,
      event: data['event'] == null
          ? null
          : TriggerEventSource.fromJson(data['event']),
      threadId: data['threadId']! as String,
      nextRunAt: data['nextRunAt'] == null
          ? null
          : DateTime.parse(data['nextRunAt']! as String),
      lastRun: data['lastRun'] == null
          ? null
          : TriggerRun.fromJson(data['lastRun']),
      createdAt: DateTime.parse(data['createdAt']! as String),
      updatedAt: DateTime.parse(data['updatedAt']! as String),
    );
  }

  final String id;
  final String name;
  final String agentId;
  final String agentName;
  final String instructions;

  /// The daily time, `HH:MM`, in the host's time zone; null for a Trigger
  /// that waits for a Connector event.
  final String? time;

  /// The Connector event it waits for; null for a scheduled Trigger.
  final TriggerEventSource? event;

  /// The Trigger's own Thread, where its runs go.
  final String threadId;

  /// When it runs next; null when nothing is due.
  final DateTime? nextRunAt;
  final TriggerRun? lastRun;
  final DateTime createdAt;
  final DateTime updatedAt;
}

/// `HH:MM` for a time of day.
String formatClock(int hour, int minute) =>
    '${hour.toString().padLeft(2, '0')}:${minute.toString().padLeft(2, '0')}';

const List<String> _weekdays = <String>[
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
  'Sun',
];

const List<String> _months = <String>[
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/// [moment] in the viewer's time zone, as "today 07:30", "tomorrow 07:30",
/// "yesterday 07:30" or "Sat 12 Dec 07:30", relative to [now].
String describeMoment(DateTime moment, {required DateTime now}) {
  final DateTime local = moment.toLocal();
  final DateTime today = DateTime(now.year, now.month, now.day);
  final DateTime day = DateTime(local.year, local.month, local.day);
  final int days = day.difference(today).inDays;
  final String clock = formatClock(local.hour, local.minute);
  return switch (days) {
    0 => 'today $clock',
    1 => 'tomorrow $clock',
    -1 => 'yesterday $clock',
    _ =>
      '${_weekdays[local.weekday - 1]} ${local.day} '
          '${_months[local.month - 1]} $clock',
  };
}

/// What the list and the Thread say [trigger] waits for: its daily time, or
/// its Connector event and how often it is checked.
String describeSource(Trigger trigger) {
  final TriggerEventSource? event = trigger.event;
  if (event == null) return 'daily ${trigger.time}';
  return '${event.connectorName}: ${event.label}, checked every '
      '${event.intervalMinutes} min';
}

/// What the list says about when [trigger] runs next.
String describeNextRun(Trigger trigger, {required DateTime now}) {
  if (trigger.event != null) return 'Next: when the event happens';
  final DateTime? next = trigger.nextRunAt;
  return next == null
      ? 'Next: nothing due'
      : 'Next: ${describeMoment(next, now: now)}';
}

/// What the list says about [trigger]'s last result.
String describeLastResult(Trigger trigger) {
  final TriggerRun? run = trigger.lastRun;
  if (run == null) return 'Never run';
  return switch (run.status) {
    'running' => 'Running',
    'failed' => 'Last run failed',
    _ => 'Last run done',
  };
}

/// What a run card says about when and why [reason] started a run.
String describeRunReason(
  String reason, {
  required String? scheduledFor,
  required DateTime startedAt,
  TriggerRunEvent? event,
}) {
  if (event != null) return event.name;
  if (reason != 'scheduled') return 'Run now';
  final DateTime due = scheduledFor == null
      ? startedAt.toLocal()
      : DateTime.parse(scheduledFor).toLocal();
  return 'Scheduled ${formatClock(due.hour, due.minute)}';
}
