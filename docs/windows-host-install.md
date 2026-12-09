# Install and update the Windows host

The Windows host package contains the daemon, its Node runtime, and the matching iPhone Home Screen app. The Desktop installer is a separate download.

## Install on the host

Run the Windows host installer from Alfred's GitHub Release. Use the same Windows account that runs Alfred and owns its model credentials. Run the setup command from the installed package's directory, which contains `host`. Choose a deployment directory under your account and a separate state directory. To adopt a source installation, stop that daemon first and pass its existing state and configuration paths.

```powershell
$deployment = Join-Path $env:LOCALAPPDATA 'AlfredHost'
$state = Join-Path $env:LOCALAPPDATA 'AlfredState'
.\host\node\node.exe .\host\management\host-windows.ts setup $deployment $state 4040
```

Pass the absolute path to your existing `.env` as the last argument if needed. Use absolute paths in host configuration. The scheduled task starts under your Windows account now and at future sign-ins, independently of the Desktop app. Keep your existing tailnet HTTPS route pointed at the daemon's loopback port.

On a fresh state directory, run Owner setup once with the same state path before signing in. Use a password of at least 12 characters.

```powershell
$env:ALFRED_DATA_DIR = $state
$owner = Get-Credential -Message "Create the Alfred Owner"
@{ username = $owner.UserName; password = $owner.GetNetworkCredential().Password } |
    ConvertTo-Json -Compress | .\host\alfred-daemon.cmd setup-owner
```

If you need to start an existing deployment manually, run `.\host\node\node.exe .\host\management\host-windows.ts start $deployment`.

## Upgrade on the host

Open **Settings** as the Owner to see host releases and manage the separate automatic check preference. Download the Windows host installer, `release-manifest.json`, and `release-manifest.sig` for the same release from GitHub.

```powershell
.\host\node\node.exe .\host\management\host-windows.ts update $deployment release-manifest.json release-manifest.sig Alfred-Host-1.2.3-windows-x64.exe
```

The updater verifies and stages the package, allows up to ten minutes for active work to finish, and saves the stopped daemon's state in the deployment's `backups` directory. It activates the paired daemon and web app, then checks the release version and web response. If the new release fails its startup checks, the updater stops it, restores the prior state and version, and restarts the previous release. Treat the backups as private because they contain Alfred's state and secrets.
