import 'dart:typed_data';

import 'attachment_opener_io.dart'
    if (dart.library.js_interop) 'attachment_opener_web.dart'
    as impl;
import 'ws_protocol.dart';

/// Hands a file Attachment's bytes to the device: a new browser tab on the
/// web, the operating system's default app on Desktop. Throws if it can't.
typedef AttachmentOpener = Future<void> Function(
  AttachmentRef attachment,
  Uint8List bytes,
);

Future<void> openAttachmentFile(AttachmentRef attachment, Uint8List bytes) =>
    impl.openAttachmentFile(attachment.name, attachment.mediaType, bytes);
