import 'attachment_drop.dart';

/// The installed Desktop app. Drag-and-drop from the OS and pasting an image
/// need a plugin (see [AttachmentDropSource]); until one is added there is no
/// source, and the Chat composer offers only the "+" menu.
AttachmentDropSource? createAttachmentDropSource() => null;
