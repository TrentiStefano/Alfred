import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

/// The shape a [Card] or dialog found by [finder] actually paints with,
/// whether it comes from the widget or from Alfred's theme.
ShapeBorder? renderedShape(WidgetTester tester, Finder finder) => tester
    .widget<Material>(
      find.descendant(of: finder, matching: find.byType(Material)).first,
    )
    .shape;
