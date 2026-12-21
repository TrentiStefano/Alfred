import 'dart:convert';
import 'dart:io';

import 'package:alfred_client/a2ui/a2ui_rich_widgets.dart';
import 'package:alfred_client/a2ui/a2ui_surface_view.dart';
import 'package:alfred_client/voice_surface_view.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, Object?> _tasks({
  List<Map<String, Object?>>? rows,
  Map<String, Object?>? dataModel,
}) {
  return <String, Object?>{
    'surfaceId': 'tasks',
    'root': 'root',
    'components': <Object?>[
      <String, Object?>{
        'id': 'root',
        'component': 'Column',
        'children': <String>['tabs'],
      },
      <String, Object?>{
        'id': 'tabs',
        'component': 'Tabs',
        'tabs': <Object?>[
          <String, Object?>{'label': 'Tasks', 'child': 'list'},
          <String, Object?>{'label': 'Notes', 'child': 'notes'},
        ],
      },
      <String, Object?>{
        'id': 'list',
        'component': 'Column',
        'children': <String>['table', 'a', 'b'],
      },
      <String, Object?>{
        'id': 'table',
        'component': 'Table',
        'filterable': true,
        'columns': <Object?>[
          <String, Object?>{'key': 'title', 'label': 'Title'},
          <String, Object?>{'key': 'due', 'label': 'Due'},
        ],
        'rows':
            rows ??
            <Map<String, Object?>>[
              <String, Object?>{'id': 't-1', 'title': 'Pay', 'due': 'b'},
              <String, Object?>{'id': 't-2', 'title': 'Book', 'due': 'c'},
              <String, Object?>{'id': 't-3', 'title': 'Renew', 'due': 'a'},
            ],
      },
      <String, Object?>{
        'id': 'a',
        'component': 'Checkbox',
        'path': 'a',
        'label': 'A',
      },
      <String, Object?>{
        'id': 'b',
        'component': 'Checkbox',
        'path': 'b',
        'label': 'B',
      },
      <String, Object?>{
        'id': 'notes',
        'component': 'TextField',
        'path': 'draft',
      },
    ],
    'dataModel': dataModel ?? <String, Object?>{'draft': 'shared text'},
  };
}

void main() {
  final Map<String, Object?> shared = jsonDecode(
    File('../../packages/protocol/surface-revision.fixture.json')
        .readAsStringSync(),
  ) as Map<String, Object?>;

  test('computes the same revision as the daemon for the shared fixture', () {
    final Map<String, Object?> revisionCase =
        shared['revisionCase']! as Map<String, Object?>;
    // The daemon test reads the same file and expects the same digest.
    expect(
      surfaceRevision(revisionCase['surface']! as Map<String, Object?>),
      revisionCase['revision'],
    );
    expect(
      canonicalJson(<String, Object?>{'b': 1.0, 'a': <Object?>[]}),
      '{"a":[],"b":1}',
    );
  });

  test('reports a Checkbox under Tabs as a checklist of the Tabs, as the daemon reads it', () {
    final Map<String, Object?> checks =
        shared['checklistInTabsCase']! as Map<String, Object?>;
    final A2uiSurfaceController controller = A2uiSurfaceController(
      checks['surface']! as Map<String, Object?>,
    );
    addTearDown(controller.dispose);
    final List<Object?> lists =
        buildVoiceSurfaceView(controller)['lists']! as List<Object?>;
    expect(lists, hasLength(1));
    final Map<String, Object?> list = lists.single! as Map<String, Object?>;
    expect(list['componentId'], checks['listComponentId']);
    expect(list['kind'], 'checklist');
    expect(list['itemIds'], checks['visibleItemIds']);
  });

  test(
    'marks a docked Shopping List draft as local so spoken positions ask',
    () {
      final String id = shoppingSurfaceId('draft-1');
      expect(isLocalSurfaceId(id), isTrue);
      expect(isLocalSurfaceId('tasks'), isFalse);
      expect(localSurfaceView(id)['revision'], localSurfaceRevision);
    },
  );

  test(
    'reports the visible order after sort and filter, and the active tab',
    () {
      final A2uiSurfaceController controller = A2uiSurfaceController(_tasks());
      addTearDown(controller.dispose);

      Map<String, Object?> table() =>
          ((buildVoiceSurfaceView(controller)['lists']! as List<Object?>).first!
              as Map<String, Object?>);

      final Map<String, Object?> first = buildVoiceSurfaceView(controller);
      expect(first['surfaceId'], 'tasks');
      expect(first['revision'], surfaceRevision(controller.surface));
      expect(first['tabs'], <Object?>[
        <String, Object?>{'componentId': 'tabs', 'index': 0, 'label': 'Tasks'},
      ]);
      expect(table()['itemIds'], <String>['t-1', 't-2', 't-3']);
      // The Checkboxes of the visible container form a checklist.
      expect((first['lists']! as List<Object?>).last, <String, Object?>{
        'componentId': 'list',
        'kind': 'checklist',
        'itemIds': <String>['a', 'b'],
        'selectedIds': <String>[],
      });

      controller.setTableState(
        'table',
        const A2uiTableState(sortKey: 'due', sortAscending: true),
      );
      expect(table()['itemIds'], <String>['t-3', 't-1', 't-2']);
      expect(table()['sort'], <String, Object?>{
        'key': 'due',
        'ascending': true,
      });

      controller.setTableState(
        'table',
        const A2uiTableState(filterQuery: 'ren'),
      );
      expect(table()['itemIds'], <String>['t-3']);
      expect(table()['filter'], 'ren');

      controller.toggleSelection('table', 't-3');
      expect(table()['selectedIds'], <String>['t-3']);
      // A selection of a row that is filtered out is not reported.
      controller.toggleSelection('table', 't-1');
      expect(table()['selectedIds'], <String>['t-3']);

      // Switching tab hides the list; only the new tab's content is visible.
      controller.setTabIndex('tabs', 1);
      final Map<String, Object?> second = buildVoiceSurfaceView(controller);
      expect(second['lists'], isEmpty);
      expect(
        (second['tabs']! as List<Object?>).first,
        containsPair('label', 'Notes'),
      );
    },
  );

  test('keeps typed drafts and local view choices out of the report and the revision', () {
    final A2uiSurfaceController controller = A2uiSurfaceController(_tasks());
    addTearDown(controller.dispose);
    final String before = surfaceRevision(controller.surface);

    controller.setPathValue('draft', 'private words I have not sent');
    controller.setTabIndex('tabs', 1);
    controller.setTableState('table', const A2uiTableState(sortKey: 'due'));
    final Map<String, Object?> view = buildVoiceSurfaceView(controller);

    expect(jsonEncode(view), isNot(contains('private words')));
    expect(view['revision'], before);
    expect(surfaceRevision(controller.surface), before);
  });

  test('changes the revision only when the Agent edits the Surface', () {
    final A2uiSurfaceController controller = A2uiSurfaceController(_tasks());
    addTearDown(controller.dispose);
    final String before = surfaceRevision(controller.surface);
    controller.updateFromServer(
      _tasks(
        rows: <Map<String, Object?>>[
          <String, Object?>{'id': 't-1', 'title': 'Pay', 'due': 'z'},
        ],
      ),
    );
    expect(buildVoiceSurfaceView(controller)['revision'], isNot(before));
  });
}
