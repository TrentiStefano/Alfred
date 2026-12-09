import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startDaemonServer, type DaemonServer } from "../index.ts";

const INDEX_HTML = `<!DOCTYPE html><html><head><base href="/"><title>Alfred</title></head><body></body></html>`;

function rawGet(origin: string, path: string): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("daemon serves the web app from its own origin", () => {
  let server: DaemonServer | undefined;
  let sandbox: string;
  let webRoot: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "alfred-web-"));
    webRoot = join(sandbox, "web");
    mkdirSync(join(webRoot, "icons"), { recursive: true });
    writeFileSync(join(webRoot, "index.html"), INDEX_HTML);
    writeFileSync(join(webRoot, "main.dart.js"), "console.log('alfred');");
    writeFileSync(join(webRoot, "manifest.json"), '{"display":"standalone"}');
    writeFileSync(join(webRoot, "icons", "Icon-192.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(sandbox, "secret.txt"), "outside the web root");
  });

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    rmSync(sandbox, { recursive: true, force: true });
  });

  async function start(): Promise<string> {
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, webRoot });
    return `http://127.0.0.1:${String(server.port)}`;
  }

  it("serves the app shell at / and marks it as served by the daemon", async () => {
    const origin = await start();
    const response = await fetch(`${origin}/`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-cache");
    const html = await response.text();
    expect(html).toContain('<meta name="alfred-daemon" content="same-origin">');
    expect(html).toContain("<title>Alfred</title>");
  });

  it("serves the app's files with their content types", async () => {
    const origin = await start();

    const script = await fetch(`${origin}/main.dart.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await script.text()).toBe("console.log('alfred');");

    const manifest = await fetch(`${origin}/manifest.json`);
    expect(manifest.headers.get("content-type")).toBe("application/manifest+json");

    const icon = await fetch(`${origin}/icons/Icon-192.png`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/png");
  });

  it("answers a repeat request for an unchanged file with 304, so a launch revalidates cheaply", async () => {
    const origin = await start();

    for (const path of ["/main.dart.js", "/"]) {
      const first = await fetch(`${origin}${path}`);
      const etag = first.headers.get("etag");
      expect(etag, path).not.toBeNull();
      await first.arrayBuffer();

      const again = await fetch(`${origin}${path}`, { headers: { "if-none-match": etag ?? "" } });
      expect(again.status, path).toBe(304);
      expect(await again.text(), path).toBe("");

      const other = await fetch(`${origin}${path}`, { headers: { "if-none-match": 'W/"0-0"' } });
      expect(other.status, path).toBe(200);
    }
  });

  it("opens app deep links on the app shell", async () => {
    const origin = await start();
    const response = await fetch(`${origin}/approvals/abc123`);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('name="alfred-daemon"');
  });

  it("returns 404 for missing files and never serves outside the web root", async () => {
    const origin = await start();

    expect((await fetch(`${origin}/missing.js`)).status).toBe(404);
    for (const path of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/icons/..%2f..%2fsecret.txt",
      "/..%5csecret.txt",
      "/%00.js",
    ]) {
      // A raw request keeps the path exactly as written; fetch would normalise `..` away.
      const response = await rawGet(origin, path);
      expect(response.status, path).toBe(404);
      expect(response.body, path).not.toContain("outside the web root");
    }
  });

  it("does not follow a symlink out of the web root", async (context) => {
    try {
      symlinkSync(join(sandbox, "secret.txt"), join(webRoot, "linked.txt"), "file");
    } catch {
      context.skip("this machine does not allow creating symlinks");
    }
    const origin = await start();

    const response = await rawGet(origin, "/linked.txt");
    expect(response.status).toBe(404);
    expect(response.body).not.toContain("outside the web root");
  });

  it("answers API routes before the web app", async () => {
    const origin = await start();

    const auth = await fetch(`${origin}/auth/session`);
    expect(auth.status).toBe(404);
    expect(auth.headers.get("content-type")).toBe("application/json; charset=utf-8");

    const preflight = await fetch(`${origin}/approvals/abc123`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("answers HEAD without a body", async () => {
    const origin = await start();

    const response = await fetch(`${origin}/main.dart.js`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await response.text()).toBe("");
  });

  it("keeps the API and WebSocket on the same origin", async () => {
    const origin = await start();

    const health = await fetch(`${origin}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get("content-type")).toBe("application/json; charset=utf-8");

    const socket = new WebSocket(`${origin.replace("http", "ws")}/ws`);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => {
        resolve();
      });
      socket.once("error", reject);
    });
    socket.close();
  });

  it("serves no web app when no web root is configured", async () => {
    server = await startDaemonServer({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`http://127.0.0.1:${String(server.port)}/`);

    expect(response.status).toBe(404);
  });
});
