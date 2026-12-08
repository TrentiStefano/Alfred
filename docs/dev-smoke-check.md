# Manual Dev Smoke Check (Real Pi Provider — Opt-in)

Use this checklist to verify Slice 1 ("Talk to Alfred") end-to-end against your real Pi provider configuration (outside CI) without committing any secrets or personal configuration.

> **Public-repo rule:** Never commit `auth.json`, `.env`, `apps/daemon/agents/main.local.md`, or `data/` files. All `*.local.*` and `data/` paths are gitignored and enforced by `pnpm check:repo`.

## Prerequisites

1. Node `>=24`, `pnpm`, and Flutter `3.47+` installed.
2. Workspace dependencies installed:
   ```sh
   pnpm install
   cd apps/client && flutter pub get && cd ../..
   ```
3. Your Pi credentials already configured locally (e.g., `~/.pi/agent/auth.json` via Pi CLI login / API key setup). `ModelRuntime.create()` reads Pi's existing `auth.json` and `models.json` automatically.

## 1. Configure your local Main Agent (gitignored)

Copy the committed template to a gitignored local override:

```sh
cp apps/daemon/agents/main.example.md apps/daemon/agents/main.local.md
```

Edit `apps/daemon/agents/main.local.md` to select your Haiku 5.5 model from Pi (the committed example uses `anthropic/claude-haiku-5-5`; use the exact id your Pi model catalog lists) and any personal system instructions.

## 2. Set up the Owner on the daemon host

Run setup as the OS account that runs the daemon. Use the same `ALFRED_DATA_DIR`
for setup and normal startup. In PowerShell 7, enter the credentials at the prompts.

```powershell
@{
  username = Read-Host 'Owner username'
  password = Read-Host 'Owner password (12 or more characters)' -MaskInput
} | ConvertTo-Json -Compress | pnpm --filter @alfred/daemon start setup-owner
```

The command reads a JSON object with `username` and `password` from standard
input. The first successful setup claims the existing `main.sqlite` and Main
Agent configuration for the Owner. Running setup again leaves the Owner and
Thread history intact.

## 3. Start the Alfred daemon

```sh
pnpm --filter @alfred/daemon start
```

Optional environment variables:

- `ALFRED_DAEMON_HOST` (default `127.0.0.1`)
- `ALFRED_DAEMON_PORT` (default `4040`)
- `ALFRED_DATA_DIR` (default `data/` at the repository root, gitignored)
- `ALFRED_MAIN_AGENT_PATH` (optional explicit path instead of `apps/daemon/agents/main.local.md`)

Verify `/health` responds:

```sh
curl http://127.0.0.1:4040/health
```

Expected: `{"ok":true,"service":"alfred-daemon","protocolVersion":1}`.

## 4. Connect a Flutter client

For remote access, serve the daemon and the iPhone PWA over HTTPS. Local
development can use loopback HTTP.

### Option A — Web client served by the daemon

Build the web client, then start (or restart) the daemon. When
`apps/client/build/web/index.html` exists, the daemon serves the app and its
API from the same address. Set `ALFRED_WEB_ROOT` to serve a build from
another folder.

```sh
cd apps/client
flutter build web
cd ../..
pnpm --filter @alfred/daemon start
```

Open `http://127.0.0.1:4040/`. The app uses the address it was loaded from, so
no `?daemonUrl=` is needed.

For quick UI work you can still run `flutter run -d chrome`. That page is not
served by the daemon, so it connects to `http://127.0.0.1:4040` (or the
`?daemonUrl=` you pass).

### Option A on iPhone — over your tailnet

The phone must be on your tailnet (Tailscale app connected). Do these once:

1. **Rename the dev PC in Tailscale first.** HTTPS certificates are public, and
   every machine name you request one for is published in public Certificate
   Transparency logs, permanently. In the Tailscale admin console, open
   **Machines**, choose this PC, and rename it to something neutral such as
   `alfred-dev`. This changes only the Tailscale name, not the Windows name.
2. In the admin console's **DNS** page, make sure **MagicDNS** is on, then
   enable **HTTPS Certificates**.
3. With the daemon running, publish it on your tailnet only (not Funnel):

   ```powershell
   tailscale serve --bg 4040
   ```

   `tailscale serve status` shows the address, of the form
   `https://alfred-dev.<your-tailnet>.ts.net`. `tailscale serve reset` stops it.

On the iPhone (iOS 18.4 or later):

1. Open the `https://…ts.net` address in Safari and sign in.
2. Tap the Share button, choose **Add to Home Screen**, then tap **Add**.
3. Open Alfred from its Home Screen icon. It opens as its own app, and
   **Settings** no longer shows the "Add to Home Screen" steps.

Keep the tailnet address out of commits, issues and screenshots.

To check Approvals, notifications and the badge on a real iPhone, follow
[iphone-checklist.md](iphone-checklist.md).

### Option B — Desktop client

The Windows build requires the MSVC ATL component for the secure-storage plugin.
On Linux, install the libsecret development package and run a desktop keyring service.

Run directly with Flutter or run the compiled binary (`flutter build windows` / `linux` / `macos`):

```sh
ALFRED_DAEMON_URL=http://127.0.0.1:4040 flutter run -d windows
```

## 5. Verify live streaming and SQLite persistence

1. Sign in as the Owner and confirm the status chip shows `Connected`.
2. Send a prompt and watch the status chip transition `Streaming` → `Connected` as incremental deltas arrive.
3. Stop the daemon (`Ctrl+C`) and restart `pnpm --filter @alfred/daemon start`.
4. Reopen or refresh the client and confirm the previous Thread messages reload from SQLite with zero duplicates.
5. Run `pnpm check:repo` to verify no local files or secrets are tracked by git.

Open **Profile** to create a Profile or reset its password. Give the recipient
their temporary password so they can sign in and choose a new one. Use
**Switch Profile** to sign in as another Profile on the same device.
