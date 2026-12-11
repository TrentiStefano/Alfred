import 'daemon_config_stub.dart'
    if (dart.library.js_interop) 'daemon_config_web.dart'
    if (dart.library.io) 'daemon_config_io.dart'
    as platform;
import 'daemon_health.dart';

const String _compileTimeDaemonUrl = String.fromEnvironment(
  'ALFRED_DAEMON_URL',
  defaultValue: kDefaultDaemonUrl,
);

/// Parses [raw] if it is a valid `http` or `https` URI with an authority.
Uri? parseValidDaemonUri(String? raw) {
  if (raw == null) {
    return null;
  }
  final String trimmed = raw.trim();
  if (trimmed.isEmpty) {
    return null;
  }
  final Uri? parsed = Uri.tryParse(trimmed);
  if (parsed == null || !parsed.hasAuthority || parsed.host.isEmpty) {
    return null;
  }
  if (parsed.scheme != 'http' && parsed.scheme != 'https') {
    return null;
  }
  return parsed;
}

/// Resolves the daemon for a web page: `?daemonUrl=...` first, then the page's
/// own origin when the daemon served it, then [fallbackUrl].
Uri resolveWebDaemonBaseUri({
  required Uri pageUri,
  required String fallbackUrl,
  bool servedByDaemon = false,
}) {
  final Uri? queryOverride = parseValidDaemonUri(
    pageUri.queryParameters['daemonUrl'],
  );
  if (queryOverride != null) {
    return queryOverride;
  }
  if (servedByDaemon) {
    final Uri? origin = parseValidDaemonUri(pageUri.origin);
    if (origin != null) {
      return origin;
    }
  }
  return Uri.parse(fallbackUrl);
}

final RegExp _approvalLink = RegExp(r'^/approvals/([A-Za-z0-9_-]{1,128})/?$');

/// The Approval a `/approvals/<id>` link points at, such as a notification's.
String? approvalIdFromLink(Uri page) =>
    _approvalLink.firstMatch(page.path)?.group(1);

final RegExp _triggerLink = RegExp(r'^/triggers/([A-Za-z0-9_-]{1,128})/?$');

/// The Trigger a `/triggers/<id>` link points at, such as a notification's.
String? triggerIdFromLink(Uri page) =>
    _triggerLink.firstMatch(page.path)?.group(1);

/// Resolves the daemon base URI from runtime overrides or compile-time defaults.
Uri resolveDaemonBaseUri({Uri? webPageUri, String? envDaemonUrl}) {
  return platform.resolvePlatformDaemonBaseUri(
    fallbackUrl: _compileTimeDaemonUrl,
    webPageUri: webPageUri,
    envDaemonUrl: envDaemonUrl,
  );
}
