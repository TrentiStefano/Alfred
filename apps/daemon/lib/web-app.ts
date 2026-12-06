import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ServerResponse } from "node:http";

/** Tells the client it was served by the daemon, so it uses its own origin for the API. */
const SAME_ORIGIN_MARKER = '<meta name="alfred-daemon" content="same-origin">';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".bin": "application/octet-stream",
  ".frag": "text/plain; charset=utf-8",
};

function contentType(path: string): string {
  if (path.endsWith("manifest.json")) return "application/manifest+json";
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** Resolve a request path inside `root`, or `undefined` if it escapes it or is malformed. */
function resolveInside(root: string, requestPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const target = resolve(root, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  const inside = relative(root, target);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
  return target;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Serves the built Flutter web client from `root`, so the iPhone app and the daemon API share one
 * origin. Paths without a file extension fall back to the app shell, so deep links open the app.
 */
export function webAppHandler(
  root: string,
): (method: string, path: string, res: ServerResponse) => Promise<boolean> {
  const webRoot = resolve(root);
  const indexPath = resolve(webRoot, "index.html");

  async function sendShell(res: ServerResponse, head: boolean): Promise<void> {
    const html = (await readFile(indexPath, "utf8")).replace(
      /<head>/i,
      `<head>\n  ${SAME_ORIGIN_MARKER}`,
    );
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
    });
    res.end(head ? undefined : html);
  }

  return async (method, path, res) => {
    if (method !== "GET" && method !== "HEAD") return false;
    const head = method === "HEAD";
    if (path === "/" || path === "/index.html") {
      if (!(await isFile(indexPath))) return false;
      await sendShell(res, head);
      return true;
    }
    const target = resolveInside(webRoot, path);
    if (target === undefined) return false;
    if (await isFile(target)) {
      const body = await readFile(target);
      res.writeHead(200, { "content-type": contentType(target), "cache-control": "no-cache" });
      res.end(head ? undefined : body);
      return true;
    }
    if (extname(target) === "" && (await isFile(indexPath))) {
      await sendShell(res, head);
      return true;
    }
    return false;
  };
}
