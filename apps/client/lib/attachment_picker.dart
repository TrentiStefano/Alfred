import 'dart:typed_data';
import 'dart:ui' show Rect;

import 'attachment_picker_io.dart'
    if (dart.library.js_interop) 'attachment_picker_web.dart'
    as impl;

/// Where the Chat composer's "+" menu takes a photo or file from.
enum AttachmentSource { camera, photos, files }

/// The long side of a photo, in pixels, after the device downscales it.
const int maxPhotoSide = 2048;

/// A photo or file the person picked, before it is uploaded.
class PickedFile {
  const PickedFile({
    required this.name,
    required this.mediaType,
    required this.bytes,
  });

  final String name;
  final String mediaType;
  final Uint8List bytes;

  bool get isPhoto => mediaType.startsWith('image/');
}

/// Opens the platform's camera, photo library or file picker.
abstract interface class AttachmentPicker {
  /// Whether [AttachmentSource.camera] is offered (the iPhone app).
  bool get canUseCamera;

  /// What the person picked; empty when they cancelled. [anchor] is the "+" button on screen,
  /// where the browser's own picker menu then grows from.
  Future<List<PickedFile>> pick(AttachmentSource source, {Rect? anchor});
}

AttachmentPicker platformAttachmentPicker() => impl.createAttachmentPicker();
