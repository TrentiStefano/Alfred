import 'dart:js_interop';

@JS('window.open')
external void _windowOpen(String url, String target, String features);

/// Opens a validated `http`/`https` external URI in a new browser tab.
Future<void> openExternalLink(Uri uri) async {
  if (uri.scheme != 'http' && uri.scheme != 'https') return;
  _windowOpen(uri.toString(), '_blank', 'noopener,noreferrer');
}
