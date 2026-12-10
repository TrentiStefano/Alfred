import 'dart:js_interop';
import 'dart:typed_data';

@JS('alfredAttach')
external _AlfredAttach? get _alfredAttach;

/// `window.alfredAttach` from web/alfred_attach.js.
extension type _AlfredAttach(JSObject _) implements JSObject {
  external void open(String name, String type, JSUint8Array data);
}

/// Opens the bytes as a blob URL in a new tab.
Future<void> openAttachmentFile(
  String name,
  String mediaType,
  Uint8List bytes,
) async {
  final _AlfredAttach? bridge = _alfredAttach;
  if (bridge == null) throw StateError('The attach bridge is missing.');
  bridge.open(name, mediaType, bytes.toJS);
}
