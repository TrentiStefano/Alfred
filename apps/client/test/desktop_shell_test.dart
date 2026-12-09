import 'package:alfred_client/agent_appearance.dart';
import 'package:alfred_client/alfred_theme.dart';
import 'package:alfred_client/desktop_shell.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  Widget buildShell({bool showNavigation = true}) {
    return MediaQuery(
      data: const MediaQueryData(size: Size(1280, 800)),
      child: MaterialApp(
        theme: alfredTheme(Brightness.light),
        home: DesktopShell(
          agent: const AgentAppearance(name: 'Alfred'),
          onEditAgent: () {},
          showNavigation: showNavigation,
          menuPlatform: null,
          detailsVisible: false,
          toggleThreadDetails: () {},
          toggleTheme: null,
          thread: const SizedBox.expand(
            child: Center(child: Text('Thread body')),
          ),
          settings: const SizedBox.expand(
            child: Center(child: Text('Settings body')),
          ),
        ),
      ),
    );
  }

  testWidgets(
    'DesktopShell sidebar uses 240px/60px widths, 10px nav rows, and no harsh dividers',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(buildShell());

      // No edge-to-edge dividers in the shell.
      expect(
        find.descendant(
          of: find.byType(DesktopShell),
          matching: find.byType(Divider),
        ),
        findsNothing,
      );
      expect(
        find.descendant(
          of: find.byType(DesktopShell),
          matching: find.byType(VerticalDivider),
        ),
        findsNothing,
      );

      // Expanded sidebar is 240px wide: the active pane starts after 240px + 8px inset.
      expect(tester.getTopLeft(find.text('Thread body')).dx, greaterThan(240));
      final Finder sidebarSurface = find
          .ancestor(of: find.text('Settings'), matching: find.byType(SizedBox))
          .first;
      expect(tester.getSize(sidebarSurface).width, 240);

      // Navigation rows use 10px rounded corners.
      final TextButton settingsButton = tester.widget<TextButton>(
        find.ancestor(
          of: find.text('Settings'),
          matching: find.byType(TextButton),
        ),
      );
      expect(
        settingsButton.style?.shape?.resolve(<WidgetState>{}),
        RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      );

      // Collapsing narrows sidebar to 60px; expanding restores 240px.
      await tester.tap(find.byTooltip('Collapse navigation'));
      await tester.pumpAndSettle();
      final Finder collapsedSidebar = find
          .ancestor(
            of: find.bySemanticsLabel('Settings'),
            matching: find.byType(SizedBox),
          )
          .first;
      expect(tester.getSize(collapsedSidebar).width, 60);

      await tester.tap(find.byTooltip('Expand navigation'));
      await tester.pumpAndSettle();
      final Finder expandedSidebar = find
          .ancestor(of: find.text('Settings'), matching: find.byType(SizedBox))
          .first;
      expect(tester.getSize(expandedSidebar).width, 240);
    },
  );

  testWidgets(
    'DesktopShell frames Thread and Settings inside an 8px-inset 16px-radius surface',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(buildShell());

      Finder paneContainerFor(String label) => find
          .ancestor(
            of: find.text(label),
            matching: find.byWidgetPredicate(
              (Widget w) =>
                  w is Material &&
                  w.color == const Color(0xfff1f3f7) &&
                  w.shape is RoundedRectangleBorder,
            ),
          )
          .first;

      final Finder threadPane = paneContainerFor('Thread body');
      final Material threadMaterial = tester.widget<Material>(threadPane);
      expect(
        (threadMaterial.shape! as RoundedRectangleBorder).borderRadius,
        BorderRadius.circular(16),
      );
      final Rect threadRect = tester.getRect(threadPane);
      // 240px sidebar + 8px inset on left, 8px inset on top/right/bottom.
      expect(threadRect.left, 248);
      expect(threadRect.top, 8);
      expect(1280 - threadRect.right, 8);
      expect(800 - threadRect.bottom, 8);

      // Switch to Settings and verify the same inset 16px surface frames it.
      await tester.tap(find.text('Settings'));
      await tester.pumpAndSettle();
      final Finder settingsPane = paneContainerFor('Settings body');
      final Material settingsMaterial = tester.widget<Material>(settingsPane);
      expect(
        (settingsMaterial.shape! as RoundedRectangleBorder).borderRadius,
        BorderRadius.circular(16),
      );
      expect(tester.getRect(settingsPane), threadRect);
    },
  );
}
