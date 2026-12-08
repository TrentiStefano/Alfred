# Desktop and host packages update independently

Alfred publishes Desktop installers for Windows, macOS, and Debian-based Linux alongside a separate Windows host package. The host package pairs the daemon with the iPhone Home Screen app it serves, so the Owner can upgrade the host independently of Desktop installations and back up the daemon's state before an upgrade, as required by [ADR 0007](0007-daemon-runs-on-the-host.md).

## Consequences

- Profiles can check for Desktop updates manually from Settings. Automatic checks are off by default and run weekly when enabled. An available release is shown in Alfred with release notes, and installation starts after the person chooses **Install**.
- The Owner controls a separate opt-in for automatic host update checks. Host update notices are visible to the Owner. Alfred shows one dismissible notice per available version.
- Alfred verifies a signed release manifest and the SHA-256 digest of the selected installer or host package before handing it off. Native OS signing uses the credentials available for that platform.
- The Owner starts the host upgrade on the Windows host. The daemon finishes active work before stopping. The updater backs up persistent state, installs the daemon and web app together, and checks startup. Recovery after a failed storage migration uses the pre-upgrade backup.
