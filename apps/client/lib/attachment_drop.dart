import 'attachment_drop_io.dart'
    if (dart.library.js_interop) 'attachment_drop_web.dart'
    as impl;
import 'attachment_picker.dart';

/// Photos and files dropped on the Chat composer, or pasted into it.
///
/// Only the wide layouts listen: the web build on a Desktop-sized browser, and
/// the installed Desktop app once a plugin provides a source.
abstract interface class AttachmentDropSource {
  /// Starts delivering what is dropped or pasted, until the returned function
  /// is called. [onFiles] gets the photos (already downscaled) and files;
  /// [onHover] says whether a drag is over the window, to show a drop target.
  void Function() listen({
    required void Function(List<PickedFile> files) onFiles,
    required void Function(bool hovering) onHover,
  });
}

/// The platform's drop and paste source; null where none is available (the
/// installed Desktop app has no plugin for it yet).
AttachmentDropSource? platformAttachmentDropSource() =>
    impl.createAttachmentDropSource();
