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
