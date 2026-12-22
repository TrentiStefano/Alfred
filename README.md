# Alfred

Alfred is a self-hosted personal assistant for Desktop and iPhone. Ask what’s on your calendar, send a photo of a shopping list, or have a morning Briefing waiting on your phone. The daemon keeps working when you close the app. You choose the model, the services each Agent can reach, and which changes need your Approval.

[Website](https://trentistefano.github.io/Alfred/) · [Get started](#get-started) · [Connect services](docs/connectors-setup.md) · [Troubleshooting](#troubleshooting) · [MIT license](LICENSE)

[![Alfred showing a calendar reply and a request to save a note](website/desktop.webp)](website/alfred.mp4)

The tour uses fictional data. The little Susuwatari beside a conversation is its Agent’s avatar. You can change its illustration and color.

## What you can do

| Start with                            | How it works                                                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| “What’s coming up today?”             | Connect a calendar and to-dos through Radicale and dav-mcp. A scheduled Trigger can send the answer to your phone as a Briefing. |
| “Find the instructions for the oven.” | Search a connected Paperless-ngx archive. You can also attach photos and files directly to a Thread.                             |
| “Add these ingredients to our list.”  | Give a Shopping Agent access to a private or shared Shopping List. Review a proposed batch before it changes the list.           |
| “Remind me to check this tomorrow.”   | A Follow-up resumes the same Thread once. Recurring and event-based work gets its own Trigger Thread.                            |
| “Ask my Shopping Agent.”              | The Main Agent can delegate and bring back the answer. A Handoff lets you continue directly with the Subagent.                   |

Dictation gives you an editable draft. Voice mode speaks replies and lets you interrupt. Both require local speech services. An Agent can also show an interactive **Surface** inside a Thread. Expand it into Canvas for more space, then return to the conversation. A Profile can pin Pages for quick access.

## Get started

Run from source for the development version. Check [Releases](https://github.com/TrentiStefano/Alfred/releases) for packaged builds. A Desktop installer provides the client only. For a packaged daemon and matching web client, follow the [Windows host guide](docs/windows-host-install.md).

### 1. Prepare the host

Use Node.js 24 or newer, pnpm 10.25.0, Flutter 3.47 or newer with Dart 3.13.2 or newer, and a model available to Pi. Run these commands in PowerShell 7 under the account that will run the daemon.

```powershell
git clone https://github.com/TrentiStefano/Alfred.git
Set-Location Alfred
pnpm install --frozen-lockfile
Push-Location apps/client
flutter pub get
flutter build web
Pop-Location
Copy-Item apps/daemon/agents/main.example.md apps/daemon/agents/main.local.md
```

On an existing installation, keep your local Agent file. Configure your provider through Pi under the same OS account. Alfred reads Pi’s `~/.pi/agent/auth.json` and model catalog. Edit `apps/daemon/agents/main.local.md` and replace the example `model` with the exact `provider/model` ID you have access to. Adjust instructions, Modules and Connectors there. You can start with `connectors: []` for a first conversation.

### 2. Create the Owner and start Alfred

Use a password of at least 12 characters. Keep the same state directory for setup and every subsequent start. The default is `data/` at the repository root.

```powershell
@{
  username = Read-Host 'Owner username'
  password = Read-Host 'Owner password' -MaskInput
} | ConvertTo-Json -Compress | pnpm --filter @alfred/daemon start setup-owner

pnpm --filter @alfred/daemon start
```

Open [the local app](http://127.0.0.1:4040/), sign in and look for **Connected**. Send a message, restart the daemon and refresh the page to check that the Thread returns. The [smoke check](docs/dev-smoke-check.md) covers alternative client builds and remote access.

### 3. Choose your devices

- **Desktop** — From `apps/client`, run `flutter run -d windows`, `flutter run -d macos` or `flutter run -d linux`. Windows needs MSVC ATL. Linux needs libsecret development files and a running keyring. Set `ALFRED_DAEMON_URL` for a different host.
- **iPhone** — Serve the app and daemon together through private HTTPS. Follow the [tailnet setup](docs/dev-smoke-check.md#option-a-on-iphone--over-your-tailnet), open the address in Safari and add it to the Home Screen. Open the installed app to enable notifications. Use the [iPhone checklist](docs/iphone-checklist.md) to test push and Approvals.
- **Other people** — Open **Profile** as the Owner and create a Profile. Give the recipient their temporary password privately. They choose a new one at sign-in. Each Profile has its own Agents, Threads and Approval inbox.

## What Alfred can access

The daemon runs Pi and Pi Durable on your machine and stores conversation state in SQLite. Desktop and the web app connect over HTTP and WebSocket. The public website is a static tour. Your own daemon serves your signed-in app.

**Self-hosting still leaves a choice of model provider.** A hosted model can receive prompts, attachment content and Tool results used in a conversation. Connected services receive the requests you allow. Review those destinations before using sensitive data. Use a self-hosted model if you need local inference.

- The Owner grants access to Systems of record. Limit each Agent to the Connectors it needs. For the optional SearXNG Connector, enable `ALFRED_SEARXNG_ENABLED=true` and configure the pinned image in [the environment example](.env.example). Alfred uses rootless Podman to isolate these Agent Environments.
- A Tool call is classified as `read`, `write` or `destructive`. Unknown Tools default to destructive. A Profile can tighten the Owner’s baseline.
- Review the exact proposed change in the Approval inbox. An expired request counts as rejected. Owner rules can require the Owner to decide.
- A **Standing Approval** can allow matching writes for one Profile and Tool. Restrict it by Agent, arguments or expiry. Unattended runs require explicit coverage. Destructive calls always need a fresh decision.
- Protect the host account, state, backups and credentials. Keep real configuration and tokens out of Git. Use loopback locally and private HTTPS from other devices.

## Configuration and maintenance

The daemon loads a local `.env` from the repository root when present. For a local Agent model, set `ALFRED_LOCAL_AGENT_MODEL` and point `ALFRED_LOCAL_AGENT_URL` at the model server (default `http://127.0.0.1:9931/v1`). Use a loopback, OpenAI-compatible endpoint. Then select `model: alfred-local/<model ID>` in the Agent definition. Registering a model alone leaves existing choices in place.

| Setting                                    | Purpose                                                       |
| ------------------------------------------ | ------------------------------------------------------------- |
| `ALFRED_DAEMON_HOST`, `ALFRED_DAEMON_PORT` | Listen address and port, defaulting to `127.0.0.1` and `4040` |
| `ALFRED_DATA_DIR`                          | Persistent state directory shared by setup and startup        |
| `ALFRED_MAIN_AGENT_PATH`                   | Override the local Main Agent definition                      |
| `ALFRED_WEB_ROOT`                          | Serve a web build from a different directory                  |

- [Connector setup](docs/connectors-setup.md) covers MCP servers, credentials and Tool access. Start from the [Compose example](compose.example.yaml) and [Connector example](connectors.example.yaml). Configure only the services you use.
- [Voice setup](docs/voice-setup.md) covers local recognition, synthesis and interruption on Windows. The [support matrix](docs/voice-support-matrix.md) lists what was tested on real hardware.
- [Release process](docs/releases.md) explains build targets, signed manifests and platform signing limits. [Windows host updates](docs/windows-host-install.md#upgrade-on-the-host) cover backups and rollback.
- For a source update, stop the daemon, back up state and local configuration privately, fast-forward your checkout, reinstall dependencies and rebuild the web client. Restart with the same state path.

## Troubleshooting

| Symptom                       | First check                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| The app won’t load            | Check [daemon health](http://127.0.0.1:4040/health). If healthy, confirm `apps/client/build/web/index.html` exists and restart the daemon. |
| Connected but no reply        | Check the model ID, Pi credentials and the OS account running the daemon.                                                                  |
| Previous Threads seem missing | Confirm the Profile and the absolute state path before creating a new installation.                                                        |
| A Tool is unavailable         | Check the service, Connector credentials, Profile grants and Agent definition. Check the Approval inbox for pending changes.               |
| No phone notifications        | Check private HTTPS, the tailnet connection and notification permission in the installed Home Screen app.                                  |

## Development

[Domain glossary](GLOSSARY.md) · [Architecture decisions](docs/adr/) · [Package boundaries](packages/README.md) · [Project workflow](AGENTS.md)

- [Daemon](apps/daemon/) runs Agents, persists Threads and enforces Approvals.
- [Flutter client](apps/client/) shares Desktop and iPhone UI.
- [Protocol](packages/protocol/) defines the wire schemas. The [plugin SDK](packages/plugin-sdk/) defines the Connector contract and tests.
- [Website](website/) contains the static GitHub Pages site and its local media.

Run `pnpm verify` from the root before opening a PR. It checks formatting, types, lint, boundaries, tests, Flutter and repository rules. Use synthetic data for tests and screenshots. Report reproducible problems in [Issues](https://github.com/TrentiStefano/Alfred/issues) with secrets and personal information removed.
