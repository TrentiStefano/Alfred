import 'desktop_updates.dart';

DesktopInstallerLauncher createInstallerLauncher() =>
    _UnsupportedInstallerLauncher();

final class _UnsupportedInstallerLauncher implements DesktopInstallerLauncher {
  @override
  Future<void> launch(String path) => throw const DesktopUpdateException(
    'Installer handoff is unavailable on this platform.',
  );
}
