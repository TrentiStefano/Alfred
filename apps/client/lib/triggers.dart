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

/// A Trigger of the signed-in Profile.
class Trigger {
  const Trigger({
    required this.id,
    required this.name,
    required this.agentId,
    required this.agentName,
    required this.instructions,
    required this.time,
    required this.threadId,
    required this.createdAt,
    required this.updatedAt,
    this.notify = 'always',
    this.showContent = false,
    this.nextRunAt,
    this.lastRun,
  });

  factory Trigger.fromJson(Object? value) {
    final Map<String, Object?> data = value! as Map<String, Object?>;
    final Map<String, Object?> schedule =
        data['schedule']! as Map<String, Object?>;
    if (schedule['kind'] != 'daily') {
      throw FormatException('Unknown schedule: ${schedule['kind']}');
    }
    return Trigger(
      id: data['id']! as String,
      name: data['name']! as String,
      agentId: data['agentId']! as String,
      agentName: data['agentName']! as String,
      instructions: data['instructions']! as String,
      time: schedule['time']! as String,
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

  /// The daily time, `HH:MM`, in the host's time zone.
  final String time;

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
