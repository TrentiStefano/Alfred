import 'external_link_opener_io.dart'
    if (dart.library.js_interop) 'external_link_opener_web.dart'
    as impl;

/// Opens a validated `http`/`https` external URI outside Alfred.
Future<void> openExternalLink(Uri uri) => impl.openExternalLink(uri);
