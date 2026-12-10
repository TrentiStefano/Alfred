import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";

const WORKER_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../apps/client/web/alfred_service_worker.js",
);
const WORKER_SOURCE = readFileSync(WORKER_PATH, "utf8");
const ORIGIN = "https://alfred.example.test";

type Listener = (event: unknown) => void;

interface FetchOutcome {
  /** What the worker answered with, or undefined when it let the browser handle the request. */
  response: Promise<Response> | undefined;
}

/** Loads the worker into a sandbox with a fake network and Cache Storage. */
function loadWorker() {
  const listeners = new Map<string, Listener>();
  const stored = new Map<string, Response>();
  let gate: Promise<void> | undefined;
  let open: (() => void) | undefined;
  const pending: Promise<unknown>[] = [];
  const network: {
    online: boolean;
    requests: string[];
    reply: (url: string) => Response;
    hold: () => void;
    release: () => void;
  } = {
    online: true,
    requests: [],
    /** Network answers wait until release(), like a slow link. */
    hold: () => {
      gate = new Promise((resolve) => (open = resolve));
    },
    release: () => {
      open?.();
      gate = undefined;
    },
    reply: (url) =>
      new Response(`network ${url}`, {
        status: 200,
        headers: { "content-type": url.endsWith("/") ? "text/html" : "text/javascript" },
      }),
  };
  const keyOf = (key: Request | string) => (typeof key === "string" ? key : key.url);
  const cache = {
    put: (key: Request | string, response: Response) => {
      stored.set(keyOf(key), response);
      return Promise.resolve();
    },
    match: (key: Request | string, options?: { ignoreSearch?: boolean }) => {
      const url = new URL(keyOf(key));
      if (options?.ignoreSearch === true) url.search = "";
      return Promise.resolve(stored.get(url.href)?.clone());
    },
  };
  const sandbox = {
    self: {
      registration: { scope: `${ORIGIN}/` },
      clients: { claim: () => Promise.resolve() },
      skipWaiting: () => Promise.resolve(),
      addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    },
    caches: {
      open: () => Promise.resolve(cache),
      keys: () => Promise.resolve([]),
      delete: () => Promise.resolve(true),
      match: cache.match,
    },
    fetch: (input: Request | string) => {
      const url = keyOf(input);
      network.requests.push(url);
      if (!network.online) return Promise.reject(new TypeError("Load failed"));
      const wait = gate;
      return wait === undefined
        ? Promise.resolve(network.reply(url))
        : wait.then(() => network.reply(url));
    },
    URL,
    Response,
    Set,
    Promise,
  };
  runInNewContext(WORKER_SOURCE, sandbox);

  function dispatchFetch(path: string, init: RequestInit = {}, mode = "cors"): FetchOutcome {
    const request = new Request(new URL(path, ORIGIN), init);
    let response: Promise<Response> | undefined;
    const listener = listeners.get("fetch");
    if (listener === undefined) throw new Error("The worker has no fetch handler.");
    listener({
      request: { method: request.method, url: request.url, mode, headers: request.headers },
      respondWith: (answer: Promise<Response>) => {
        response = answer;
      },
      waitUntil: (work: Promise<unknown>) => pending.push(work),
    });
    return { response };
  }

  /** Waits for the background refreshes the worker started. */
  const settle = () => Promise.all(pending).then(() => undefined);

  return { listeners, stored, network, dispatchFetch, settle };
}

describe("Alfred's app-shell service worker", () => {
  let worker: ReturnType<typeof loadWorker>;

  beforeEach(() => {
    worker = loadWorker();
  });

  it("never touches the daemon's routes", () => {
    for (const path of ["/ws", "/health", "/auth/sign-in", "/auth/session", "/auth/push/key"]) {
      expect(worker.dispatchFetch(path).response, path).toBeUndefined();
      expect(worker.dispatchFetch(path, {}, "navigate").response, path).toBeUndefined();
    }
    expect(worker.dispatchFetch("/main.dart.js", { method: "POST" }).response).toBeUndefined();
    expect(worker.dispatchFetch("https://elsewhere.example.test/main.dart.js").response).toBe(
      undefined,
    );
  });

  it("leaves files that are not part of the app shell alone", () => {
    expect(worker.dispatchFetch("/version.json").response).toBeUndefined();
    expect(worker.dispatchFetch("/flutter_service_worker.js").response).toBeUndefined();
  });

  it("has no push handler, so Declarative Web Push keeps showing notifications", () => {
    expect(worker.listeners.has("push")).toBe(false);
  });

  it("fetches an app file it has no copy of from the network and keeps a copy", async () => {
    const response = await worker.dispatchFetch("/canvaskit/canvaskit.wasm").response;

    expect(await response?.text()).toBe(`network ${ORIGIN}/canvaskit/canvaskit.wasm`);
    expect(worker.stored.has(`${ORIGIN}/canvaskit/canvaskit.wasm`)).toBe(true);
  });

  it("opens a kept app file at once, without waiting for the network", async () => {
    await worker.dispatchFetch("/canvaskit/canvaskit.wasm").response;
    worker.network.hold();

    const response = await worker.dispatchFetch("/canvaskit/canvaskit.wasm").response;

    expect(await response?.text()).toBe(`network ${ORIGIN}/canvaskit/canvaskit.wasm`);
  });

  it("opens the kept app shell at once, and refreshes it for the next launch", async () => {
    await worker.dispatchFetch("/", {}, "navigate").response;
    worker.network.hold();

    const response = await worker.dispatchFetch("/approvals/abc", {}, "navigate").response;
    expect(await response?.text()).toBe(`network ${ORIGIN}/`);

    worker.network.reply = () =>
      new Response("new build", { status: 200, headers: { "content-type": "text/html" } });
    worker.network.release();
    await worker.settle();
    const next = await worker.dispatchFetch("/", {}, "navigate").response;
    expect(await next?.text()).toBe("new build");
  });

  it("serves the kept copy of an app file when the daemon is out of reach", async () => {
    await worker.dispatchFetch("/main.dart.js").response;
    worker.network.online = false;

    const response = await worker.dispatchFetch("/main.dart.js?v=2").response;

    expect(await response?.text()).toBe(`network ${ORIGIN}/main.dart.js`);
  });

  it("opens any app path on the kept app shell when the daemon is out of reach", async () => {
    await worker.dispatchFetch("/", {}, "navigate").response;
    worker.network.online = false;

    const response = await worker.dispatchFetch("/approvals/abc123", {}, "navigate").response;

    expect(await response?.text()).toBe(`network ${ORIGIN}/`);
  });

  it("does not keep responses the daemon marks no-store", async () => {
    worker.network.reply = () =>
      new Response("private", { status: 200, headers: { "cache-control": "no-store" } });

    await worker.dispatchFetch("/assets/AssetManifest.bin.json").response;

    expect(worker.stored.size).toBe(0);
  });

  it("does not keep failed responses", async () => {
    worker.network.reply = () => new Response("missing", { status: 404 });

    await worker.dispatchFetch("/main.dart.js").response;

    expect(worker.stored.size).toBe(0);
  });
});
