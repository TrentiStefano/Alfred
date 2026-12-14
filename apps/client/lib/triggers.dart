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
    if (!const <String>{
      'running',
      'waiting_approval',
      'done',
      'failed',
      'missed',
      'skipped',
    }.contains(status)) {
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

  /// `running`, `waiting_approval`, `done`, `failed`, `missed` (waiting for
  /// Run now or Skip) or `skipped`.
  final String status;

  /// Why a failed run failed, in plain words.
  final String? error;

  bool get running => status == 'running' || status == 'waiting_approval';
  bool get waitingApproval => status == 'waiting_approval';
  bool get failed => status == 'failed';
  bool get missed => status == 'missed';
  bool get skipped => status == 'skipped';
}

/// When a Trigger runs, in the host's time zone: one of `daily`, `weekdays`,
/// `monthly`, `yearly` and `once`.
class TriggerSchedule {
  const TriggerSchedule({
    required this.kind,
    this.time = '',
    this.every,
    this.days = const <int>[],
    this.months = const <int>[],
    this.day,
    this.month,
    this.date,
  });

  factory TriggerSchedule.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    final String kind = data['kind']! as String;
    List<int> numbers(String key) =>
        (data[key]! as List<Object?>).cast<int>().toList()..sort();
    return switch (kind) {
      'daily' => TriggerSchedule(kind: kind, time: data['time']! as String),
      'weekdays' => TriggerSchedule(
        kind: kind,
        time: data['time']! as String,
        days: numbers('days'),
      ),
      'monthly' => TriggerSchedule(
        kind: kind,
        time: data['time']! as String,
        months: numbers('months'),
        // An int, or "last" for the month's last day (null here).
        day: data['day'] is int ? data['day']! as int : null,
      ),
      'yearly' => TriggerSchedule(
        kind: kind,
        time: data['time']! as String,
        month: data['month']! as int,
        day: data['day']! as int,
      ),
      'once' => TriggerSchedule(
        kind: kind,
        time: data['time']! as String,
        date: data['date']! as String,
      ),
      'hourly' => TriggerSchedule(kind: kind, every: data['every']! as int),
      _ => throw FormatException('Unknown schedule: $kind'),
    };
  }

  final String kind;

  /// `HH:MM`; empty on an hourly schedule.
  final String time;

  /// The hours between runs of an hourly schedule, 1 to 12.
  final int? every;

  /// Weekdays, 1 (Monday) to 7 (Sunday).
  final List<int> days;

  /// Months, 1 to 12.
  final List<int> months;

  /// The day of the month; null on a monthly schedule means its last day.
  final int? day;

  /// The month of a yearly schedule.
  final int? month;

  /// `YYYY-MM-DD` of a once schedule.
  final String? date;

  Map<String, Object?> toJson() => switch (kind) {
    'weekdays' => <String, Object?>{'kind': kind, 'days': days, 'time': time},
    'monthly' => <String, Object?>{
      'kind': kind,
      'months': months,
      'day': day ?? 'last',
      'time': time,
    },
    'yearly' => <String, Object?>{
      'kind': kind,
      'month': month,
      'day': day,
      'time': time,
    },
    'once' => <String, Object?>{'kind': kind, 'date': date, 'time': time},
    'hourly' => <String, Object?>{'kind': kind, 'every': every},
    _ => <String, Object?>{'kind': kind, 'time': time},
  };

  /// How lists and headers word it: "daily 07:30", "Mon, Wed 07:30", ...
  String describe() => switch (kind) {
    'weekdays' => '${days.map((int d) => _weekdays[d - 1]).join(', ')} $time',
    'monthly' =>
      '${day == null ? 'last day' : 'day $day'} of '
          '${months.map((int m) => _months[m - 1]).join(', ')} $time',
    'yearly' => 'every year on $day ${_months[month! - 1]} $time',
    'once' => 'once on $date $time',
    'hourly' => every == 1 ? 'every hour' : 'every $every hours',
    _ => 'daily $time',
  };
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
    this.parameter,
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
      parameter: data['parameter'] as String?,
    );
  }

  /// The name the event was set up with, such as a tag; null for most events.
  final String? parameter;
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
    this.parameterLabel,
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
      parameterLabel:
          (data['parameter'] as Map<String, Object?>?)?['label'] as String?,
    );
  }

  /// Set when the event asks for a name, such as a tag: the field's label.
  final String? parameterLabel;

  bool get takesParameter => parameterLabel != null;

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
    this.parameter,
  });

  final String connectorId;
  final String key;
  final int intervalMinutes;
  final int? minutes;

  /// The name an event that asks for one was given, such as a tag.
  final String? parameter;

  Map<String, Object?> toJson() => <String, Object?>{
    'connectorId': connectorId,
    'key': key,
    'intervalMinutes': intervalMinutes,
    if (minutes != null) 'minutes': minutes,
    if (parameter != null) 'parameter': parameter,
  };
}

/// The Alfred event a Trigger waits for, such as "New Attachment (photos)".
class TriggerAlfredEvent {
  const TriggerAlfredEvent({required this.filter, required this.label});

  factory TriggerAlfredEvent.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    return TriggerAlfredEvent(
      filter: data['filter']! as String,
      label: data['label']! as String,
    );
  }

  /// `any`, `photos` or `pdfs`.
  final String filter;

  /// Such as "New Attachment (photos)".
  final String label;
}

/// The Alfred event a Profile picked in the Add form: "New Attachment" with
/// its type filter.
class TriggerAlfredEventChoice {
  const TriggerAlfredEventChoice({this.filter = 'any'});

  /// `any`, `photos` or `pdfs`.
  final String filter;

  Map<String, Object?> toJson() => <String, Object?>{
    'key': 'new_attachment',
    'filter': filter,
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
    this.postInMainChat = false,
    required this.threadId,
    required this.createdAt,
    required this.updatedAt,
    this.paused = false,
    this.finished = false,
    this.notify = 'always',
    this.showContent = false,
    this.schedule,
    this.event,
    this.alfredEvent,
    this.pausedReason,
    this.webhookPath,
    this.webhookToken,
    this.nextRunAt,
    this.lastRun,
  });

  factory Trigger.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    if (data['schedule'] == null &&
        data['event'] == null &&
        data['alfredEvent'] == null &&
        data['webhook'] == null) {
      throw const FormatException(
        'A Trigger has a schedule, an event or a webhook.',
      );
    }
    return Trigger(
      webhookPath:
          (data['webhook'] as Map<String, Object?>?)?['path'] as String?,
      webhookToken: data['webhookToken'] as String?,
      id: data['id']! as String,
      name: data['name']! as String,
      agentId: data['agentId']! as String,
      agentName: data['agentName']! as String,
      instructions: data['instructions']! as String,
      schedule: data['schedule'] == null
          ? null
          : TriggerSchedule.fromJson(data['schedule']),
      paused: data['paused'] as bool? ?? false,
      finished: data['finished'] as bool? ?? false,
      event: data['event'] == null
          ? null
          : TriggerEventSource.fromJson(data['event']),
      alfredEvent: data['alfredEvent'] == null
          ? null
          : TriggerAlfredEvent.fromJson(data['alfredEvent']),
      pausedReason: data['pausedReason'] as String?,
      postInMainChat: data['postInMainChat'] as bool? ?? false,
      threadId: data['threadId']! as String,
      notify: data['notify'] as String? ?? 'always',
      showContent: data['showContent'] as bool? ?? false,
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

  /// When it runs, in the host's time zone; null for a Trigger that waits
  /// for a Connector event.
  final TriggerSchedule? schedule;

  /// A paused Trigger never runs until it is resumed.
  final bool paused;

  /// A "once" Trigger that has run: nothing is left to do.
  final bool finished;

  /// The Connector event it waits for; null for a scheduled Trigger.
  final TriggerEventSource? event;

  /// The Alfred event it waits for, such as "New Attachment"; null otherwise.
  final TriggerAlfredEvent? alfredEvent;

  /// Why the Trigger paused itself, such as running too often; null when it
  /// was not paused or the Profile paused it.
  final String? pausedReason;

  /// Where a webhook Trigger is called, relative to the daemon's address;
  /// null for any other Trigger.
  final String? webhookPath;

  /// A webhook Trigger's token, only in the answer to creating it or to
  /// regenerating it: the daemon never shows it again.
  final String? webhookToken;

  bool get isWebhook => webhookPath != null;

  /// Whether finished runs also post a Trigger card in the Main Agent Thread.
  final bool postInMainChat;

  /// The Trigger's own Thread, where its runs go.
  final String threadId;

  /// When a finished run notifies: `always`, `agent` or `never`.
  final String notify;

  /// Whether a notification carries the reply or the Agent's `notify` text.
  final bool showContent;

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

/// What the list and the Thread say [trigger] waits for: its schedule, or
/// its Connector event and how often it is checked.
String describeSource(Trigger trigger) {
  final TriggerAlfredEvent? alfred = trigger.alfredEvent;
  if (alfred != null) return alfred.label;
  final TriggerEventSource? event = trigger.event;
  if (trigger.isWebhook) return 'when its webhook is called';
  if (event == null) return trigger.schedule?.describe() ?? '';
  return '${event.connectorName}: ${event.label}, checked every '
      '${event.intervalMinutes} min';
}

/// What the list says about when [trigger] runs next.
String describeNextRun(Trigger trigger, {required DateTime now}) {
  if (trigger.paused) return 'Next: paused';
  if (trigger.finished) return 'Finished, no next run';
  if (trigger.event != null || trigger.alfredEvent != null) {
    return 'Next: when the event happens';
  }
  if (trigger.isWebhook) return 'Next: when the webhook is called';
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
    'waiting_approval' => 'Waiting for Approval',
    'failed' => 'Last run failed',
    'missed' => 'Missed, waiting for you',
    'skipped' => 'Last run skipped',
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
