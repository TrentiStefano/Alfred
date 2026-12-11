import { createServer, type IncomingMessage, type Server } from "node:http";

/** A Tool the fake server advertises, as MCP's `tools/list` describes it. */
export interface FakeMcpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

/** One `tools/call` the fake server received. */
export interface FakeMcpCall {
  tool: string;
  arguments: Record<string, unknown>;
  authorization: string | undefined;
}

export interface FakeMcpServerOptions {
  tools: FakeMcpTool[];
  /** The bearer token the server requires; without it, any request is accepted. */
  token?: string;
  /** The name the server announces when connecting (default `fake-mcp`). */
  serverName?: string;
  /** The text a call returns; by default it echoes the Tool's name and arguments. */
  answer?: (call: FakeMcpCall) => { text: string; isError?: boolean };
}

/**
 * A small MCP server over Streamable HTTP for tests: JSON responses, no sessions. It can change its
 * Tools, require a bearer token, and stop and start again on the same port.
 */
export interface FakeMcpServer {
  readonly url: string;
  readonly calls: FakeMcpCall[];
  setTools(tools: FakeMcpTool[]): void;
  /** Require another bearer token from now on (or none), as if the Owner rotated it. */
  setToken(token: string | undefined): void;
  stop(): Promise<void>;
  start(): Promise<void>;
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export async function startFakeMcpServer(options: FakeMcpServerOptions): Promise<FakeMcpServer> {
  let tools = options.tools;
  let token = options.token;
  const calls: FakeMcpCall[] = [];
  let server: Server | undefined;
  let port = 0;

  function result(message: JsonRpcRequest, authorization: string | undefined): unknown {
    switch (message.method) {
      case "initialize":
        return {
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: options.serverName ?? "fake-mcp", version: "1.0.0" },
        };
      case "tools/list":
        return {
          tools: tools.map((tool) => ({
            inputSchema: { type: "object", properties: {} },
            ...tool,
          })),
        };
      case "tools/call": {
        const call: FakeMcpCall = {
          tool: String(message.params?.name),
          arguments: (message.params?.arguments ?? {}) as Record<string, unknown>,
          authorization,
        };
        calls.push(call);
        const answer = options.answer?.(call) ?? {
          text: `Ran ${call.tool} with ${JSON.stringify(call.arguments)}`,
        };
        return {
          content: [{ type: "text", text: answer.text }],
          ...(answer.isError === true ? { isError: true } : {}),
        };
      }
      case "ping":
        return {};
      default:
        return undefined;
    }
  }

  async function listen(): Promise<void> {
    server = createServer((request, response) => {
      void (async () => {
        const authorization = request.headers.authorization;
        if (token !== undefined && authorization !== `Bearer ${token}`) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (request.method !== "POST") {
          response.writeHead(405).end();
          return;
        }
        const message = JSON.parse(await bodyOf(request)) as JsonRpcRequest;
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const value = result(message, authorization);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            value === undefined
              ? {
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32601, message: "Method not found" },
                }
              : { jsonrpc: "2.0", id: message.id, result: value },
          ),
        );
      })();
    });
    await new Promise<void>((resolve) => server?.listen(port, "127.0.0.1", resolve));
    const address = server.address();
    if (address !== null && typeof address === "object") port = address.port;
  }

  await listen();
  return {
    get url() {
      return `http://127.0.0.1:${String(port)}/mcp`;
    },
    calls,
    setTools(next) {
      tools = next;
    },
    setToken(next) {
      token = next;
    },
    async stop() {
      const closing = server;
      server = undefined;
      if (closing === undefined) return;
      closing.closeAllConnections();
      await new Promise<void>((resolve) => {
        closing.close(() => {
          resolve();
        });
      });
    },
    start: listen,
  };
}
