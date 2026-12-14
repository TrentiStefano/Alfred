import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'triggers.dart';

const List<String> _kinds = <String>[
  'hourly',
  'daily',
  'weekdays',
  'monthly',
  'yearly',
  'once',
];

const Map<String, String> _kindLabels = <String, String>{
  'hourly': 'Every few hours',
  'daily': 'Every day',
  'weekdays': 'On chosen weekdays',
  'monthly': 'On a day of chosen months',
  'yearly': 'Every year on a date',
  'once': 'Once',
};

const List<String> _weekdayNames = <String>[
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
  'Sun',
];

const List<String> _monthNames = <String>[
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

String _dateText(DateTime date) =>
    '${date.year.toString().padLeft(4, '0')}-'
    '${date.month.toString().padLeft(2, '0')}-'
    '${date.day.toString().padLeft(2, '0')}';

/// The schedule part of the Trigger form: pick a kind (daily, weekdays,
/// monthly, yearly, once) and fill in what it needs. Reports the schedule
/// through [onChanged], or null while what is chosen is incomplete.
class TriggerScheduleFields extends StatefulWidget {
  const TriggerScheduleFields({
    super.key,
    required this.onChanged,
    this.initial,
    this.showErrors = false,
    this.clock = DateTime.now,
  });

  final TriggerSchedule? initial;
  final ValueChanged<TriggerSchedule?> onChanged;

  /// Whether to say what is missing, once the Profile tried to save.
  final bool showErrors;
  final DateTime Function() clock;

  @override
  State<TriggerScheduleFields> createState() => _TriggerScheduleFieldsState();
}

class _TriggerScheduleFieldsState extends State<TriggerScheduleFields> {
  late String _kind;
  late TimeOfDay _time;
  late Set<int> _days;
  late Set<int> _months;

  /// The monthly day; null is the last day.
  late int? _monthlyDay;
  late int _yearMonth;
  late int _yearDay;
  late DateTime _date;
  late int _every;

  @override
  void initState() {
    super.initState();
    final TriggerSchedule? initial = widget.initial;
    final DateTime now = widget.clock();
    _kind = initial?.kind ?? 'daily';
    final String initialTime = initial?.time ?? '';
    final List<String> clock = (initialTime.isEmpty ? '08:00' : initialTime)
        .split(':');
    _every = initial?.every ?? 4;
    _time = TimeOfDay(hour: int.parse(clock[0]), minute: int.parse(clock[1]));
    _days = <int>{...?initial?.days};
    _months = <int>{...?initial?.months};
    _monthlyDay = initial?.kind == 'monthly' ? initial?.day : 1;
    _yearMonth = initial?.month ?? now.month;
    _yearDay = initial?.kind == 'yearly' ? initial!.day! : now.day;
    _date =
        (initial?.date == null ? null : DateTime.tryParse(initial!.date!)) ??
        DateTime(now.year, now.month, now.day + 1);
    if (initial == null) {
      // Start on something sensible rather than nothing.
      _days = <int>{1, 2, 3, 4, 5};
      _months = <int>{now.month};
    }
    if (_days.isEmpty) _days = <int>{1, 2, 3, 4, 5};
    if (_months.isEmpty) _months = <int>{now.month};
  }

  String get _timeText => formatClock(_time.hour, _time.minute);

  TriggerSchedule? get _schedule => switch (_kind) {
    'hourly' => TriggerSchedule(kind: _kind, every: _every),
    'weekdays' =>
      _days.isEmpty
          ? null
          : TriggerSchedule(
              kind: _kind,
              time: _timeText,
              days: (_days.toList()..sort()),
            ),
    'monthly' =>
      _months.isEmpty
          ? null
          : TriggerSchedule(
              kind: _kind,
              time: _timeText,
              months: (_months.toList()..sort()),
              day: _monthlyDay,
            ),
    'yearly' => TriggerSchedule(
      kind: _kind,
      time: _timeText,
      month: _yearMonth,
      day: _yearDay,
    ),
    'once' => TriggerSchedule(
      kind: _kind,
      time: _timeText,
      date: _dateText(_date),
    ),
    _ => TriggerSchedule(kind: 'daily', time: _timeText),
  };

  void _changed(VoidCallback change) {
    setState(change);
    widget.onChanged(_schedule);
  }

  Future<void> _pickTime() async {
    final TimeOfDay? picked = await showTimePicker(
      context: context,
      initialTime: _time,
    );
    if (picked != null) _changed(() => _time = picked);
  }

  Future<void> _pickDate() async {
    final DateTime today = widget.clock();
    final DateTime first = DateTime(today.year, today.month, today.day);
    final DateTime? picked = await showDatePicker(
      context: context,
      initialDate: _date.isBefore(first) ? first : _date,
      firstDate: first,
      lastDate: DateTime(today.year + 10),
    );
    if (picked != null) _changed(() => _date = picked);
  }

  String get _timeLabel => switch (_kind) {
    'daily' => 'Every day at $_timeText',
    _ => 'At $_timeText',
  };

  Widget _chips({
    required String keyPrefix,
    required List<String> names,
    required Set<int> selected,
  }) {
    return Wrap(
      spacing: 8,
      runSpacing: 4,
      children: <Widget>[
        for (int i = 0; i < names.length; i++)
          FilterChip(
            key: ValueKey<String>('$keyPrefix-${i + 1}'),
            label: Text(names[i]),
            selected: selected.contains(i + 1),
            onSelected: (bool on) => _changed(
              () => on ? selected.add(i + 1) : selected.remove(i + 1),
            ),
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final TextStyle? errorStyle = theme.textTheme.bodySmall?.copyWith(
      color: theme.colorScheme.error,
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        DropdownButtonFormField<String>(
          key: const ValueKey<String>('trigger-kind'),
          initialValue: _kind,
          isExpanded: true,
          decoration: const InputDecoration(labelText: 'Runs'),
          items: <DropdownMenuItem<String>>[
            for (final String kind in _kinds)
              DropdownMenuItem<String>(
                value: kind,
                child: Text(_kindLabels[kind]!),
              ),
          ],
          onChanged: (String? kind) {
            if (kind != null) _changed(() => _kind = kind);
          },
        ),
        const SizedBox(height: 12),
        if (_kind == 'hourly') ...<Widget>[
          DropdownButtonFormField<int>(
            key: const ValueKey<String>('trigger-every'),
            initialValue: _every,
            isExpanded: true,
            decoration: const InputDecoration(
              labelText: 'Every',
              helperText: 'On the hour, counted from midnight.',
            ),
            items: <DropdownMenuItem<int>>[
              for (int n = 1; n <= 12; n++)
                DropdownMenuItem<int>(
                  value: n,
                  child: Text(n == 1 ? '1 hour' : '$n hours'),
                ),
            ],
            onChanged: (int? n) {
              if (n != null) _changed(() => _every = n);
            },
          ),
        ],
        if (_kind == 'weekdays') ...<Widget>[
          _chips(
            keyPrefix: 'trigger-weekday',
            names: _weekdayNames,
            selected: _days,
          ),
          if (widget.showErrors && _days.isEmpty)
            Text('Choose at least one weekday.', style: errorStyle),
          const SizedBox(height: 12),
        ],
        if (_kind == 'monthly') ...<Widget>[
          _chips(
            keyPrefix: 'trigger-month',
            names: _monthNames,
            selected: _months,
          ),
          if (widget.showErrors && _months.isEmpty)
            Text('Choose at least one month.', style: errorStyle),
          const SizedBox(height: 12),
          DropdownButtonFormField<int?>(
            key: const ValueKey<String>('trigger-day'),
            initialValue: _monthlyDay,
            isExpanded: true,
            decoration: const InputDecoration(
              labelText: 'Day of the month',
              helperText: 'A month without that day runs on its last day.',
            ),
            items: <DropdownMenuItem<int?>>[
              for (int day = 1; day <= 31; day++)
                DropdownMenuItem<int?>(value: day, child: Text('$day')),
              const DropdownMenuItem<int?>(
                value: null,
                child: Text('Last day'),
              ),
            ],
            onChanged: (int? day) => _changed(() => _monthlyDay = day),
          ),
          const SizedBox(height: 12),
        ],
        if (_kind == 'yearly') ...<Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: DropdownButtonFormField<int>(
                  key: const ValueKey<String>('trigger-year-month'),
                  initialValue: _yearMonth,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: 'Month'),
                  items: <DropdownMenuItem<int>>[
                    for (int m = 1; m <= 12; m++)
                      DropdownMenuItem<int>(
                        value: m,
                        child: Text(_monthNames[m - 1]),
                      ),
                  ],
                  onChanged: (int? m) {
                    if (m != null) _changed(() => _yearMonth = m);
                  },
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: DropdownButtonFormField<int>(
                  key: const ValueKey<String>('trigger-year-day'),
                  initialValue: _yearDay,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: 'Day'),
                  items: <DropdownMenuItem<int>>[
                    for (int d = 1; d <= 31; d++)
                      DropdownMenuItem<int>(value: d, child: Text('$d')),
                  ],
                  onChanged: (int? d) {
                    if (d != null) _changed(() => _yearDay = d);
                  },
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
        ],
        if (_kind == 'once') ...<Widget>[
          OutlinedButton.icon(
            key: const ValueKey<String>('trigger-date'),
            icon: const Icon(PhosphorIconsLight.calendarBlank),
            label: Text('On ${_dateText(_date)}'),
            onPressed: () => unawaited(_pickDate()),
          ),
          const SizedBox(height: 12),
        ],
        if (_kind != 'hourly')
          OutlinedButton.icon(
            key: const ValueKey<String>('trigger-time'),
            icon: const Icon(PhosphorIconsLight.clock),
            label: Text(_timeLabel),
            onPressed: () => unawaited(_pickTime()),
          ),
      ],
    );
  }
}
