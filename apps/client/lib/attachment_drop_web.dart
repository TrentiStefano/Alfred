import 'dart:js_interop';

import 'attachment_drop.dart';
import 'attachment_picker.dart';

@JS('alfredAttach')
external _AlfredAttach? get _alfredAttach;

/// `window.alfredAttach` from web/alfred_attach.js.
extension type _AlfredAttach(JSObject _) implements JSObject {
  external JSFunction listen(
    JSFunction onFiles,
    JSFunction onHover,
    int maxPhotoSide,
  );
}

extension type _Picked(JSObject _) implements JSObject {
  external String get name;
  external String get type;
  external JSUint8Array get data;
}

AttachmentDropSource? createAttachmentDropSource() =>
    _alfredAttach == null ? null : const _WebAttachmentDropSource();

final class _WebAttachmentDropSource implements AttachmentDropSource {
  const _WebAttachmentDropSource();

  @override
  void Function() listen({
    required void Function(List<PickedFile> files) onFiles,
    required void Function(bool hovering) onHover,
  }) {
    final _AlfredAttach? bridge = _alfredAttach;
    if (bridge == null) return () {};
    final JSFunction stop = bridge.listen(
      ((JSArray<_Picked> picked) {
        onFiles(<PickedFile>[
          for (final _Picked file in picked.toDart)
            PickedFile(
              name: file.name,
              mediaType: file.type.isEmpty
                  ? 'application/octet-stream'
                  : file.type,
              bytes: file.data.toDart,
            ),
        ]);
      }).toJS,
      ((bool hovering) => onHover(hovering)).toJS,
      maxPhotoSide,
    );
    return () {
      stop.callAsFunction();
    };
  }
}
