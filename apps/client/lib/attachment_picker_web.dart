import 'dart:js_interop';
import 'dart:ui' show Rect;

import 'attachment_picker.dart';

@JS('alfredAttach')
external _AlfredAttach? get _alfredAttach;

/// `window.alfredAttach` from web/alfred_attach.js.
extension type _AlfredAttach(JSObject _) implements JSObject {
  external JSPromise<JSArray<_Picked>> pick(
    String source,
    int maxPhotoSide, [
    JSArray<JSNumber>? anchor,
  ]);
}

extension type _Picked(JSObject _) implements JSObject {
  external String get name;
  external String get type;
  external JSUint8Array get data;
}

AttachmentPicker createAttachmentPicker() => const _WebAttachmentPicker();

final class _WebAttachmentPicker implements AttachmentPicker {
  const _WebAttachmentPicker();

  @override
  bool get canUseCamera => true;

  @override
  Future<List<PickedFile>> pick(AttachmentSource source, {Rect? anchor}) async {
    final _AlfredAttach? bridge = _alfredAttach;
    if (bridge == null) return const <PickedFile>[];
    final JSArray<_Picked> picked = await bridge
        .pick(
          source.name,
          maxPhotoSide,
          anchor == null
              ? null
              : <JSNumber>[
                  anchor.left.toJS,
                  anchor.top.toJS,
                  anchor.width.toJS,
                  anchor.height.toJS,
                ].toJS,
        )
        .toDart;
    return <PickedFile>[
      for (final _Picked file in picked.toDart)
        PickedFile(
          name: file.name,
          mediaType: file.type.isEmpty ? 'application/octet-stream' : file.type,
          bytes: file.data.toDart,
        ),
    ];
  }
}
