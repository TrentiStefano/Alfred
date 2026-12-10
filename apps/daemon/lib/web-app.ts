import { readFile, realpath, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ServerResponse } from "node:http";

/**
 * Tells the client it was served by the daemon, so it uses its own origin for the API.
 * The Flutter client looks for this exact tag (`pageServedByDaemon` in `apps/client`).
 */
const SAME_ORIGIN_MARKER = '<meta name="alfred-daemon" content="same-origin">';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function contentType(path: string): string {
  if (path.endsWith("manifest.json")) return "application/manifest+json";
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function isInside(root: string, target: string): boolean {
  const inside = relative(root, target);
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * Resolve a request path to a regular file inside `root`, following symlinks only when they stay
 * inside it. Returns `undefined` for anything else, including malformed or escaping paths.
 */
async function fileInside(root: string, requestPath: string): Promise<string | undefined> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const target = resolve(root, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  if (!isInside(root, target)) return undefined;
  try {
    const real = await realpath(target);
    return isInside(root, real) && (await stat(real)).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** A validator that changes whenever the file does, so a launch can revalidate without downloading. */
function etagOf(info: Stats): string {
  return `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
}

function matches(ifNoneMatch: string | undefined, etag: string): boolean {
  return ifNoneMatch?.split(",").some((candidate) => candidate.trim() === etag) ?? false;
}

/**
 * Serves the built Flutter web client from `root`, so the iPhone Web PWA and the daemon API share
 * one origin. Paths without a file extension fall back to the app shell, so deep links open the app.
 * Resolves to false when it has nothing to serve for the request.
 */
export function webAppHandler(
  root: string,
): (method: string, path: string, res: ServerResponse, ifNoneMatch?: string) => Promise<boolean> {
  const configuredRoot = resolve(root);
  let webRoot: Promise<string> | undefined;

  async function sendShell(
    base: string,
    res: ServerResponse,
    head: boolean,
    ifNoneMatch: string | undefined,
  ): Promise<boolean> {
    const indexPath = await fileInside(base, "/index.html");
    if (indexPath === undefined) return false;
    const etag = etagOf(await stat(indexPath));
    if (matches(ifNoneMatch, etag)) {
      res.writeHead(304, { etag, "cache-control": "no-cache" });
      res.end();
      return true;
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
      etag,
    });
    if (head) {
      res.end();
      return true;
    }
    const html = await readFile(indexPath, "utf8");
    res.end(html.replace(/<head>/i, `<head>\n  ${SAME_ORIGIN_MARKER}`));
    return true;
  }

  return async (method, path, res, ifNoneMatch) => {
    if (method !== "GET" && method !== "HEAD") return false;
    webRoot ??= realpath(configuredRoot).catch(() => configuredRoot);
    const base = await webRoot;
    const head = method === "HEAD";
    if (path === "/" || path === "/index.html") return sendShell(base, res, head, ifNoneMatch);
    const file = await fileInside(base, path);
    if (file !== undefined) {
      const etag = etagOf(await stat(file));
      if (matches(ifNoneMatch, etag)) {
        res.writeHead(304, { etag, "cache-control": "no-cache" });
        res.end();
        return true;
      }
      res.writeHead(200, {
        "content-type": contentType(file),
        "cache-control": "no-cache",
        etag,
      });
      res.end(head ? undefined : await readFile(file));
      return true;
    }
    return extname(path) === "" ? sendShell(base, res, head, ifNoneMatch) : false;
  };
}
