import 'dart:io';
import 'dart:typed_data';

import 'package:path_provider/path_provider.dart';

/// Saves the bytes to a temporary file and opens it with the operating
/// system's default app.
Future<void> openAttachmentFile(
  String name,
  String mediaType,
  Uint8List bytes,
) async {
  final Directory temp = await getTemporaryDirectory();
  final Directory folder = await Directory(
    '${temp.path}${Platform.pathSeparator}alfred_attachments',
  ).create(recursive: true);
  // One folder per open, so two files with the same name never collide.
  final Directory own = await folder.createTemp();
  // Only plain characters: the name reaches the operating system's opener.
  final String safeName = name.replaceAll(RegExp(r'[^A-Za-z0-9._ -]'), '_');
  final File file = File('${own.path}${Platform.pathSeparator}$safeName');
  await file.writeAsBytes(bytes, flush: true);
  if (Platform.isWindows) {
    // Explorer opens the file with its default app and, unlike `cmd /c start`,
    // never reads the path as a command line. Its exit code means nothing.
    await Process.run('explorer.exe', <String>[file.path]);
    return;
  }
  final ProcessResult result = await Process.run(
    Platform.isMacOS ? 'open' : 'xdg-open',
    <String>[file.path],
  );
  if (result.exitCode != 0) {
    throw ProcessException('open', <String>[file.path], '', result.exitCode);
  }
}
