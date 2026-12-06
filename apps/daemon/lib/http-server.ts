import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createHealthResponse } from "@alfred/protocol";
import { createStubAgentRuntime, type AgentRuntime } from "./agent-runtime.ts";
import { attachWebSocketServer } from "./ws-server.ts";
import { profileHttp } from "./profile-http.ts";
import type { ProfileAccess } from "./profiles.ts";
import { webAppHandler } from "./web-app.ts";

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  agentRuntime?: AgentRuntime;
  profiles?: ProfileAccess;
  /** Directory holding the built web client, served from the daemon's own origin. */
  webRoot?: string;
}

export interface DaemonServer {
  port: number;
  close(): Promise<void>;
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
} as const;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    ...CORS_HEADERS,
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(payload));
}

function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const method = req.method ?? "GET";
  const path = (req.url ?? "/").split("?")[0] ?? "/";

  if (method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (method === "GET" && path === "/health") {
    sendJson(res, 200, createHealthResponse());
    return;
  }

  sendJson(res, 404, { error: "not_found" });
}

/** Start the daemon HTTP and `/ws` WebSocket server. */
export async function startDaemonServer(options: DaemonServerOptions = {}): Promise<DaemonServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const runtime = options.agentRuntime ?? createStubAgentRuntime();
  const auth = options.profiles === undefined ? undefined : profileHttp(options.profiles.store);
  const webApp = options.webRoot === undefined ? undefined : webAppHandler(options.webRoot);
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const method = req.method ?? "GET";
    if (webApp !== undefined && path !== "/health" && !path.startsWith("/auth/")) {
      void webApp(method, path, res)
        .then((served) => {
          if (!served) handleRequest(req, res);
        })
        .catch(() => {
          if (!res.headersSent) sendJson(res, 500, { error: "request_failed" });
        });
      return;
    }
    if (auth === undefined || !path.startsWith("/auth/") || method === "OPTIONS") {
      handleRequest(req, res);
      return;
    }
    void auth(req, path, (status, payload) => {
      sendJson(res, status, payload);
    }).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "request_failed" });
    });
  });
  const wsServer = attachWebSocketServer(server, runtime, options.profiles);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    close: async () => {
      await wsServer.close();
      server.closeIdleConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
      await runtime.close?.();
      await options.profiles?.close();
    },
  };
}
