import 'dart:io';

/// Opens a validated `http`/`https` external URI using the OS launcher.
Future<void> openExternalLink(Uri uri) async {
  if (uri.scheme != 'http' && uri.scheme != 'https') return;
  final String url = uri.toString();
  if (Platform.isWindows) {
    await Process.run('explorer.exe', <String>[url]);
    return;
  }
  await Process.run(Platform.isMacOS ? 'open' : 'xdg-open', <String>[url]);
}
