import 'dart:io';

import 'desktop_updates.dart';

DesktopInstallerLauncher createInstallerLauncher() =>
    _ProcessInstallerLauncher();

final class _ProcessInstallerLauncher implements DesktopInstallerLauncher {
  @override
  Future<void> launch(String path) async {
    if (Platform.isLinux) {
      try {
        await Process.start('xdg-open', <String>[
          path,
        ], mode: ProcessStartMode.detached);
        return;
      } on ProcessException {
        await Process.start('gio', <String>[
          'open',
          path,
        ], mode: ProcessStartMode.detached);
        return;
      }
    }
    final (String executable, List<String> arguments) = Platform.isWindows
        ? ('explorer.exe', <String>[path])
        : Platform.isMacOS
        ? ('open', <String>[path])
        : throw const DesktopUpdateException(
            'Installer handoff is unavailable on this platform.',
          );
    await Process.start(executable, arguments, mode: ProcessStartMode.detached);
  }
}
