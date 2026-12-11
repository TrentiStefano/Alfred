import 'package:flutter/foundation.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter/widgets.dart';

import 'app.dart';
import 'browser_history.dart';
import 'daemon_config.dart';
import 'profile_client.dart';

/// Whether startup turns the semantics tree on before any assistive client asks.
///
/// The web client exposes its semantics DOM at startup for browser access. iOS
/// Safari is the exception: with semantics forced on, tapping a text field
/// shows no keyboard (#72), and iOS still enables semantics on demand for
/// VoiceOver. Native platforms let the embedder enable semantics when an
/// assistive client requests them. Forcing them on exposes every Windows
/// session to the accessibility-bridge crash tracked in flutter/flutter#175041.
bool forcesSemanticsAtStartup({
  required bool isWeb,
  required TargetPlatform platform,
}) => isWeb && platform != TargetPlatform.iOS;

void main() {
  disableBrowserHistory();
  WidgetsFlutterBinding.ensureInitialized();
  if (forcesSemanticsAtStartup(
    isWeb: kIsWeb,
    platform: defaultTargetPlatform,
  )) {
    SemanticsBinding.instance.ensureSemantics();
  }
  runApp(
    AlfredApp(
      daemonBaseUri: resolveDaemonBaseUri(),
      profileStorage: const SecureProfileSessionStorage(),
      initialApprovalId: kIsWeb ? approvalIdFromLink(Uri.base) : null,
      initialTriggerId: kIsWeb ? triggerIdFromLink(Uri.base) : null,
    ),
  );
}
