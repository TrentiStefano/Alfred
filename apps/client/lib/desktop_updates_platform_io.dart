import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';

import 'desktop_updates.dart';

DesktopUpdateController? _sharedController;

DesktopUpdateController _controller(http.Client? client) =>
    _sharedController ??= DesktopUpdateController(
      checker: createDesktopReleaseChecker(client: client),
      storage: FileDesktopUpdateStorage(),
    );

Widget createDesktopUpdatesSettings({http.Client? client}) =>
    DesktopUpdatesSettings(controller: _controller(client));

Widget createDesktopUpdateMonitor({http.Client? client}) =>
    DesktopUpdateMonitor(controller: _controller(client));
