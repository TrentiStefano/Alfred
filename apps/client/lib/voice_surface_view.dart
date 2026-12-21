import 'dart:convert';
import 'dart:math' as math;

import 'package:crypto/crypto.dart';

import 'a2ui/a2ui_rich_widgets.dart';
import 'a2ui/a2ui_surface_view.dart';

/// Shopping List drafts are docked like Surfaces but live outside the Thread;
/// the daemon holds no durable copy, so a spoken position on one is asked about.
const String shoppingSurfacePrefix = 'shopping:';
const String localSurfaceRevision = 'local';

String shoppingSurfaceId(String draftId) => '$shoppingSurfacePrefix$draftId';

bool isLocalSurfaceId(String id) => id.startsWith(shoppingSurfacePrefix);

/// The view reported for a docked Surface the Thread does not hold.
Map<String, Object?> localSurfaceView(String id) => <String, Object?>{
  'surfaceId': id,
  'revision': localSurfaceRevision,
  'tabs': const <Object?>[],
  'lists': const <Object?>[],
};

/// The most items and lists one report carries, as the daemon accepts.
const int _maxItems = 200;
const int _maxLists = 20;

/// JSON with sorted keys and integral numbers written as integers, so the
/// daemon and every device compute the same revision for the same Surface.
String canonicalJson(Object? value) {
  if (value is Map) {
    final List<String> keys = <String>[
      for (final Object? key in value.keys)
        if (key is String) key,
    ]..sort();
    return '{${<String>[for (final String key in keys) '${jsonEncode(key)}:${canonicalJson(value[key])}'].join(',')}}';
  }
  if (value is List) {
    return '[${<String>[for (final Object? item in value) canonicalJson(item)].join(',')}]';
  }
  if (value is num && value.isFinite && value == value.truncate()) {
    return value.truncate().toString();
  }
  return jsonEncode(value);
}

/// The revision of a durable Surface: a digest of its identity, components and
/// shared data. Local view choices and unsubmitted edits are not part of it.
String surfaceRevision(Map<String, Object?> surface) {
  final String json = canonicalJson(<String, Object?>{
    'surfaceId': surface['surfaceId'],
    'root': surface['root'],
    'components': surface['components'],
    'dataModel': surface['dataModel'] ?? const <String, Object?>{},
  });
  return sha256.convert(utf8.encode(json)).toString().substring(0, 16);
}

/// What this device shows of one Surface, as a realtime call reports it so a
/// spoken "the second one" means the second item on this screen.
///
/// It carries the Surface's identity and revision, the tab each `Tabs` shows,
/// and for each visible list its items in display order, filter, sort and
/// selection. It never carries field values, so drafts the Profile has typed
/// and not submitted stay on this device.
Map<String, Object?> buildVoiceSurfaceView(A2uiSurfaceController controller) {
  final Map<String, Object?> surface = controller.surface;
  final Map<String, Map<String, Object?>> byId = <String, Map<String, Object?>>{
    for (final Object? raw
        in (surface['components'] as List<Object?>? ?? const <Object?>[]))
      if (raw is Map && raw['id'] is String)
        raw['id']! as String: Map<String, Object?>.from(raw),
  };
  final List<Map<String, Object?>> tabs = <Map<String, Object?>>[];
  final List<Map<String, Object?>> lists = <Map<String, Object?>>[];
  final Map<String, List<String>> checklists = <String, List<String>>{};
  final Set<String> seen = <String>{};

  List<String> selectedIn(String componentId, List<String> ordered) {
    final Set<String> selected =
        controller.selections[componentId] ?? const <String>{};
    return <String>[
      for (final String id in ordered)
        if (selected.contains(id)) id,
    ];
  }

  void visit(String id, String? parentId) {
    final Map<String, Object?>? comp = byId[id];
    if (comp == null || !seen.add(id)) return;
    switch (comp['component']) {
      case 'Column' || 'Row' || 'Grid':
        for (final Object? child
            in (comp['children'] as List<Object?>? ?? const <Object?>[])) {
          if (child is String) visit(child, id);
        }
      case 'Card':
        if (comp['child'] case final String child) visit(child, id);
      case 'Tabs':
        final List<Object?> rawTabs =
            comp['tabs'] as List<Object?>? ?? const <Object?>[];
        if (rawTabs.isEmpty) return;
        final int initial = (comp['initialIndex'] as num?)?.toInt() ?? 0;
        final int active = (controller.tabIndices[id] ?? initial).clamp(
          0,
          rawTabs.length - 1,
        );
        final Object? tab = rawTabs[active];
        if (tab is Map) {
          tabs.add(<String, Object?>{
            'componentId': id,
            'index': active,
            'label': '${tab['label'] ?? ''}',
          });
          if (tab['child'] case final String child) visit(child, id);
        }
      case 'Accordion':
        final List<Object?> items =
            comp['items'] as List<Object?>? ?? const <Object?>[];
        final Set<int> expanded =
            controller.expandedAccordionItems[id] ??
            <int>{
              for (int i = 0; i < items.length; i++)
                if (items[i] is Map &&
                    (items[i]! as Map)['initiallyExpanded'] == true)
                  i,
            };
        for (final int i in expanded.toList()..sort()) {
          if (i < items.length && items[i] is Map) {
            if ((items[i]! as Map)['child'] case final String child) {
              visit(child, id);
            }
          }
        }
      case 'Checkbox':
        if (parentId != null) {
          checklists.putIfAbsent(parentId, () => <String>[]).add(id);
        }
      case 'Table':
        final List<Object?> rawColumns =
            comp['columns'] as List<Object?>? ?? const <Object?>[];
        final List<A2uiTableColumn> columns = <A2uiTableColumn>[
          for (final Object? col in rawColumns)
            if (col is Map && col['key'] is String && col['label'] is String)
              A2uiTableColumn(
                key: col['key']! as String,
                label: col['label']! as String,
              ),
        ];
        final String? rowsPath = comp['rowsPath'] as String?;
        final Object? rawRows = rowsPath != null
            ? (A2uiSurfaceController.readPath(controller.dataModel, rowsPath) ??
                  comp['rows'])
            : comp['rows'];
        final List<Map<String, Object?>> rows = <Map<String, Object?>>[
          if (rawRows is List)
            for (final Object? row in rawRows)
              if (row is Map) A2uiSurfaceController.deepCopyMap(row),
        ];
        final A2uiTableState state =
            controller.tableStates[id] ?? const A2uiTableState();
        final List<String> ids = A2uiSurfaceController.tableRowIds(rows);
        final List<String> ordered = <String>[
          for (final int index in A2uiTable.visibleRowIndexes(
            rows,
            columns,
            state,
          ))
            ids[index],
        ];
        lists.add(<String, Object?>{
          'componentId': id,
          'kind': 'table',
          'itemIds': ordered.take(_maxItems).toList(),
          if (state.filterQuery.isNotEmpty) 'filter': state.filterQuery,
          if (state.sortKey != null)
            'sort': <String, Object?>{
              'key': state.sortKey,
              'ascending': state.sortAscending,
            },
          'selectedIds': selectedIn(id, ordered),
        });
      case 'Chart':
        final List<Object?> series =
            comp['series'] as List<Object?>? ?? const <Object?>[];
        lists.add(<String, Object?>{
          'componentId': id,
          'kind': 'chart',
          'itemIds': <String>[
            for (int i = 0; i < math.min(series.length, _maxItems); i++) '#$i',
          ],
          'selectedIds': const <String>[],
        });
    }
  }

  final String? root = surface['root'] as String?;
  if (root != null) visit(root, null);
  for (final MapEntry<String, List<String>> entry in checklists.entries) {
    lists.add(<String, Object?>{
      'componentId': entry.key,
      'kind': 'checklist',
      'itemIds': entry.value.take(_maxItems).toList(),
      'selectedIds': const <String>[],
    });
  }
  return <String, Object?>{
    'surfaceId': surface['surfaceId'],
    'revision': surfaceRevision(surface),
    'tabs': tabs.take(_maxLists).toList(),
    'lists': lists.take(_maxLists).toList(),
  };
}
