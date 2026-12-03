import 'package:flutter/semantics.dart';
import 'package:flutter/widgets.dart';

import 'app.dart';
import 'daemon_config.dart';
import 'profile_client.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  SemanticsBinding.instance.ensureSemantics();
  runApp(
    AlfredApp(
      daemonBaseUri: resolveDaemonBaseUri(),
      profileStorage: const SecureProfileSessionStorage(),
    ),
  );
}
