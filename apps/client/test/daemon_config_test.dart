import 'package:alfred_client/daemon_config.dart';
import 'package:alfred_client/daemon_health.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test(
    'parseValidDaemonUri accepts valid http/https URIs and rejects others',
    () {
      expect(
        parseValidDaemonUri('http://127.0.0.1:4041'),
        Uri.parse('http://127.0.0.1:4041'),
      );
      expect(
        parseValidDaemonUri('https://alfred.example:8443'),
        Uri.parse('https://alfred.example:8443'),
      );
      expect(parseValidDaemonUri(null), isNull);
      expect(parseValidDaemonUri('   '), isNull);
      expect(parseValidDaemonUri('ws://127.0.0.1:4041'), isNull);
      expect(parseValidDaemonUri('javascript:alert(1)'), isNull);
      expect(parseValidDaemonUri('http://'), isNull);
    },
  );

  test(
    'resolveWebDaemonBaseUri overrides fallback when ?daemonUrl is valid',
    () {
      expect(
        resolveWebDaemonBaseUri(
          pageUri: Uri.parse(
            'http://127.0.0.1:8080/?daemonUrl=http%3A%2F%2F127.0.0.1%3A4055',
          ),
          fallbackUrl: kDefaultDaemonUrl,
        ),
        Uri.parse('http://127.0.0.1:4055'),
      );
      expect(
        resolveWebDaemonBaseUri(
          pageUri: Uri.parse('http://127.0.0.1:8080/?daemonUrl=ftp://bad'),
          fallbackUrl: kDefaultDaemonUrl,
        ),
        Uri.parse(kDefaultDaemonUrl),
      );
    },
  );

  test(
    'resolveWebDaemonBaseUri uses the page origin when served by the daemon',
    () {
      expect(
        resolveWebDaemonBaseUri(
          pageUri: Uri.parse('https://alfred-dev.example.ts.net/approvals/abc'),
          fallbackUrl: kDefaultDaemonUrl,
          servedByDaemon: true,
        ),
        Uri.parse('https://alfred-dev.example.ts.net'),
      );
      expect(
        resolveWebDaemonBaseUri(
          pageUri: Uri.parse('http://127.0.0.1:4040/'),
          fallbackUrl: 'http://192.0.2.1:9999',
          servedByDaemon: true,
        ),
        Uri.parse('http://127.0.0.1:4040'),
      );
      expect(
        resolveWebDaemonBaseUri(
          pageUri: Uri.parse(
            'https://alfred-dev.example.ts.net/?daemonUrl=http%3A%2F%2F127.0.0.1%3A4055',
          ),
          fallbackUrl: kDefaultDaemonUrl,
          servedByDaemon: true,
        ),
        Uri.parse('http://127.0.0.1:4055'),
        reason: 'an explicit ?daemonUrl still wins',
      );
      expect(
        resolveWebDaemonBaseUri(
          pageUri: Uri.parse('http://localhost:53000/'),
          fallbackUrl: kDefaultDaemonUrl,
        ),
        Uri.parse(kDefaultDaemonUrl),
        reason: 'a page not served by the daemon keeps the configured default',
      );
    },
  );

  test('approvalIdFromLink reads only /approvals/<id> links', () {
    expect(
      approvalIdFromLink(
        Uri.parse('https://alfred-dev.example.ts.net/approvals/apv-1a2b'),
      ),
      'apv-1a2b',
    );
    expect(
      approvalIdFromLink(Uri.parse('http://127.0.0.1:4040/approvals/apv-9/')),
      'apv-9',
    );
    expect(approvalIdFromLink(Uri.parse('http://127.0.0.1:4040/')), isNull);
    expect(
      approvalIdFromLink(Uri.parse('http://127.0.0.1:4040/approvals/')),
      isNull,
    );
    expect(
      approvalIdFromLink(Uri.parse('http://127.0.0.1:4040/approvals/a/b')),
      isNull,
    );
  });

  test('triggerIdFromLink reads only /triggers/<id> links', () {
    expect(
      triggerIdFromLink(
        Uri.parse('https://alfred-dev.example.ts.net/triggers/t-1'),
      ),
      't-1',
    );
    expect(
      triggerIdFromLink(Uri.parse('http://127.0.0.1:4040/triggers/')),
      isNull,
    );
    expect(
      triggerIdFromLink(Uri.parse('http://127.0.0.1:4040/approvals/a')),
      isNull,
    );
  });

  test('resolveDaemonBaseUri uses IO env override when valid', () {
    expect(
      resolveDaemonBaseUri(envDaemonUrl: 'http://127.0.0.1:4999'),
      Uri.parse('http://127.0.0.1:4999'),
    );
    expect(
      resolveDaemonBaseUri(envDaemonUrl: ''),
      Uri.parse(kDefaultDaemonUrl),
    );
  });
}
