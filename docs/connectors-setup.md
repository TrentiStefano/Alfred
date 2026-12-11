# Connecting Systems of record

A remote Connector (ADR 0010) is a System of record's MCP server reached over Streamable HTTP. Each one runs in its own container on the Alfred host, listens on `127.0.0.1` only, and wants a bearer token. The Owner adds it in Settings → Connectors. Real compose files, `.env` files, hostnames and tokens stay on the host and are gitignored; the repo holds only `compose.example.yaml`.

`compose.example.yaml` works with `docker compose` and `podman compose`. Each System of record has its own section in it, and you can copy only the services you need.

## Paperless-ngx

Alfred uses [tb1337/paperless-mcp](https://github.com/tb1337/paperless-mcp) v0.1.1 (Streamable HTTP, bearer token, announces itself as `paperless-mcp`). The project publishes no container image, so `docker/paperless-mcp/` builds one: Python base image pinned by digest, every dependency pinned by hash. Upgrade deliberately: read the release, bump `requirements.in`, recompile `requirements.txt`, and check that `KNOWN_SERVERS["paperless-mcp"]` in `apps/daemon/lib/suggested-risk.ts` still covers every Tool (a test compares it with the recorded Tool list).

### 1. Run it

1. Create a folder for the stack in the daemon's data directory (it is gitignored), for example `<data dir>/services/paperless/`, and copy `compose.example.yaml` there as `compose.yaml`.
2. Next to it, create `.env` with strong random values (for example `openssl rand -hex 24`). Do not reuse any password.

   ```dotenv
   PAPERLESS_SECRET_KEY=<random>
   PAPERLESS_ADMIN_USER=owner
   PAPERLESS_ADMIN_PASSWORD=<random>
   PAPERLESS_MCP_BEARER_TOKEN=<random>
   PAPERLESS_API_TOKEN=pending
   # Absolute path to this repo's docker/paperless-mcp folder
   PAPERLESS_MCP_BUILD_CONTEXT=/path/to/Alfred/docker/paperless-mcp
   ```

3. Start Paperless first: `docker compose up -d paperless-redis paperless`. Open `http://127.0.0.1:8010` and sign in as the admin user.

### 2. Create the tokens

- **Paperless API token** (lets the MCP container act as the admin user): in Paperless, My Profile → API Auth Token → generate, or run `docker compose exec paperless python manage.py drf_create_token <admin user>`. Put it in `.env` as `PAPERLESS_API_TOKEN`.
- **MCP bearer token** (what Alfred presents to the MCP container): the random `PAPERLESS_MCP_BEARER_TOKEN` you already put in `.env`.

Then `docker compose up -d --build paperless-mcp`. The MCP container holds only these two tokens. Delete Tools stay hidden until you set `PAPERLESS_MCP_ENABLE_DELETE=true`; Alfred asks for the Owner's password before any delete anyway.

### 3. Give Alfred the bearer token

The daemon reads secrets from one file each in `<data dir>/secrets/`. Write the bearer token (and nothing else, no trailing text) to `<data dir>/secrets/paperless.token`. Never put it in `connectors.yaml`.

### 4. Add the Connector

In Settings → Connectors choose Add, with name `Paperless`, URL `http://127.0.0.1:8765/mcp`, the bearer token, and the Profiles that may use it (the Owner only by default). Press Test connection: it should list the Tools. Or add this entry by hand to `<data dir>/connectors.yaml` (the daemon picks it up without a restart):

```yaml
connectors:
  - id: paperless
    name: Paperless
    url: http://127.0.0.1:8765/mcp
    secret: paperless.token
    profiles: []
```

Open Settings → Permissions and use "Accept suggested levels" for Paperless: searches, lists and reads become `read`, creating and editing `write`, and anything that deletes, merges, rotates or shares `destructive`. Change any Tool afterwards.

### 5. Manual smoke check

1. Upload a harmless test document in the Paperless web UI (or ask the Agent to file an Attachment).
2. Ask the Main Agent: "Search Paperless for the test document." The Agent calls `paperless_search_documents` with no Approval card (read).
3. Ask: "Read its content and tell me its tags." It calls `paperless_get_document` or `paperless_get_document_content`.
4. Ask: "Add the tag `smoke-test` to it." An Approval card reads "Paperless · Update a document" (a `write`); approve it, then check the tag in the Paperless UI.
5. Stop the MCP container (`docker compose stop paperless-mcp`): the Connector shows Unreachable on the Connectors page, and an Agent call fails with a plain message. Start it again and the Connector recovers on its own.
