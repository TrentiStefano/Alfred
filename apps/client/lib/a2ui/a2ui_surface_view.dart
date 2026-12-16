import 'dart:convert';

import 'package:material_ui/material_ui.dart';

import '../alfred_theme.dart';
import '../theme/theme_tokens.dart';

/// Declarative A2UI v1.0 inline Surface renderer styled with [AlfredTokens].
///
/// Interactive input controls mutate local `dataModel` state cleanly without
/// firing any Agent turn until a `Button` triggers [onAction].
class A2uiSurfaceView extends StatefulWidget {
  const A2uiSurfaceView({super.key, required this.surface, this.onAction});

  final Map<String, Object?> surface;
  final void Function(String actionName, Map<String, Object?> dataModel)?
  onAction;

  @override
  State<A2uiSurfaceView> createState() => _A2uiSurfaceViewState();
}

class _A2uiSurfaceViewState extends State<A2uiSurfaceView> {
  static const Set<String> _inputKinds = <String>{
    'TextField',
    'Checkbox',
    'Switch',
    'Select',
    'Slider',
    'DatePicker',
    'TimePicker',
  };

  late Map<String, Object?> _localDataModel;
  late Map<String, Object?> _lastServerDataModel;
  late String _lastServerDataModelJson;
  final Map<String, TextEditingController> _textControllers =
      <String, TextEditingController>{};

  @override
  void initState() {
    super.initState();
    final Map<String, Object?> initial = _extractDataModel(widget.surface);
    _localDataModel = _deepCopyMap(initial);
    _lastServerDataModel = _deepCopyMap(initial);
    _lastServerDataModelJson = jsonEncode(initial);
  }

  @override
  void didUpdateWidget(covariant A2uiSurfaceView oldWidget) {
    super.didUpdateWidget(oldWidget);
    final String? oldId = oldWidget.surface['surfaceId'] as String?;
    final String? nextId = widget.surface['surfaceId'] as String?;
    final Map<String, Object?> incoming = _extractDataModel(widget.surface);
    final String incomingJson = jsonEncode(incoming);

    if (oldId != nextId) {
      _disposeControllers();
      _localDataModel = _deepCopyMap(incoming);
      _lastServerDataModel = _deepCopyMap(incoming);
      _lastServerDataModelJson = incomingJson;
      return;
    }

    if (incomingJson != _lastServerDataModelJson) {
      _mergeServerChanges(_localDataModel, _lastServerDataModel, incoming);
      _lastServerDataModel = _deepCopyMap(incoming);
      _lastServerDataModelJson = incomingJson;
      for (final MapEntry<String, TextEditingController> entry
          in _textControllers.entries) {
        final int sep = entry.key.indexOf('::');
        if (sep < 0) continue;
        final String path = entry.key.substring(sep + 2);
        final String nextValue =
            _readPath(_localDataModel, path)?.toString() ?? '';
        if (entry.value.text != nextValue) {
          entry.value.value = entry.value.value.copyWith(
            text: nextValue,
            selection: TextSelection.collapsed(offset: nextValue.length),
            composing: TextRange.empty,
          );
        }
      }
    }
  }

  @override
  void dispose() {
    _disposeControllers();
    super.dispose();
  }

  void _disposeControllers() {
    for (final TextEditingController controller in _textControllers.values) {
      controller.dispose();
    }
    _textControllers.clear();
  }

  static void _mergeServerChanges(
    Map<String, Object?> local,
    Map<String, Object?> previousServer,
    Map<String, Object?> nextServer,
  ) {
    for (final String key in previousServer.keys) {
      if (!nextServer.containsKey(key)) {
        local.remove(key);
      }
    }
    for (final MapEntry<String, Object?> entry in nextServer.entries) {
      final String key = entry.key;
      if (!previousServer.containsKey(key) ||
          jsonEncode(previousServer[key]) != jsonEncode(entry.value)) {
        local[key] = _deepCopyValue(entry.value);
      }
    }
  }

  static Map<String, Object?> _extractDataModel(Map<String, Object?> surface) {
    final Object? raw = surface['dataModel'];
    if (raw is Map<String, Object?>) return raw;
    if (raw is Map) return Map<String, Object?>.from(raw);
    return const <String, Object?>{};
  }

  static Object? _deepCopyValue(Object? value) {
    if (value is Map) return _deepCopyMap(value);
    if (value is List) {
      return <Object?>[for (final Object? item in value) _deepCopyValue(item)];
    }
    return value;
  }

  static Map<String, Object?> _deepCopyMap(Map<Object?, Object?> raw) {
    return <String, Object?>{
      for (final MapEntry<Object?, Object?> entry in raw.entries)
        if (entry.key is String)
          entry.key! as String: _deepCopyValue(entry.value),
    };
  }

  static List<String> _pathSegments(String path) {
    return path
        .trim()
        .replaceFirst(RegExp(r'^/+'), '')
        .split(RegExp(r'[./]'))
        .where((String s) => s.isNotEmpty)
        .toList(growable: false);
  }

  Object? _readPath(Map<String, Object?> dataModel, String path) {
    final List<String> segments = _pathSegments(path);
    if (segments.isEmpty) return null;
    Object? cursor = dataModel;
    for (final String seg in segments) {
      if (cursor is Map && cursor.containsKey(seg)) {
        cursor = cursor[seg];
      } else {
        return null;
      }
    }
    return cursor;
  }

  void _writePath(Map<String, Object?> dataModel, String path, Object? value) {
    final List<String> segments = _pathSegments(path);
    if (segments.isEmpty) return;
    Map<String, Object?> cursor = dataModel;
    for (int i = 0; i < segments.length - 1; i++) {
      final String seg = segments[i];
      final Object? existing = cursor[seg];
      final Map<String, Object?> next = existing is Map
          ? _deepCopyMap(existing)
          : <String, Object?>{};
      cursor[seg] = next;
      cursor = next;
    }
    cursor[segments.last] = value;
  }

  void _setDataValue(String path, Object? value) {
    setState(() {
      _writePath(_localDataModel, path, value);
    });
  }

  String _resolveText(Object? raw, Map<String, Object?> dataModel) {
    if (raw is String) return raw;
    if (raw is Map && raw['path'] is String) {
      return _readPath(dataModel, raw['path']! as String)?.toString() ?? '';
    }
    return '';
  }

  TextEditingController _controllerFor(String id, String path) {
    final String key = '$id::$path';
    return _textControllers.putIfAbsent(
      key,
      () => TextEditingController(
        text: _readPath(_localDataModel, path)?.toString() ?? '',
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final String? rootId = widget.surface['root'] as String?;
    final List<Object?> rawComponents =
        (widget.surface['components'] as List<Object?>?) ?? const <Object?>[];

    final Map<String, Map<String, Object?>> byId =
        <String, Map<String, Object?>>{};
    for (final Object? item in rawComponents) {
      if (item is Map) {
        final Map<String, Object?> comp = Map<String, Object?>.from(item);
        final String? id = comp['id'] as String?;
        if (id != null) byId[id] = comp;
      }
    }

    if (rootId == null || !byId.containsKey(rootId)) {
      return const SizedBox.shrink();
    }

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: _buildNode(context, rootId, byId, _localDataModel, <String>{}),
    );
  }

  List<Widget> _childWidgets(
    BuildContext context,
    Map<String, Object?> comp,
    Map<String, Map<String, Object?>> byId,
    Map<String, Object?> dataModel,
    Set<String> visited,
  ) {
    final List<Object?> childIds =
        (comp['children'] as List<Object?>?) ?? const <Object?>[];
    return <Widget>[
      for (final Object? childId in childIds)
        if (childId is String)
          _buildNode(context, childId, byId, dataModel, visited),
    ];
  }

  Widget _buildNode(
    BuildContext context,
    String id,
    Map<String, Map<String, Object?>> byId,
    Map<String, Object?> dataModel,
    Set<String> visited,
  ) {
    if (visited.contains(id)) return const SizedBox.shrink();
    final Map<String, Object?>? comp = byId[id];
    if (comp == null) return const SizedBox.shrink();

    final Set<String> nextVisited = <String>{...visited, id};
    final String kind = comp['component'] as String? ?? '';
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;

    if (_inputKinds.contains(kind)) {
      final String path = comp['path'] as String? ?? '';
      if (path.isEmpty) return const SizedBox.shrink();
      return _buildInputNode(
        context: context,
        kind: kind,
        id: id,
        path: path,
        comp: comp,
        dataModel: dataModel,
        tokens: tokens,
        textTheme: textTheme,
      );
    }

    switch (kind) {
      case 'Column':
        final double gap = (comp['gap'] as num?)?.toDouble() ?? 8;
        final List<Widget> children = _childWidgets(
          context,
          comp,
          byId,
          dataModel,
          nextVisited,
        );
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: _withVerticalGap(children, gap),
        );

      case 'Row':
        final double gap = (comp['gap'] as num?)?.toDouble() ?? 8;
        return Wrap(
          spacing: gap,
          runSpacing: gap,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: _childWidgets(context, comp, byId, dataModel, nextVisited),
        );

      case 'Card':
        final String? title = comp['title'] as String?;
        final String? childId = comp['child'] as String?;
        return Card(
          color: tokens.surfaceElevated,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.card),
            side: BorderSide(color: tokens.border),
          ),
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                if (title != null && title.isNotEmpty) ...<Widget>[
                  Text(
                    title,
                    style: textTheme.titleSmall?.copyWith(
                      color: tokens.textPrimary,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 10),
                ],
                if (childId != null)
                  _buildNode(context, childId, byId, dataModel, nextVisited),
              ],
            ),
          ),
        );

      case 'Text':
        final String text = _resolveText(comp['text'], dataModel);
        final String variant = comp['variant'] as String? ?? 'body';
        final TextStyle? style = switch (variant) {
          'headline' => textTheme.titleLarge?.copyWith(
            color: tokens.textPrimary,
            fontWeight: FontWeight.w700,
          ),
          'title' => textTheme.titleMedium?.copyWith(
            color: tokens.textPrimary,
            fontWeight: FontWeight.w600,
          ),
          'caption' => textTheme.bodySmall?.copyWith(
            color: tokens.textSecondary,
          ),
          _ => textTheme.bodyMedium?.copyWith(color: tokens.textPrimary),
        };
        return Text(text, style: style);

      case 'Markdown':
        final String text = _resolveText(comp['text'], dataModel);
        return SelectableText.rich(
          _parseInlineMarkdown(
            text,
            textTheme.bodyMedium?.copyWith(color: tokens.textPrimary) ??
                TextStyle(color: tokens.textPrimary),
            tokens,
          ),
        );

      case 'Badge':
        final String text = _resolveText(comp['text'], dataModel);
        final String tone = comp['tone'] as String? ?? 'neutral';
        final Color fg = switch (tone) {
          'accent' => tokens.accent,
          'success' => tokens.success,
          'warning' => tokens.warning,
          'danger' => tokens.danger,
          _ => tokens.textSecondary,
        };
        final Color bg = fg.withValues(alpha: 0.14);
        return Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
          decoration: BoxDecoration(
            color: bg,
            borderRadius: BorderRadius.circular(AlfredRadii.capsule),
            border: Border.all(color: fg.withValues(alpha: 0.35)),
          ),
          child: Text(
            text,
            style: textTheme.labelSmall?.copyWith(
              color: fg,
              fontWeight: FontWeight.w600,
            ),
          ),
        );

      case 'Button':
        final String label = _resolveText(comp['label'], dataModel);
        final bool primary = comp['primary'] as bool? ?? false;
        final Map<String, Object?>? action = comp['action'] is Map
            ? Map<String, Object?>.from(comp['action']! as Map)
            : null;
        final String? actionName = action?['name'] as String?;
        void handlePressed() {
          if (actionName != null) {
            widget.onAction?.call(actionName, _deepCopyMap(_localDataModel));
          }
        }
        return primary
            ? FilledButton(
                onPressed: actionName == null ? null : handlePressed,
                style: FilledButton.styleFrom(
                  backgroundColor: tokens.accent,
                  foregroundColor: tokens.accentContrast,
                ),
                child: Text(label),
              )
            : OutlinedButton(
                onPressed: actionName == null ? null : handlePressed,
                style: OutlinedButton.styleFrom(
                  foregroundColor: tokens.textPrimary,
                  side: BorderSide(color: tokens.borderStrong),
                ),
                child: Text(label),
              );

      default:
        return const SizedBox.shrink();
    }
  }

  Widget _buildInputNode({
    required BuildContext context,
    required String kind,
    required String id,
    required String path,
    required Map<String, Object?> comp,
    required Map<String, Object?> dataModel,
    required AlfredTokens tokens,
    required TextTheme textTheme,
  }) {
    switch (kind) {
      case 'TextField':
        final String? label = comp['label'] as String?;
        final String? placeholder = comp['placeholder'] as String?;
        final bool multiline = comp['multiline'] as bool? ?? false;
        final TextEditingController controller = _controllerFor(id, path);
        return TextField(
          controller: controller,
          maxLines: multiline ? null : 1,
          minLines: multiline ? 3 : 1,
          style: textTheme.bodyMedium?.copyWith(color: tokens.textPrimary),
          decoration: InputDecoration(
            labelText: label,
            hintText: placeholder,
            isDense: true,
            border: OutlineInputBorder(
              borderSide: BorderSide(color: tokens.borderStrong),
            ),
          ),
          onChanged: (String value) => _setDataValue(path, value),
        );

      case 'Checkbox':
        final String label = comp['label'] as String? ?? '';
        final bool checked = _readPath(dataModel, path) == true;
        return CheckboxListTile(
          value: checked,
          dense: true,
          contentPadding: EdgeInsets.zero,
          controlAffinity: ListTileControlAffinity.leading,
          activeColor: tokens.accent,
          title: Text(
            label,
            style: textTheme.bodyMedium?.copyWith(color: tokens.textPrimary),
          ),
          onChanged: (bool? next) => _setDataValue(path, next ?? false),
        );

      case 'Switch':
        final String label = comp['label'] as String? ?? '';
        final bool enabled = _readPath(dataModel, path) == true;
        return SwitchListTile(
          value: enabled,
          dense: true,
          contentPadding: EdgeInsets.zero,
          activeThumbColor: tokens.accent,
          title: Text(
            label,
            style: textTheme.bodyMedium?.copyWith(color: tokens.textPrimary),
          ),
          onChanged: (bool next) => _setDataValue(path, next),
        );

      case 'Select':
        final String? label = comp['label'] as String?;
        final List<Object?> rawOptions =
            (comp['options'] as List<Object?>?) ?? const <Object?>[];
        final List<({String value, String label})> options =
            <({String value, String label})>[
              for (final Object? item in rawOptions)
                if (item is Map &&
                    item['value'] is String &&
                    item['label'] is String)
                  (
                    value: item['value']! as String,
                    label: item['label']! as String,
                  ),
            ];
        if (options.isEmpty) return const SizedBox.shrink();
        final Object? currentRaw = _readPath(dataModel, path);
        final String? currentValue =
            currentRaw is String &&
                options.any(
                  (({String value, String label}) opt) =>
                      opt.value == currentRaw,
                )
            ? currentRaw
            : null;
        return DropdownButtonFormField<String>(
          key: ValueKey<String?>('select::$id::$currentValue'),
          initialValue: currentValue,
          isExpanded: true,
          decoration: InputDecoration(
            labelText: label,
            isDense: true,
            border: OutlineInputBorder(
              borderSide: BorderSide(color: tokens.borderStrong),
            ),
          ),
          items: <DropdownMenuItem<String>>[
            for (final ({String value, String label}) opt in options)
              DropdownMenuItem<String>(
                value: opt.value,
                child: Text(opt.label, overflow: TextOverflow.ellipsis),
              ),
          ],
          onChanged: (String? next) {
            if (next != null) _setDataValue(path, next);
          },
        );

      case 'Slider':
        final String? label = comp['label'] as String?;
        final double minVal = (comp['min'] as num?)?.toDouble() ?? 0;
        final double rawMax = (comp['max'] as num?)?.toDouble() ?? 100;
        final double maxVal = rawMax > minVal ? rawMax : minVal + 1;
        final double? step = (comp['step'] as num?)?.toDouble();
        int? divisions;
        if (step != null && step > 0) {
          final int count = ((maxVal - minVal) / step).round();
          if (count >= 1 && count <= 200) divisions = count;
        }
        final Object? rawValObj = _readPath(dataModel, path);
        final double rawVal = rawValObj is num ? rawValObj.toDouble() : minVal;
        final double currentVal = rawVal.clamp(minVal, maxVal);
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: <Widget>[
                if (label != null && label.isNotEmpty) ...<Widget>[
                  Flexible(
                    child: Text(
                      label,
                      overflow: TextOverflow.ellipsis,
                      style: textTheme.bodySmall?.copyWith(
                        color: tokens.textSecondary,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                ],
                Text(
                  currentVal == currentVal.roundToDouble()
                      ? currentVal.toInt().toString()
                      : currentVal.toStringAsFixed(1),
                  style: textTheme.labelMedium?.copyWith(
                    color: tokens.textPrimary,
                  ),
                ),
              ],
            ),
            Slider(
              value: currentVal,
              min: minVal,
              max: maxVal,
              divisions: divisions,
              activeColor: tokens.accent,
              onChanged: (double next) => _setDataValue(path, next),
            ),
          ],
        );

      case 'DatePicker':
        final String? label = comp['label'] as String?;
        final String current = _readPath(dataModel, path)?.toString() ?? '';
        return _PickerField(
          label: label,
          valueText: current.isEmpty ? 'Select date' : current,
          icon: Icons.calendar_today_outlined,
          tokens: tokens,
          textTheme: textTheme,
          onPressed: () async {
            final DateTime initial =
                DateTime.tryParse(current) ?? DateTime.now();
            final DateTime? picked = await showDatePicker(
              context: context,
              initialDate: initial,
              firstDate: DateTime(1900),
              lastDate: DateTime(2100),
            );
            if (picked == null || !mounted) return;
            final String formatted =
                '${picked.year.toString().padLeft(4, '0')}-'
                '${picked.month.toString().padLeft(2, '0')}-'
                '${picked.day.toString().padLeft(2, '0')}';
            _setDataValue(path, formatted);
          },
        );

      case 'TimePicker':
        final String? label = comp['label'] as String?;
        final String current = _readPath(dataModel, path)?.toString() ?? '';
        return _PickerField(
          label: label,
          valueText: current.isEmpty ? 'Select time' : current,
          icon: Icons.access_time_outlined,
          tokens: tokens,
          textTheme: textTheme,
          onPressed: () async {
            final TimeOfDay initial = _parseTimeOfDay(current);
            final TimeOfDay? picked = await showTimePicker(
              context: context,
              initialTime: initial,
            );
            if (picked == null || !mounted) return;
            final String formatted =
                '${picked.hour.toString().padLeft(2, '0')}:'
                '${picked.minute.toString().padLeft(2, '0')}';
            _setDataValue(path, formatted);
          },
        );

      default:
        return const SizedBox.shrink();
    }
  }

  TimeOfDay _parseTimeOfDay(String raw) {
    final List<String> parts = raw.split(':');
    if (parts.length >= 2) {
      final int? hour = int.tryParse(parts[0]);
      final int? minute = int.tryParse(parts[1]);
      if (hour != null &&
          minute != null &&
          hour >= 0 &&
          hour <= 23 &&
          minute >= 0 &&
          minute <= 59) {
        return TimeOfDay(hour: hour, minute: minute);
      }
    }
    return TimeOfDay.now();
  }

  TextSpan _parseInlineMarkdown(
    String input,
    TextStyle baseStyle,
    AlfredTokens tokens,
  ) {
    final List<InlineSpan> spans = <InlineSpan>[];
    final RegExp pattern = RegExp(r'(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)');
    int index = 0;
    for (final RegExpMatch match in pattern.allMatches(input)) {
      if (match.start > index) {
        spans.add(TextSpan(text: input.substring(index, match.start)));
      }
      final String token = match.group(0)!;
      if (token.startsWith('**') && token.endsWith('**')) {
        spans.add(
          TextSpan(
            text: token.substring(2, token.length - 2),
            style: const TextStyle(fontWeight: FontWeight.w700),
          ),
        );
      } else if (token.startsWith('*') && token.endsWith('*')) {
        spans.add(
          TextSpan(
            text: token.substring(1, token.length - 1),
            style: const TextStyle(fontStyle: FontStyle.italic),
          ),
        );
      } else if (token.startsWith('`') && token.endsWith('`')) {
        spans.add(
          TextSpan(
            text: token.substring(1, token.length - 1),
            style: TextStyle(
              fontFamily: tokens.monoFontFamily,
              backgroundColor: tokens.surface,
            ),
          ),
        );
      }
      index = match.end;
    }
    if (index < input.length) {
      spans.add(TextSpan(text: input.substring(index)));
    }
    return TextSpan(style: baseStyle, children: spans);
  }

  List<Widget> _withVerticalGap(List<Widget> items, double gap) {
    if (items.length <= 1 || gap <= 0) return items;
    final List<Widget> out = <Widget>[];
    for (int i = 0; i < items.length; i++) {
      if (i > 0) out.add(SizedBox(height: gap));
      out.add(items[i]);
    }
    return out;
  }
}

class _PickerField extends StatelessWidget {
  const _PickerField({
    required this.label,
    required this.valueText,
    required this.icon,
    required this.tokens,
    required this.textTheme,
    required this.onPressed,
  });

  final String? label;
  final String valueText;
  final IconData icon;
  final AlfredTokens tokens;
  final TextTheme textTheme;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    return OutlinedButton.icon(
      onPressed: onPressed,
      icon: Icon(icon, size: 18),
      style: OutlinedButton.styleFrom(
        alignment: Alignment.centerLeft,
        foregroundColor: tokens.textPrimary,
        side: BorderSide(color: tokens.borderStrong),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
      ),
      label: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: <Widget>[
          if (label != null && label!.isNotEmpty) ...<Widget>[
            Flexible(
              child: Text(
                label!,
                overflow: TextOverflow.ellipsis,
                style: textTheme.bodySmall?.copyWith(
                  color: tokens.textSecondary,
                ),
              ),
            ),
            const SizedBox(width: 8),
          ],
          Flexible(
            child: Text(
              valueText,
              overflow: TextOverflow.ellipsis,
              style: textTheme.bodyMedium?.copyWith(color: tokens.textPrimary),
            ),
          ),
        ],
      ),
    );
  }
}
