/// A Trigger and its runs, as the daemon lists them, and how the app words
/// their times and results.
library;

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
    );
  }

  final String id;
  final String triggerId;

  /// `scheduled` or `manual`.
  final String reason;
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

/// When a Trigger runs, in the host's time zone: one of `daily`, `weekdays`,
/// `monthly`, `yearly` and `once`.
class TriggerSchedule {
  const TriggerSchedule({
    required this.kind,
    required this.time,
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
      _ => throw FormatException('Unknown schedule: $kind'),
    };
  }

  final String kind;

  /// `HH:MM`.
  final String time;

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
    _ => 'daily $time',
  };
}

/// A Trigger of the signed-in Profile.
class Trigger {
  const Trigger({
    required this.id,
    required this.name,
    required this.agentId,
    required this.agentName,
    required this.instructions,
    required this.schedule,
    required this.threadId,
    required this.createdAt,
    required this.updatedAt,
    this.paused = false,
    this.finished = false,
    this.notify = 'always',
    this.showContent = false,
    this.nextRunAt,
    this.lastRun,
  });

  factory Trigger.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    return Trigger(
      id: data['id']! as String,
      name: data['name']! as String,
      agentId: data['agentId']! as String,
      agentName: data['agentName']! as String,
      instructions: data['instructions']! as String,
      schedule: TriggerSchedule.fromJson(data['schedule']),
      paused: data['paused'] as bool? ?? false,
      finished: data['finished'] as bool? ?? false,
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

  final TriggerSchedule schedule;

  /// A paused Trigger never runs until it is resumed.
  final bool paused;

  /// A "once" Trigger that has run: nothing is left to do.
  final bool finished;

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

/// What the list says about when [trigger] runs next.
String describeNextRun(Trigger trigger, {required DateTime now}) {
  if (trigger.paused) return 'Next: paused';
  if (trigger.finished) return 'Finished, no next run';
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
}) {
  if (reason != 'scheduled') return 'Run now';
  final DateTime due = scheduledFor == null
      ? startedAt.toLocal()
      : DateTime.parse(scheduledFor).toLocal();
  return 'Scheduled ${formatClock(due.hour, due.minute)}';
}
