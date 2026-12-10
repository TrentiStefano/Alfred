import type { ServerResponse } from "node:http";

/** The cross-origin headers every daemon HTTP response carries, so the web app can call it. */
export const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
} as const;

/** Answer with a JSON body that no device keeps. */
export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    ...CORS_HEADERS,
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(payload));
}
