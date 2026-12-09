# Alfred releases

Stable releases are built from `vX.Y.Z` Git tags by `.github/workflows/release.yml`. The build matrix creates Windows x64, macOS arm64, macOS x64, Debian amd64, and Windows host installers. It uploads those files as workflow artifacts first. A separate staging job checks the exact target set, signs the release manifest, verifies every file's size and SHA-256 digest, and only then makes the complete set available to the publish job.

The release requires these repository settings:

- Actions variable `ALFRED_RELEASE_PUBLIC_KEY`: base64 Ed25519 SubjectPublicKeyInfo DER.
- Actions secret `ALFRED_RELEASE_PRIVATE_KEY` in the protected `release` environment: base64 Ed25519 PKCS#8 DER for the matching signing key. Require approval for that environment before signing production artifacts.

Native OS signing is optional and uses only the credentials that are configured:

- Windows: Actions secrets `ALFRED_WINDOWS_CERTIFICATE` (base64 PFX) and `ALFRED_WINDOWS_CERTIFICATE_PASSWORD`. Tag builds Authenticode-sign the Desktop executable and both installers; pull request builds never receive the certificate.
- macOS: without a Developer ID identity the app is ad-hoc signed, so Gatekeeper asks the person to confirm the first launch. Developer ID signing and notarization are not configured yet.

Each package script installs or mounts what it built and checks the installed payload before the artifact is uploaded.

The private key is used only by the staging job and must not be added to the repository. Pull requests generate a temporary key pair for validation. Stable tag builds must target a commit already reachable from `main`, run full repository verification and the build matrix, then sign inside the protected `release` environment. GitHub first creates the release as a draft and only publishes it after every signed artifact has uploaded. Generate a key pair with Node 24 or newer:

```js
import { generateKeyPairSync } from "node:crypto";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
process.stdout.write(
  `ALFRED_RELEASE_PRIVATE_KEY=${privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")}\n`,
);
process.stdout.write(
  `ALFRED_RELEASE_PUBLIC_KEY=${publicKey.export({ format: "der", type: "spki" }).toString("base64")}\n`,
);
```

Each Desktop build embeds the stable version and public key with `ALFRED_RELEASE_VERSION` and `ALFRED_RELEASE_PUBLIC_KEY` Dart defines. The Windows host payload carries the same values in `host/release.json`. It keeps the daemon, matching Flutter web bundle, and Node runtime under `host/`; it does not contain owner configuration or state. The launcher requires `ALFRED_DATA_DIR` to point to a separate persistent directory.

The Windows host installer is payload-only. Passing `/DIR=<empty-directory> /VERYSILENT /SUPPRESSMSGBOXES /NORESTART` writes `host/` below the selected directory and does not create or start a service. The package includes the commands for [setting up and upgrading the host](windows-host-install.md).
