import 'package:alfred_client/main.dart' as app;
import 'package:flutter/semantics.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets(
    'Windows startup leaves accessibility activation to the Flutter engine',
    (WidgetTester tester) async {
      expect(SemanticsBinding.instance.semanticsEnabled, isFalse);
      app.main();
      expect(SemanticsBinding.instance.semanticsEnabled, isFalse);

      tester.binding.platformDispatcher.semanticsEnabledTestValue = true;
      try {
        expect(SemanticsBinding.instance.semanticsEnabled, isTrue);
      } finally {
        tester.binding.platformDispatcher.clearSemanticsEnabledTestValue();
      }
    },
    semanticsEnabled: false,
    variant: TargetPlatformVariant.only(TargetPlatform.windows),
  );
}
