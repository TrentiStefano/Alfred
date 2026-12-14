# Connectors setup

How to run the Systems of record that Alfred's remote Connectors reach (ADR 0010), and connect them
in Settings → Connectors. [`compose.example.yaml`](../compose.example.yaml) has one section per
System of record. Copy it to `compose.yaml` next to a `.env` file; both are gitignored, so passwords
and hosts never reach the repo.

Every MCP server container:

- listens on `127.0.0.1` only, so only the daemon on the same host reaches it;
- asks for `Authorization: Bearer <token>`;
- holds only the credentials of its own System of record;
- runs from an image pinned by digest. Change a digest only after reading what changed upstream.

The commands use `docker compose`; `podman compose` takes the same arguments.

## Documents (Paperless-ngx and paperless-mcp)

Paperless-ngx is the System of record; [tb1337/paperless-mcp](https://github.com/tb1337/paperless-mcp)
0.1.1 is its MCP server. It serves Streamable HTTP, checks a bearer token (`PAPERLESS_MCP_AUTH_TOKEN`)
and announces itself as `paperless-mcp`. The project publishes no container image, so
[`docker/paperless-mcp/`](../docker/paperless-mcp/Dockerfile) builds one: the Python base image is
pinned by digest and every dependency by hash (`requirements.txt`). To upgrade, read the new release,
change `requirements.in`, recompile with `uv pip compile requirements.in --generate-hashes
--python-version 3.13 -o requirements.txt`, and check that `KNOWN_SERVERS["paperless-mcp"]` in
`apps/daemon/lib/suggested-risk.ts` still covers every Tool (a test compares it with the recorded
Tool list). The server hides its 10 delete Tools unless `PAPERLESS_MCP_ENABLE_DELETE=true`; Alfred
asks for the Owner's password before any delete either way.

### Files

Use a folder of its own for the Paperless services, with `compose.yaml` (the example without the
calendar services, or the whole example with every variable set) and a `.env`:

```
PAPERLESS_SECRET_KEY=<openssl rand -hex 32>
PAPERLESS_ADMIN_USER=owner
PAPERLESS_ADMIN_PASSWORD=<openssl rand -hex 16>
PAPERLESS_MCP_BEARER_TOKEN=<openssl rand -hex 24>
PAPERLESS_API_TOKEN=pending
# absolute path to this repo's docker/paperless-mcp folder (when compose.yaml is not in the repo)
PAPERLESS_MCP_BUILD_CONTEXT=/path/to/Alfred/docker/paperless-mcp
```

### Run it and create the tokens

1. `docker compose up -d paperless-redis paperless`. Paperless is at `http://127.0.0.1:8010`; sign in
   as the admin user.
2. Create the Paperless API token (what the MCP container uses to reach Paperless): in Paperless,
   My Profile → API Auth Token, or `docker compose exec paperless python manage.py drf_create_token
<admin user>`. Put it in `.env` as `PAPERLESS_API_TOKEN`.
3. `docker compose up -d --build paperless-mcp`. The MCP container holds only the API token and the
   bearer token.
4. The MCP bearer token is `PAPERLESS_MCP_BEARER_TOKEN`: it is what Alfred presents.

### The Connector

1. Save the bearer token as the secret `paperless.token` in the daemon's `secrets` folder (the file
   holds the token only), or let Settings → Connectors write it when you add the Connector.
2. In Settings → Connectors choose Add: id `paperless`, name `Paperless`, URL
   `http://127.0.0.1:8765/mcp`, the token, and the Profiles that may use it (none means the Owner
   only). Use Test connection first. Names must be unique, and the Profiles must exist. (Editing
   `connectors.yaml` by hand works too; the daemon applies a valid file without a restart.)
3. On the Permissions page choose Accept suggested levels for Paperless: `read` for searching,
   listing and reading, `write` for creating and editing (including tags), uploading and notes, and
   `destructive` for deleting, merging, rotating, removing pages or custom field values, sharing and
   emptying the trash.

### Attachments, both ways

On top of the server's own Tools, Alfred adds two for Attachments (only when the Connector's server
announces itself as `paperless-mcp`; their names start with the Connector id):

- `paperless_save_attachment` files a Thread Attachment into Paperless (`write`, needs Approval; the
  card shows the Attachment). The daemon reads the bytes from its store and sends them to the
  server's `upload_document`, so the model never handles the file.
- `paperless_attach_document` brings a Paperless document into the Thread as an Attachment
  (`read`), under the usual 10 MB limit.

Their Risk levels are Alfred's own: they never show as unclassified.

### Triggers: Paperless events and the workflow webhook

Two ways to have a Trigger run when Paperless gets something new:

- **Connector event (polled).** On the Triggers page choose Add, source "Connector event",
  Connector Paperless, and either "New document" or "Document tagged X" (type the tag name). Alfred
  asks the server's `search_documents` Tool every few minutes (5 at the least) and runs the Trigger
  once with everything new since the last look. Documents that exist when you add the Trigger never
  fire it. This needs only the Connector above.
- **Webhook (at once).** A Paperless workflow calls the Trigger the moment a document is added.

Set up the webhook:

1. On the Triggers page choose Add, source "Webhook", and add the Trigger. Alfred shows its address
   and token once; copy both now. The token is stored in the daemon's `secrets` folder and is never
   shown again. In the Trigger's Thread, "New token" replaces it (the old one stops working at once).
2. In Paperless open Workflows and add one with the trigger "Document Added" and the action
   "Webhook". Use the address from step 1 (placeholder here):

   ```
   URL:      https://alfred-host.example.ts.net/hooks/triggers/<trigger id>
   Use parameters (send as JSON):  on
   Parameters:
     doc_url    = {{doc_url}}
     doc_title  = {{doc_title}}
     correspondent = {{correspondent}}
   Headers:
     Authorization = Bearer <the token from step 1>
   ```

   A body with `doc_url` and `doc_title` is recognised as a Paperless document and becomes a "New
   document" item, so the Trigger's Agent sees the title (and correspondent) at once. Any other
   JSON body works too: an `items` list becomes one item each, and anything else one item holding
   the body. Whatever arrives reaches the Agent wrapped as untrusted data.

3. Paperless must reach the address. The daemon accepts webhook calls only from the host itself and
   from your tailnet (loopback and the Tailscale ranges), and refuses a call that came in through
   Tailscale Funnel. With `tailscale serve` the call arrives from loopback, so run the Paperless
   containers where they can reach your tailnet address, or call `http://127.0.0.1:4040/hooks/...`
   if Paperless runs on the same host with host networking.
4. A call with a missing or wrong token gets 401 and runs nothing; request bodies are never logged.
   A paused Trigger answers 409 and does not run.

### Smoke check

1. `docker compose ps` shows the services running, `paperless-mcp` published on `127.0.0.1:8765`
   only. Settings → Connectors shows Paperless connected (54 Tools, 64 with delete enabled).
2. Upload a harmless test document in the Paperless web UI.
3. Ask Alfred: "Search Paperless for the test document" (a `read` call, no Approval), then "What
   does it say?" (it reads the content).
4. Ask it to add the tag `smoke-test` to that document. The Approval card says "Paperless · Update
   a document" (`write`); approve it and check the tag in the Paperless UI.
5. `docker compose stop paperless-mcp`: Settings → Connectors shows Paperless as unreachable and the
   Agent says it can't be reached. `docker compose start paperless-mcp` brings it back without
   restarting Alfred.
6. Send a photo and say "file this receipt": approve the card, then check the document in Paperless.
   Ask Alfred to fetch it back: it shows as an Attachment in the reply.

## Calendar and to-dos (Radicale and dav-mcp)

Radicale is the CalDAV server (the System of record); [dav-mcp](https://github.com/PhilflowIO/dav-mcp)
is its MCP server. The Agent can list calendars, list and search events, create, edit and delete
events and to-dos, and complete a to-do (edit it with status `COMPLETED`).

### Why dav-mcp

The candidates were read before choosing: dav-mcp, `@ni-c/caldav-mcp` and (as fallback)
`langmail/caldav-mcp`.

- dav-mcp serves Streamable HTTP itself (stateless) and refuses to start without a bearer token of
  at least 32 characters. No bridge is needed, so there is no extra third-party code in the path.
- It covers events and to-dos with edit and delete, and its published image matches the reviewed
  source commit (`org.opencontainers.image.revision`).
- `@ni-c/caldav-mcp` is careful code but stdio only (it would need a bridge) and it asks the model
  to confirm guarded Tools with its own two-call token, which would duplicate Alfred's Approvals.
- dav-mcp also exposes contacts (CardDAV) and calendar management Tools. Alfred suggests a Risk
  level for each, so none stays unclassified, but contacts are out of scope for now.

### Files

1. Create a folder with `compose.yaml` (copied from the example), `.env` and `radicale/`:

   ```
   RADICALE_USER=alfred
   RADICALE_PASSWORD=<openssl rand -hex 24>
   CALENDAR_MCP_TOKEN=<openssl rand -hex 32>
   ```

2. `radicale/config`:

   ```ini
   [server]
   hosts = 0.0.0.0:5232

   [auth]
   type = htpasswd
   htpasswd_filename = /config/users
   htpasswd_encryption = bcrypt

   [rights]
   type = owner_only

   [storage]
   filesystem_folder = /var/lib/radicale/collections
   ```

3. `radicale/users`: one `user:bcrypt-hash` line. The Radicale image has bcrypt, so no tool needs
   installing on the host:

   ```
   docker run --rm --env-file .env --entrypoint /app/bin/python \
     ghcr.io/kozea/radicale:3.5.9 -c 'import os,bcrypt; print(os.environ["RADICALE_USER"]+":"+bcrypt.hashpw(os.environ["RADICALE_PASSWORD"].encode(),bcrypt.gensalt()).decode())' > radicale/users
   ```

4. Start both services: `docker compose up -d`.

### Create the calendar

Radicale starts empty. Create one calendar that holds events and to-dos, through the MCP server's
`make_calendar` Tool (with `components` `["VEVENT", "VTODO"]`), or with any CalDAV client's
`MKCALENDAR`. Radicale is not published on the host, so the MCP server is the way in.

### The Connector

1. Save the bearer token (the value of `CALENDAR_MCP_TOKEN`) as the secret `calendar.token` in the
   daemon's `secrets` folder, or let Settings → Connectors write it when you add the Connector.
2. In Settings → Connectors choose Add: id `calendar`, name `Calendar`, URL
   `http://127.0.0.1:8766/mcp`, the token, and the Profiles that may use it (none means the Owner
   only). Use Test connection first. Or add the entry to `connectors.yaml` (see
   [`connectors.example.yaml`](../connectors.example.yaml)).
3. On the Permissions page choose Accept suggested levels for Calendar: `read` for listing and
   searching, `write` for creating, editing and completing, `destructive` for deleting. Until you do,
   every Calendar Tool is `destructive`.

### Smoke check

With the services up and the Connector added:

1. `docker compose ps` shows both services running, and `calendar-mcp` published on
   `127.0.0.1:8766` only.
2. Settings → Connectors shows Calendar as connected with 27 Tools.
3. Ask Alfred: "What calendars do I have?" (a `read` call, no Approval).
4. Ask it to add an event tomorrow at 10:00 named "Smoke test" (a `write` Approval). Ask what is on
   tomorrow and it should list the event; ask it to rename it, then delete it (the delete needs your
   password).
5. Ask it to add a to-do "Smoke test", mark it done, then delete it.
6. `docker compose stop calendar-mcp`: Settings → Connectors shows Calendar as unreachable and the
   Agent says it can't be reached. `docker compose start calendar-mcp` brings it back without
   restarting Alfred.
