import { McpClient, StreamableHttpTransport, type McpFetch } from "@earendil-works/pi-mcp";
import type { ConnectorTestResult } from "@alfred/protocol";

export interface ProbeOptions {
  url: string;
  token?: string | undefined;
  /** How the daemon reaches MCP servers; tests may route it. */
  fetch?: McpFetch | undefined;
  /** How long one request may take (default 10 s). */
  requestTimeoutMs?: number | undefined;
}

const NO_TOOLS: Pick<ConnectorTestResult, "tools" | "toolCount"> = { tools: [], toolCount: 0 };

/**
 * Connect to a draft Connector's MCP server and list its Tools, without registering anything.
 * Tells apart a server that did not answer (`unreachable`), one that refused the token (HTTP 401 or
 * 403), one that answered but is not an MCP server (`not_mcp`), and one that works (`ok`). The
 * token goes only into the request's `Authorization` header and is never part of the result.
 */
export async function probeConnector(options: ProbeOptions): Promise<ConnectorTestResult> {
  const send: McpFetch = options.fetch ?? ((input, init) => fetch(input, init));
  /** The status of the last HTTP response, once any server answered at all. */
  let answered: number | undefined;
  const transport = new StreamableHttpTransport({
    url: options.url,
    openGetStream: false,
    ...(options.token === undefined
      ? {}
      : { headers: { authorization: `Bearer ${options.token}` } }),
    fetch: async (input, init) => {
      const response = await send(input, init);
      answered = response.status;
      return response;
    },
  });
  const client = new McpClient({
    name: "alfred",
    version: "1",
    requestTimeoutMs: options.requestTimeoutMs ?? 10_000,
  });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    return { result: "ok", tools: tools.map((tool) => tool.name), toolCount: tools.length };
  } catch {
    if (answered === 401 || answered === 403) return { result: "token_rejected", ...NO_TOOLS };
    return { result: answered === undefined ? "unreachable" : "not_mcp", ...NO_TOOLS };
  } finally {
    await client.close().catch(() => undefined);
  }
}
