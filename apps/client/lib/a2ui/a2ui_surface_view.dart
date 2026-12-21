import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:material_ui/material_ui.dart';

import '../alfred_theme.dart';
import '../theme/theme_tokens.dart';
import 'a2ui_rich_widgets.dart';
import 'external_link_opener.dart';

/// Shared live state controller synchronizing `dataModel` edits, server
/// `ui_update` deltas, and local UI state (`Tabs`, `Accordion`) across inline
/// and expanded views of the same A2UI `surfaceId`.
class A2uiSurfaceController extends ChangeNotifier {
  A2uiSurfaceController(Map<String, Object?> initialSurface)
    : _surface = initialSurface {
    final Map<String, Object?> initial = extractDataModel(initialSurface);
    _dataModel = deepCopyMap(initial);
    _lastServerDataModel = deepCopyMap(initial);
    _lastServerDataModelJson = jsonEncode(initial);
    _lastSurfaceJson = jsonEncode(initialSurface);
  }

  Map<String, Object?> _surface;
  late Map<String, Object?> _dataModel;
  late Map<String, Object?> _lastServerDataModel;
  late String _lastServerDataModelJson;
  late String _lastSurfaceJson;
  final Map<String, int> tabIndices = <String, int>{};
  final Map<String, Set<int>> expandedAccordionItems = <String, Set<int>>{};
  final Map<String, A2uiTableState> tableStates = <String, A2uiTableState>{};

  /// Items the Profile selected on this device, by component id. Local to this
  /// device: it is never written to the Surface and is what spoken references
  /// such as "these two" resolve against.
  final Map<String, Set<String>> selections = <String, Set<String>>{};

  Map<String, Object?> get surface => _surface;
  Map<String, Object?> get dataModel => _dataModel;

  /// Applies a newer Surface definition / `dataModel` snapshot from the server
  /// without clobbering locally edited keys that the server left unchanged.
  void updateFromServer(Map<String, Object?> nextSurface) {
    final String nextSurfaceJson = jsonEncode(nextSurface);
    final String? oldId = _surface['surfaceId'] as String?;
    final String? nextId = nextSurface['surfaceId'] as String?;
    final Map<String, Object?> incoming = extractDataModel(nextSurface);
    final String incomingJson = jsonEncode(incoming);

    if (oldId != nextId) {
      tabIndices.clear();
      expandedAccordionItems.clear();
      tableStates.clear();
      selections.clear();
      _surface = nextSurface;
      _dataModel = deepCopyMap(incoming);
      _lastServerDataModel = deepCopyMap(incoming);
      _lastServerDataModelJson = incomingJson;
      _lastSurfaceJson = nextSurfaceJson;
      notifyListeners();
      return;
    }

    bool changed = nextSurfaceJson != _lastSurfaceJson;
    if (incomingJson != _lastServerDataModelJson) {
      mergeServerChanges(_dataModel, _lastServerDataModel, incoming);
      _lastServerDataModel = deepCopyMap(incoming);
      _lastServerDataModelJson = incomingJson;
      changed = true;
    }
    _surface = nextSurface;
    _lastSurfaceJson = nextSurfaceJson;
    if (changed) {
      notifyListeners();
    }
  }

  void setPathValue(String path, Object? value) {
    writePath(_dataModel, path, value);
    notifyListeners();
  }

  void setTabIndex(String componentId, int index) {
    if (tabIndices[componentId] == index) return;
    tabIndices[componentId] = index;
    notifyListeners();
  }

  void toggleAccordionItem(String componentId, int index, Set<int> initial) {
    final Set<int> expanded = expandedAccordionItems.putIfAbsent(
      componentId,
      () => Set<int>.of(initial),
    );
    if (!expanded.remove(index)) {
      expanded.add(index);
    }
    notifyListeners();
  }

  void toggleSelection(String componentId, String itemId) {
    final Set<String> selected = selections.putIfAbsent(
      componentId,
      () => <String>{},
    );
    if (!selected.remove(itemId)) selected.add(itemId);
    notifyListeners();
  }

  /// A stable id for each table row: its own `id` when it has one, else `#index`.
  static List<String> tableRowIds(List<Map<String, Object?>> rows) {
    return <String>[
      for (int i = 0; i < rows.length; i++)
        switch (rows[i]['id']) {
          final String own when own.isNotEmpty => own,
          final num own =>
            own is int || own == own.truncate()
                ? own.truncate().toString()
                : own.toString(),
          _ => '#$i',
        },
    ];
  }

  void setTableState(String componentId, A2uiTableState state) {
    if (tableStates[componentId] == state) return;
    tableStates[componentId] = state;
    notifyListeners();
  }

  Map<String, Object?> snapshotDataModel() => deepCopyMap(_dataModel);

  static Map<String, Object?> extractDataModel(Map<String, Object?> surface) {
    final Object? raw = surface['dataModel'];
    if (raw is Map<String, Object?>) return raw;
    if (raw is Map) return Map<String, Object?>.from(raw);
    return const <String, Object?>{};
  }

  static void mergeServerChanges(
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
      final Object? prevVal = previousServer[key];
      final Object? nextVal = entry.value;
      if (prevVal is Map && nextVal is Map && local[key] is Map) {
        final Map<String, Object?> nestedLocal = deepCopyMap(
          local[key]! as Map,
        );
        mergeServerChanges(
          nestedLocal,
          deepCopyMap(prevVal),
          deepCopyMap(nextVal),
        );
        local[key] = nestedLocal;
      } else if (!previousServer.containsKey(key) ||
          jsonEncode(prevVal) != jsonEncode(nextVal)) {
        local[key] = deepCopyValue(nextVal);
      }
    }
  }

  static Object? deepCopyValue(Object? value) {
    if (value is Map) return deepCopyMap(value);
    if (value is List) {
      return <Object?>[for (final Object? item in value) deepCopyValue(item)];
    }
    return value;
  }

  static Map<String, Object?> deepCopyMap(Map<Object?, Object?> raw) {
    return <String, Object?>{
      for (final MapEntry<Object?, Object?> entry in raw.entries)
        if (entry.key is String)
          entry.key! as String: deepCopyValue(entry.value),
    };
  }

  static List<String> pathSegments(String path) {
    return path
        .trim()
        .replaceFirst(RegExp(r'^/+'), '')
        .split(RegExp(r'[./]'))
        .where((String s) => s.isNotEmpty)
        .toList(growable: false);
  }

  static Object? readPath(Map<String, Object?> dataModel, String path) {
    final List<String> segments = pathSegments(path);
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

  static void writePath(
    Map<String, Object?> dataModel,
    String path,
    Object? value,
  ) {
    final List<String> segments = pathSegments(path);
    if (segments.isEmpty) return;
    Map<String, Object?> cursor = dataModel;
    for (int i = 0; i < segments.length - 1; i++) {
      final String seg = segments[i];
      final Object? existing = cursor[seg];
      final Map<String, Object?> next = existing is Map
          ? deepCopyMap(existing)
          : <String, Object?>{};
      cursor[seg] = next;
      cursor = next;
    }
    cursor[segments.last] = value;
  }
}

/// Declarative A2UI v1.0 inline Surface renderer styled with [AlfredTokens].
///
/// Interactive input controls mutate local `dataModel` state cleanly without
/// firing any Agent turn until a `Button` triggers [onAction].
class A2uiSurfaceView extends StatefulWidget {
  const A2uiSurfaceView({
    super.key,
    required this.surface,
    this.onAction,
    this.controller,
    this.isExpanded = false,
    this.onToggleExpand,
    this.onOpenLink,
  });

  final Map<String, Object?> surface;
  final void Function(String actionName, Map<String, Object?> dataModel)?
  onAction;
  final A2uiSurfaceController? controller;
  final bool isExpanded;
  final VoidCallback? onToggleExpand;
  final Future<void> Function(Uri uri)? onOpenLink;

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

  A2uiSurfaceController? _ownedController;
  final Map<String, TextEditingController> _textControllers =
      <String, TextEditingController>{};
  final List<TapGestureRecognizer> _linkRecognizers = <TapGestureRecognizer>[];

  A2uiSurfaceController get _controller =>
      widget.controller ?? _ownedController!;

  @override
  void initState() {
    super.initState();
    if (widget.controller == null) {
      _ownedController = A2uiSurfaceController(widget.surface);
    }
    _controller.addListener(_onControllerChanged);
  }

  @override
  void didUpdateWidget(covariant A2uiSurfaceView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.controller != oldWidget.controller) {
      final A2uiSurfaceController? previous =
          oldWidget.controller ?? _ownedController;
      previous?.removeListener(_onControllerChanged);
      final String? oldId = previous?.surface['surfaceId'] as String?;
      if (oldWidget.controller == null && widget.controller != null) {
        _ownedController?.dispose();
        _ownedController = null;
      } else if (widget.controller == null && _ownedController == null) {
        _ownedController = A2uiSurfaceController(widget.surface);
      }
      if (oldId != _controller.surface['surfaceId']) {
        _disposeControllers();
      }
      _controller.addListener(_onControllerChanged);
      _syncTextControllers();
    } else if (widget.controller == null) {
      final String? oldId = oldWidget.surface['surfaceId'] as String?;
      final String? nextId = widget.surface['surfaceId'] as String?;
      if (oldId != nextId) {
        _disposeControllers();
      }
      _ownedController?.updateFromServer(widget.surface);
    }
  }

  void _onControllerChanged() {
    _syncTextControllers();
    if (mounted) setState(() {});
  }

  void _syncTextControllers() {
    for (final MapEntry<String, TextEditingController> entry
        in _textControllers.entries) {
      final int sep = entry.key.indexOf('::');
      if (sep < 0) continue;
      final String path = entry.key.substring(sep + 2);
      final String nextValue =
          _readPath(_controller.dataModel, path)?.toString() ?? '';
      if (entry.value.text != nextValue) {
        entry.value.value = entry.value.value.copyWith(
          text: nextValue,
          selection: TextSelection.collapsed(offset: nextValue.length),
          composing: TextRange.empty,
        );
      }
    }
  }

  @override
  void dispose() {
    (widget.controller ?? _ownedController)?.removeListener(
      _onControllerChanged,
    );
    _ownedController?.dispose();
    _disposeControllers();
    _disposeLinkRecognizers();
    super.dispose();
  }

  void _disposeControllers() {
    for (final TextEditingController controller in _textControllers.values) {
      controller.dispose();
    }
    _textControllers.clear();
  }

  void _disposeLinkRecognizers() {
    for (final TapGestureRecognizer recognizer in _linkRecognizers) {
      recognizer.dispose();
    }
    _linkRecognizers.clear();
  }

  Object? _readPath(Map<String, Object?> dataModel, String path) =>
      A2uiSurfaceController.readPath(dataModel, path);

  void _setDataValue(String path, Object? value) {
    _controller.setPathValue(path, value);
  }

  String _resolveText(Object? raw, Map<String, Object?> dataModel) {
    if (raw is num) return a2uiFormatNumber(raw);
    if (raw is String) return raw;
    if (raw is Map && raw['path'] is String) {
      final Object? val = _readPath(dataModel, raw['path']! as String);
      if (val is num) return a2uiFormatNumber(val);
      return val?.toString() ?? '';
    }
    return '';
  }

  double? _resolveNum(Object? raw, Map<String, Object?> dataModel) {
    if (raw is num) return raw.toDouble();
    if (raw is Map && raw['path'] is String) {
      final Object? val = _readPath(dataModel, raw['path']! as String);
      if (val is num) return val.toDouble();
      if (val is String) return double.tryParse(val);
    }
    return null;
  }

  TextEditingController _controllerFor(String id, String path) {
    final String key = '$id::$path';
    return _textControllers.putIfAbsent(
      key,
      () => TextEditingController(
        text: _readPath(_controller.dataModel, path)?.toString() ?? '',
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    _disposeLinkRecognizers();
    final Map<String, Object?> activeSurface = _controller.surface;
    final String? rootId = activeSurface['root'] as String?;
    final List<Object?> rawComponents =
        (activeSurface['components'] as List<Object?>?) ?? const <Object?>[];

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

    final AlfredTokens tokens = context.tokens;
    final Widget tree = _buildNode(
      context,
      rootId,
      byId,
      _controller.dataModel,
      <String>{},
    );

    if (widget.onToggleExpand == null || widget.isExpanded) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: tree,
      );
    }

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: <Widget>[
              TextButton.icon(
                onPressed: widget.onToggleExpand,
                style: TextButton.styleFrom(
                  foregroundColor: tokens.textSecondary,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 4,
                  ),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                icon: const Icon(Icons.open_in_full, size: 15),
                label: const Text('Expand'),
              ),
            ],
          ),
          tree,
        ],
      ),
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

      case 'Divider':
        if (comp['axis'] == 'vertical') {
          return SizedBox(
            height: 20,
            child: VerticalDivider(
              width: 1,
              thickness: 1,
              color: tokens.border,
            ),
          );
        }
        return Divider(height: 1, thickness: 1, color: tokens.border);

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
        return SelectionArea(
          child: Text.rich(
            _parseInlineMarkdown(
              context,
              text,
              textTheme.bodyMedium?.copyWith(color: tokens.textPrimary) ??
                  TextStyle(color: tokens.textPrimary),
              tokens,
            ),
          ),
        );

      case 'Badge':
        final String text = _resolveText(comp['text'], dataModel);
        final Color fg = a2uiToneColor(comp['tone'] as String?, tokens);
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

      case 'Tabs':
        final List<Object?> rawTabs =
            (comp['tabs'] as List<Object?>?) ?? const <Object?>[];
        final List<({String label, String child})> tabs =
            <({String label, String child})>[
              for (final Object? item in rawTabs)
                if (item is Map &&
                    item['label'] is String &&
                    item['child'] is String)
                  (
                    label: item['label']! as String,
                    child: item['child']! as String,
                  ),
            ];
        if (tabs.isEmpty) return const SizedBox.shrink();
        final int defaultIdx = (comp['initialIndex'] as num?)?.toInt() ?? 0;
        final int activeIdx = (_controller.tabIndices[id] ?? defaultIdx).clamp(
          0,
          tabs.length - 1,
        );
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: <Widget>[
                  for (int i = 0; i < tabs.length; i++) ...<Widget>[
                    if (i > 0) const SizedBox(width: 6),
                    ChoiceChip(
                      label: Text(tabs[i].label),
                      selected: i == activeIdx,
                      selectedColor: tokens.accent.withValues(alpha: 0.18),
                      backgroundColor: tokens.surface,
                      side: BorderSide(
                        color: i == activeIdx ? tokens.accent : tokens.border,
                      ),
                      labelStyle: textTheme.labelMedium?.copyWith(
                        color: i == activeIdx
                            ? tokens.accent
                            : tokens.textSecondary,
                        fontWeight: FontWeight.w600,
                      ),
                      showCheckmark: false,
                      onSelected: (_) {
                        _controller.setTabIndex(id, i);
                      },
                    ),
                  ],
                ],
              ),
            ),
            const SizedBox(height: 10),
            _buildNode(
              context,
              tabs[activeIdx].child,
              byId,
              dataModel,
              nextVisited,
            ),
          ],
        );

      case 'Accordion':
        final List<Object?> rawItems =
            (comp['items'] as List<Object?>?) ?? const <Object?>[];
        final List<({String title, String child, bool initiallyExpanded})>
        items = <({String title, String child, bool initiallyExpanded})>[
          for (final Object? item in rawItems)
            if (item is Map &&
                item['title'] is String &&
                item['child'] is String)
              (
                title: item['title']! as String,
                child: item['child']! as String,
                initiallyExpanded: item['initiallyExpanded'] == true,
              ),
        ];
        if (items.isEmpty) return const SizedBox.shrink();
        final Set<int> initialExpanded = <int>{
          for (int i = 0; i < items.length; i++)
            if (items[i].initiallyExpanded) i,
        };
        final Set<int> expanded =
            _controller.expandedAccordionItems[id] ?? initialExpanded;
        return Container(
          decoration: BoxDecoration(
            color: tokens.surface,
            borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
            border: Border.all(color: tokens.border),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              for (int i = 0; i < items.length; i++) ...<Widget>[
                if (i > 0) Divider(height: 1, color: tokens.border),
                InkWell(
                  onTap: () {
                    _controller.toggleAccordionItem(id, i, initialExpanded);
                  },
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 10,
                    ),
                    child: Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            items[i].title,
                            style: textTheme.titleSmall?.copyWith(
                              color: tokens.textPrimary,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        Icon(
                          expanded.contains(i)
                              ? Icons.expand_less
                              : Icons.expand_more,
                          color: tokens.textSecondary,
                        ),
                      ],
                    ),
                  ),
                ),
                if (expanded.contains(i))
                  Padding(
                    padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
                    child: _buildNode(
                      context,
                      items[i].child,
                      byId,
                      dataModel,
                      nextVisited,
                    ),
                  ),
              ],
            ],
          ),
        );

      case 'Grid':
        final double gap = (comp['gap'] as num?)?.toDouble() ?? 8;
        final int? explicitColumns = (comp['columns'] as num?)?.toInt();
        final double minChildWidth =
            (comp['minChildWidth'] as num?)?.toDouble() ?? 160;
        final List<Widget> children = _childWidgets(
          context,
          comp,
          byId,
          dataModel,
          nextVisited,
        );
        if (children.isEmpty) return const SizedBox.shrink();
        return LayoutBuilder(
          builder: (BuildContext context, BoxConstraints constraints) {
            final int cols = explicitColumns != null
                ? math.max(
                    1,
                    constraints.maxWidth < 460
                        ? math.min(explicitColumns, 2)
                        : explicitColumns,
                  )
                : math.max(1, (constraints.maxWidth / minChildWidth).floor());
            final int rowCount = (children.length / cols).ceil();
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                for (int r = 0; r < rowCount; r++) ...<Widget>[
                  if (r > 0) SizedBox(height: gap),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      for (int c = 0; c < cols; c++) ...<Widget>[
                        if (c > 0) SizedBox(width: gap),
                        Expanded(
                          child: (r * cols + c) < children.length
                              ? children[r * cols + c]
                              : const SizedBox.shrink(),
                        ),
                      ],
                    ],
                  ),
                ],
              ],
            );
          },
        );

      case 'Stat':
        return A2uiStatCard(
          label: _resolveText(comp['label'], dataModel),
          value: _resolveText(comp['value'], dataModel),
          delta: comp['delta'] == null
              ? null
              : _resolveText(comp['delta'], dataModel),
          tone: comp['tone'] as String?,
        );

      case 'ProgressBar':
        return A2uiProgressBar(
          label: comp['label'] == null
              ? null
              : _resolveText(comp['label'], dataModel),
          value: _resolveNum(comp['value'], dataModel) ?? 0,
          max: (comp['max'] as num?)?.toDouble() ?? 100,
          showPercentage: comp['showPercentage'] as bool? ?? true,
        );

      case 'CodeBlock':
        return A2uiCodeBlock(
          code: _resolveText(comp['code'], dataModel),
          language: comp['language'] as String?,
        );

      case 'Table':
        final List<Object?> rawCols =
            (comp['columns'] as List<Object?>?) ?? const <Object?>[];
        final List<A2uiTableColumn> columns = <A2uiTableColumn>[
          for (final Object? col in rawCols)
            if (col is Map && col['key'] is String && col['label'] is String)
              A2uiTableColumn(
                key: col['key']! as String,
                label: col['label']! as String,
                sortable: col['sortable'] as bool? ?? true,
              ),
        ];
        if (columns.isEmpty) return const SizedBox.shrink();
        final String? rowsPath = comp['rowsPath'] as String?;
        final Object? rawRowsObj = rowsPath != null
            ? (_readPath(dataModel, rowsPath) ?? comp['rows'])
            : comp['rows'];
        final List<Map<String, Object?>> rows = <Map<String, Object?>>[
          if (rawRowsObj is List)
            for (final Object? row in rawRowsObj)
              if (row is Map) A2uiSurfaceController.deepCopyMap(row),
        ];
        return A2uiTable(
          key: ValueKey<String>('${_controller.surface['surfaceId']}::$id'),
          columns: columns,
          rows: rows,
          filterable: comp['filterable'] as bool? ?? false,
          filterPlaceholder: comp['filterPlaceholder'] as String?,
          emptyText: comp['emptyText'] as String?,
          tableState: _controller.tableStates[id] ?? const A2uiTableState(),
          onTableStateChanged: (A2uiTableState next) =>
              _controller.setTableState(id, next),
          rowIds: A2uiSurfaceController.tableRowIds(rows),
          selectedRowIds: _controller.selections[id] ?? const <String>{},
          onToggleRow: (String rowId) => _controller.toggleSelection(id, rowId),
        );

      case 'Chart':
        final String chartType = comp['chartType'] as String? ?? 'bar';
        final List<Object?> rawSeries =
            (comp['series'] as List<Object?>?) ?? const <Object?>[];
        final List<A2uiChartPoint> series = <A2uiChartPoint>[
          for (final Object? item in rawSeries)
            if (item is Map && item['label'] is String && item['value'] is num)
              A2uiChartPoint(
                label: item['label']! as String,
                value: (item['value']! as num).toDouble(),
              ),
        ];
        return A2uiChart(
          chartType: chartType,
          series: series,
          title: comp['title'] as String?,
          valueSuffix: comp['valueSuffix'] as String? ?? '',
        );

      case 'Button':
        final String label = _resolveText(comp['label'], dataModel);
        final bool primary = comp['primary'] as bool? ?? false;
        final Map<String, Object?>? action = comp['action'] is Map
            ? Map<String, Object?>.from(comp['action']! as Map)
            : null;
        final String? actionName = action?['name'] as String?;
        final bool isWriteAction = action?['kind'] == 'write';
        final String? writeSummary = action?['summary'] as String?;
        final String? writeTarget = action?['target'] as String?;
        void handlePressed() {
          if (actionName != null) {
            widget.onAction?.call(actionName, _controller.snapshotDataModel());
          }
        }
        final VoidCallback? onPressed =
            actionName == null || widget.onAction == null
            ? null
            : handlePressed;
        final OutlinedBorder capsuleShape = RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AlfredRadii.capsule),
        );
        final Widget button = primary
            ? FilledButton(
                onPressed: onPressed,
                style: FilledButton.styleFrom(
                  backgroundColor: tokens.accent,
                  foregroundColor: tokens.accentContrast,
                  shape: capsuleShape,
                ),
                child: Text(label),
              )
            : OutlinedButton(
                onPressed: onPressed,
                style: OutlinedButton.styleFrom(
                  foregroundColor: tokens.textPrimary,
                  side: BorderSide(color: tokens.borderStrong),
                  shape: capsuleShape,
                ),
                child: Text(label),
              );
        if (!isWriteAction || writeSummary == null || writeSummary.isEmpty) {
          return button;
        }
        final String disclosure = writeTarget != null && writeTarget.isNotEmpty
            ? 'Write ($writeTarget): $writeSummary'
            : 'Write: $writeSummary';
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            button,
            const SizedBox(height: 6),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
              decoration: BoxDecoration(
                color: tokens.warning.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
                border: Border.all(
                  color: tokens.warning.withValues(alpha: 0.35),
                ),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Icon(
                    Icons.edit_note_outlined,
                    size: 16,
                    color: tokens.warning,
                  ),
                  const SizedBox(width: 6),
                  Flexible(
                    child: Text(
                      disclosure,
                      style: textTheme.labelSmall?.copyWith(
                        color: tokens.textPrimary,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],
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
        final OutlineInputBorder inputBorder = OutlineInputBorder(
          borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
          borderSide: BorderSide(color: tokens.border),
        );
        return TextField(
          controller: controller,
          maxLines: multiline ? null : 1,
          minLines: multiline ? 3 : 1,
          style: textTheme.bodyMedium?.copyWith(color: tokens.textPrimary),
          decoration: InputDecoration(
            labelText: label,
            hintText: placeholder,
            isDense: true,
            border: inputBorder,
            enabledBorder: inputBorder,
            focusedBorder: inputBorder.copyWith(
              borderSide: BorderSide(color: tokens.accent, width: 2),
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
                  a2uiFormatNumber(currentVal),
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

  Future<void> _confirmAndOpenExternalLink(
    BuildContext context,
    Uri uri,
  ) async {
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) {
        return AlertDialog(
          backgroundColor: tokens.surfaceElevated,
          title: Text(
            'Open external link?',
            style: textTheme.titleMedium?.copyWith(color: tokens.textPrimary),
          ),
          content: SelectableText(
            uri.toString(),
            style: textTheme.bodySmall?.copyWith(color: tokens.textSecondary),
          ),
          actions: <Widget>[
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(false),
              child: const Text('Cancel'),
            ),
            FilledButton(
              onPressed: () => Navigator.of(dialogContext).pop(true),
              style: FilledButton.styleFrom(
                backgroundColor: tokens.accent,
                foregroundColor: tokens.accentContrast,
              ),
              child: const Text('Open link'),
            ),
          ],
        );
      },
    );
    if (confirmed == true && mounted) {
      await (widget.onOpenLink ?? openExternalLink)(uri);
    }
  }

  TextSpan _parseInlineMarkdown(
    BuildContext context,
    String input,
    TextStyle baseStyle,
    AlfredTokens tokens,
  ) {
    final List<InlineSpan> spans = <InlineSpan>[];
    final RegExp linkPattern = RegExp(r'^\[([^\]]+)\]\(([^)\s]+)\)$');
    final RegExp pattern = RegExp(
      r'(\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)',
    );
    int index = 0;
    for (final RegExpMatch match in pattern.allMatches(input)) {
      if (match.start > index) {
        spans.add(TextSpan(text: input.substring(index, match.start)));
      }
      final String token = match.group(0)!;
      final RegExpMatch? linkMatch = linkPattern.firstMatch(token);
      if (linkMatch != null) {
        final String label = linkMatch.group(1)!;
        final String rawUrl = linkMatch.group(2)!;
        final Uri? parsed = Uri.tryParse(rawUrl);
        final bool safeHttp =
            parsed != null &&
            (parsed.scheme == 'https' || parsed.scheme == 'http') &&
            parsed.host.isNotEmpty;
        if (safeHttp) {
          final TapGestureRecognizer recognizer = TapGestureRecognizer()
            ..onTap = () =>
                unawaited(_confirmAndOpenExternalLink(context, parsed));
          _linkRecognizers.add(recognizer);
          spans.add(
            TextSpan(
              text: label,
              style: TextStyle(
                color: tokens.accent,
                decoration: TextDecoration.underline,
              ),
              recognizer: recognizer,
            ),
          );
        } else {
          // Non-http(s) URLs (e.g. javascript:, data:, file:) render as harmless plain text.
          spans.add(TextSpan(text: label));
        }
      } else if (token.startsWith('**') && token.endsWith('**')) {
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
