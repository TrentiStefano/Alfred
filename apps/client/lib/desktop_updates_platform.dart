import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;

import 'desktop_updates_platform_stub.dart'
    if (dart.library.io) 'desktop_updates_platform_io.dart'
    as platform;

Widget? createDesktopUpdatesSettings({http.Client? client}) =>
    platform.createDesktopUpdatesSettings(client: client);

Widget? createDesktopUpdateMonitor({http.Client? client}) =>
    platform.createDesktopUpdateMonitor(client: client);
