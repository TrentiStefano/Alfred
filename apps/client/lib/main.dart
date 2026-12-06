import 'package:flutter/foundation.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter/widgets.dart';

import 'app.dart';
import 'daemon_config.dart';
import 'profile_client.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  // The web client exposes its semantics DOM at startup for browser access.
  // Native platforms let the embedder enable semantics when an assistive
  // client requests them. Forcing them on exposes every Windows session to
  // the accessibility-bridge crash tracked in flutter/flutter#175041.
  if (kIsWeb) {
    SemanticsBinding.instance.ensureSemantics();
  }
  runApp(
    AlfredApp(
      daemonBaseUri: resolveDaemonBaseUri(),
      profileStorage: const SecureProfileSessionStorage(),
      initialApprovalId: kIsWeb ? approvalIdFromLink(Uri.base) : null,
    ),
  );
}
