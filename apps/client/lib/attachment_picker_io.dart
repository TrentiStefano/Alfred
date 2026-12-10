import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:file_picker/file_picker.dart' as fp;

import 'attachment_picker.dart';

AttachmentPicker createAttachmentPicker() => const _DesktopAttachmentPicker();

const Map<String, String> _mediaTypes = <String, String>{
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'png': 'image/png',
  'gif': 'image/gif',
  'webp': 'image/webp',
  'heic': 'image/heic',
  'txt': 'text/plain',
  'md': 'text/markdown',
  'markdown': 'text/markdown',
  'csv': 'text/csv',
  'json': 'application/json',
  'pdf': 'application/pdf',
};

/// The Desktop app's file dialog. Desktop has no camera entry.
final class _DesktopAttachmentPicker implements AttachmentPicker {
  const _DesktopAttachmentPicker();

  @override
  bool get canUseCamera => false;

  @override
  Future<List<PickedFile>> pick(
    AttachmentSource source, {
    ui.Rect? anchor,
  }) async {
    final List<fp.PlatformFile> files = await fp.FilePicker.pickFiles(
      type: source == AttachmentSource.files
          ? fp.FileType.custom
          : fp.FileType.image,
      allowedExtensions: source == AttachmentSource.files
          ? const <String>['txt', 'md', 'markdown', 'csv', 'json', 'pdf']
          : null,
    );
    final List<PickedFile> picked = <PickedFile>[];
    for (final fp.PlatformFile file in files) {
      final String mediaType =
          _mediaTypes[file.extension?.toLowerCase()] ??
          'application/octet-stream';
      final PickedFile original = PickedFile(
        name: file.name,
        mediaType: mediaType,
        bytes: await file.readAsBytes(),
      );
      picked.add(original.isPhoto ? await _downscale(original) : original);
    }
    return picked;
  }
}

/// The photo at most [maxPhotoSide] pixels on its long side. A photo already
/// small enough goes as it is; a larger one is redrawn as PNG, the format the
/// engine can write. One it can't decode goes as it is, for the daemon to judge.
Future<PickedFile> _downscale(PickedFile photo) async {
  try {
    final ui.ImmutableBuffer buffer = await ui.ImmutableBuffer.fromUint8List(
      photo.bytes,
    );
    final ui.ImageDescriptor descriptor = await ui.ImageDescriptor.encoded(
      buffer,
    );
    final int longSide = descriptor.width > descriptor.height
        ? descriptor.width
        : descriptor.height;
    if (longSide <= maxPhotoSide) {
      descriptor.dispose();
      buffer.dispose();
      return photo;
    }
    final double scale = maxPhotoSide / longSide;
    final ui.Codec codec = await descriptor.instantiateCodec(
      targetWidth: (descriptor.width * scale).round(),
      targetHeight: (descriptor.height * scale).round(),
    );
    final ui.FrameInfo frame = await codec.getNextFrame();
    final ByteData? png = await frame.image.toByteData(
      format: ui.ImageByteFormat.png,
    );
    frame.image.dispose();
    codec.dispose();
    descriptor.dispose();
    buffer.dispose();
    if (png == null) return photo;
    final int dot = photo.name.lastIndexOf('.');
    return PickedFile(
      name: '${dot > 0 ? photo.name.substring(0, dot) : photo.name}.png',
      mediaType: 'image/png',
      bytes: png.buffer.asUint8List(),
    );
  } on Exception {
    return photo;
  }
}
