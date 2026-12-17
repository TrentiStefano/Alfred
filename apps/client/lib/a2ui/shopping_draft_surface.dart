import 'a2ui_surface_view.dart';

/// Server-action metadata preserved from a Shopping List `createSurface` draft
/// Button so taps dispatch to `/auth/shopping-list/drafts/<draftId>` without
/// altering daemon endpoints.
class ShoppingDraftActionBinding {
  const ShoppingDraftActionBinding({
    required this.componentId,
    required this.name,
    this.listId,
    this.itemsBinding,
  });

  final String componentId;
  final String name;
  final String? listId;
  final String? itemsBinding;

  /// Resolves the bound items string from [dataModel] for `submit` actions.
  String? itemsFrom(Map<String, Object?> dataModel) {
    if (name != 'submit' || itemsBinding == null || itemsBinding!.isEmpty) {
      return null;
    }
    return A2uiSurfaceController.readPath(dataModel, itemsBinding!)?.toString();
  }
}

/// Canonical [A2uiSurfaceView] payload and Button bindings adapted from a
/// `/auth/shopping-list/drafts` entry.
class AdaptedShoppingDraft {
  const AdaptedShoppingDraft({
    required this.draftId,
    required this.originalSurfaceId,
    required this.surface,
    required this.actions,
  });

  final String draftId;
  final String originalSurfaceId;
  final Map<String, Object?> surface;
  final Map<String, ShoppingDraftActionBinding> actions;
}

const AdaptedShoppingDraft _emptyAdaptedDraft = AdaptedShoppingDraft(
  draftId: '',
  originalSurfaceId: '',
  surface: <String, Object?>{
    'surfaceId': '',
    'root': '',
    'components': <Object?>[],
  },
  actions: <String, ShoppingDraftActionBinding>{},
);

String? _asString(Object? value) => value is String ? value : null;

String _normalizeBindingPath(String rawPath) =>
    rawPath.trim().replaceFirst(RegExp(r'^/+'), '');

String? _extractBindingPath(Object? rawValue) {
  if (rawValue is Map) {
    return _asString(rawValue['@path']) ?? _asString(rawValue['path']);
  }
  return null;
}

String _nonCollidingCardId(Map<String, Map<String, Object?>> byId) {
  String candidate = '__shopping_card__';
  int suffix = 0;
  while (byId.containsKey(candidate)) {
    candidate = '__shopping_card_${++suffix}__';
  }
  return candidate;
}

Map<String, Object?> _adaptTextComponent(String id, Map<String, Object?> comp) {
  final Object? rawText = comp['text'];
  final String? boundPath = _extractBindingPath(rawText);
  if (boundPath != null) {
    return <String, Object?>{
      ...comp,
      'id': id,
      'component': 'Text',
      'text': <String, String>{'path': _normalizeBindingPath(boundPath)},
    };
  }
  if (rawText is String || rawText is num) {
    return <String, Object?>{
      ...comp,
      'id': id,
      'component': 'Text',
      'text': rawText,
    };
  }
  return <String, Object?>{...comp, 'id': id, 'component': 'Text', 'text': ''};
}

Map<String, Object?> _adaptTextFieldComponent(
  String id,
  Map<String, Object?> comp,
) {
  final String rawPath =
      _extractBindingPath(comp['value']) ??
      _asString(comp['path']) ??
      'itemsText';
  return <String, Object?>{
    'id': id,
    'component': 'TextField',
    'path': _normalizeBindingPath(rawPath),
    'label': _asString(comp['label']) ?? 'Items (one per line)',
    'multiline': comp['usageHint'] == 'multiline' || comp['multiline'] == true,
  };
}

Map<String, Object?> _adaptButtonComponent(
  String id,
  Map<String, Object?> comp,
  Map<String, Map<String, Object?>> rawById,
  Map<String, Object?> dataModel,
  Map<String, ShoppingDraftActionBinding> actions,
) {
  final String? childId = _asString(comp['child']);
  final Map<String, Object?>? childComp = childId == null
      ? null
      : rawById[childId];
  final String? childPath = _extractBindingPath(childComp?['text']);
  final Object? resolvedChildText = childPath == null
      ? (childComp == null ? null : childComp['text'])
      : A2uiSurfaceController.readPath(
          dataModel,
          _normalizeBindingPath(childPath),
        );
  final String label =
      _asString(resolvedChildText) ?? _asString(comp['label']) ?? 'Action';

  final Map<String, Object?> rawAction = comp['action'] is Map
      ? Map<String, Object?>.from(comp['action']! as Map)
      : const <String, Object?>{};
  final Map<String, Object?> event = rawAction['event'] is Map
      ? Map<String, Object?>.from(rawAction['event']! as Map)
      : rawAction;
  final String name = _asString(event['name']) ?? '';
  final Map<String, Object?> context = event['context'] is Map
      ? Map<String, Object?>.from(event['context']! as Map)
      : const <String, Object?>{};
  final String? listId = _asString(context['listId']);
  final String? itemsBinding = _extractBindingPath(context['itemsText']);

  final String actionKey = '$id::$name';
  actions[actionKey] = ShoppingDraftActionBinding(
    componentId: id,
    name: name,
    listId: listId,
    itemsBinding: itemsBinding,
  );
  return <String, Object?>{
    'id': id,
    'component': 'Button',
    'label': label,
    'action': <String, Object?>{'name': actionKey, 'kind': 'read'},
  };
}

/// Adapts a Shopping List draft object (`{ id, status, surface: { createSurface } }`)
/// into Alfred's general A2UI v1.0 [A2uiSurfaceView] payload shape.
AdaptedShoppingDraft adaptShoppingDraftSurface(Map<String, Object?> draft) {
  final String draftId = _asString(draft['id']) ?? '';
  final Object? rawEnvelope = draft['surface'];
  final Object? rawCreate = rawEnvelope is Map
      ? rawEnvelope['createSurface']
      : null;
  if (rawCreate is! Map) {
    return AdaptedShoppingDraft(
      draftId: draftId,
      originalSurfaceId: '',
      surface: _emptyAdaptedDraft.surface,
      actions: const <String, ShoppingDraftActionBinding>{},
    );
  }

  final String originalSurfaceId = _asString(rawCreate['surfaceId']) ?? '';
  final Object? rawComponentsObj = rawCreate['components'];
  final List<Object?> rawComponents = rawComponentsObj is List
      ? rawComponentsObj
      : const <Object?>[];
  final Map<String, Object?> dataModel = rawCreate['dataModel'] is Map
      ? A2uiSurfaceController.deepCopyMap(
          rawCreate['dataModel']! as Map<Object?, Object?>,
        )
      : <String, Object?>{};

  final Map<String, Map<String, Object?>> rawById =
      <String, Map<String, Object?>>{};
  for (final Object? entry in rawComponents) {
    if (entry is Map && entry['id'] is String) {
      rawById[entry['id']! as String] = Map<String, Object?>.from(entry);
    }
  }

  final String rootChildId = _asString(rawCreate['root']) ?? 'root';
  if (!rawById.containsKey(rootChildId)) {
    return AdaptedShoppingDraft(
      draftId: draftId,
      originalSurfaceId: originalSurfaceId,
      surface: <String, Object?>{
        'surfaceId': originalSurfaceId,
        'root': '',
        'components': const <Object?>[],
        'dataModel': dataModel,
      },
      actions: const <String, ShoppingDraftActionBinding>{},
    );
  }

  final String cardId = _nonCollidingCardId(rawById);
  final Map<String, ShoppingDraftActionBinding> actions =
      <String, ShoppingDraftActionBinding>{};
  final List<Map<String, Object?>> adaptedComponents = <Map<String, Object?>>[
    <String, Object?>{'id': cardId, 'component': 'Card', 'child': rootChildId},
  ];

  for (final MapEntry<String, Map<String, Object?>> entry in rawById.entries) {
    final String id = entry.key;
    final Map<String, Object?> comp = entry.value;
    final String kind = _asString(comp['component']) ?? '';
    switch (kind) {
      case 'Text':
        adaptedComponents.add(_adaptTextComponent(id, comp));
      case 'TextField':
        adaptedComponents.add(_adaptTextFieldComponent(id, comp));
      case 'Button':
        adaptedComponents.add(
          _adaptButtonComponent(id, comp, rawById, dataModel, actions),
        );
      default:
        adaptedComponents.add(comp);
    }
  }

  return AdaptedShoppingDraft(
    draftId: draftId,
    originalSurfaceId: originalSurfaceId,
    surface: <String, Object?>{
      'surfaceId': originalSurfaceId,
      'root': cardId,
      'components': adaptedComponents,
      'dataModel': dataModel,
    },
    actions: actions,
  );
}
