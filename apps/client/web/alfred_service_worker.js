// Keeps a copy of the app shell, so Alfred can open and say "Not connected" when the daemon is out
// of reach (for example, a notification tapped with Tailscale off). It caches the app itself, never
// data: daemon routes (`/ws`, `/health`, `/auth/…`) and everything else pass straight through, which
// keeps ADR 0007's "no offline mode". Every request goes to the network first, so a new build
// reaches the device on the next launch that can reach the daemon.
//
// It has no `push` handler on purpose: notifications use Declarative Web Push, which iOS shows
// without a service worker. Registered by index.html.
"use strict";

const CACHE_PREFIX = "alfred-app-shell-";
const CACHE_NAME = `${CACHE_PREFIX}v1`;

/** App files at the scope root. */
const SHELL_FILES = new Set([
  "",
  "index.html",
  "flutter_bootstrap.js",
  "flutter.js",
  "main.dart.js",
  "main.dart.mjs",
  "main.dart.wasm",
  "manifest.json",
  "alfred_push.js",
  "favicon.png",
]);

/** App folders at the scope root. */
const SHELL_FOLDERS = ["canvaskit/", "assets/", "icons/"];

/** The daemon's own routes: never touched, whatever they return. */
const DAEMON_ROUTES = /^(ws|health|auth)(\/|$)/;

const scopeUrl = new URL(self.registration.scope);
const shellUrl = new URL("index.html", scopeUrl).href;

/** The request's path inside the scope, or undefined for anything outside it. */
function scopedPath(url) {
  if (url.origin !== scopeUrl.origin || !url.pathname.startsWith(scopeUrl.pathname)) {
    return undefined;
  }
  return url.pathname.slice(scopeUrl.pathname.length);
}

function isShellFile(path) {
  if (DAEMON_ROUTES.test(path)) return false;
  return SHELL_FILES.has(path) || SHELL_FOLDERS.some((folder) => path.startsWith(folder));
}

function cacheable(response) {
  return response.ok && !/no-store/i.test(response.headers.get("cache-control") ?? "");
}

async function remember(key, response) {
  if (!cacheable(response)) return;
  const cache = await caches.open(CACHE_NAME);
  await cache.put(key, response);
}

/** A page navigation: any app path, such as `/approvals/<id>`, opens the app shell. */
async function openPage(request) {
  try {
    const response = await fetch(request);
    if ((response.headers.get("content-type") ?? "").startsWith("text/html")) {
      await remember(shellUrl, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await caches.match(shellUrl);
    if (cached !== undefined) return cached;
    throw error;
  }
}

async function loadFile(request) {
  try {
    const response = await fetch(request);
    await remember(request, response.clone());
    return response;
  } catch (error) {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached !== undefined) return cached;
    throw error;
  }
}

self.addEventListener("install", (event) => {
  // Keep the page the app was installed from, so the very next launch can open offline.
  event.waitUntil(
    fetch(shellUrl, { cache: "no-cache" })
      .then((response) => remember(shellUrl, response))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const path = scopedPath(new URL(request.url));
  if (path === undefined || DAEMON_ROUTES.test(path)) return;
  if (request.mode === "navigate") {
    event.respondWith(openPage(request));
  } else if (isShellFile(path)) {
    event.respondWith(loadFile(request));
  }
});

// The page lists the app files it loaded before this worker controlled it (the first launch).
self.addEventListener("message", (event) => {
  const data = event.data;
  if (data === null || typeof data !== "object" || data.type !== "alfred-cache-loaded") return;
  if (!Array.isArray(data.urls)) return;
  const files = data.urls
    .map((url) => {
      try {
        return new URL(url);
      } catch {
        return undefined;
      }
    })
    .filter((url) => url !== undefined && isShellFile(scopedPath(url) ?? "/"));
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        files.map(async (url) => {
          if ((await cache.match(url.href, { ignoreSearch: true })) !== undefined) return;
          try {
            await remember(url.href, await fetch(url.href));
          } catch {
            // Offline right now: the next launch fills the gap.
          }
        }),
      ),
    ),
  );
});
