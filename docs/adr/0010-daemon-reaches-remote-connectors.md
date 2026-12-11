# The daemon reaches remote Connectors; launched MCP servers stay in the Environment

This amends [ADR 0001](0001-agent-environments.md), which runs every Agent's MCP servers inside its Environment.

A _remote Connector_ is a System of record whose MCP server already runs as its own service and speaks Streamable HTTP, such as Paperless-ngx or a CalDAV server, each with its MCP server in a pinned container on the host. The daemon itself reaches these servers over HTTP, with the Connector's bearer token from the SecretStore. It registers their Tools in the Tool catalog and gives them to the Agents that may use them. MCP servers that Alfred launches as programs over stdio, like SearXNG's, keep running inside the Agent's Environment, as ADR 0001 says.

We chose this over reaching remote servers from inside each Environment. Environments have no network, and Podman cannot reliably narrow a container's network to one host on the Owner's machine. Opening the network would expose far more than the one System of record. The daemon reaching a remote server only speaks HTTP to it. The server's third-party code runs in its own pinned container, never in the daemon or in an Environment.

## Consequences

- Each remote MCP server runs in its own container, pinned by image digest after review, listening on 127.0.0.1, holding only its own System of record's credentials, and requiring a bearer token where it supports one.
- Every Agent with remote Connectors shares the daemon's connection to them. Which Profiles and Agents may use a Connector is decided by its configuration and Agent definitions, not by container boundaries.
- Connector results reach the Agent marked as untrusted outside data, and `write` and `destructive` calls still go through the Approval gate (ADR 0006).
- The daemon watches `connectors.yaml` and applies a valid edit without a restart. An invalid file keeps the last valid set running and is reported on Settings → Connectors. Agents whose runtime is already built keep the Connector Tools they were given; runtimes built afterwards see the change.
- A Connector that goes down keeps its Tools in the catalog, marked unavailable with the reason, and the daemon reconnects in the background (5 s, doubling to 5 min) and checks connected servers every 30 s. A call to it fails with a short message naming the Connector, and already-built runtimes work again once it recovers because calls use the Connector's current connection. The Owner gets one Web Push after 10 minutes down, and none again until it has recovered and failed again.
