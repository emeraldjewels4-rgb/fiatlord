// env.ASSETS for the self-hosted host.
//
// The Worker calls env.ASSETS.fetch(request) for everything that is not an
// /api/ route and then applies its own cache headers to the answer. This module
// reproduces what the Sites asset binding does for that call: a file from the
// public directory, an index.html for a directory, and the SPA shell for an
// unknown path (the deploy manifest sets "spa": true).
//
// ETags are weak and derived from size and mtime. The Worker's withCacheHeaders
// relies on a conditional request still being answered with a 304 so it can
// restate the immutable lifetime for /assets/; without that, every reload would
// re-download the bundle.

import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";

const TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
});

function inside(root, file) {
  return file === root || file.startsWith(root + sep);
}

export function createAssets(rootDir) {
  const root = resolve(rootDir);
  const index = join(root, "index.html");

  async function fileResponse(file, request) {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
    const headers = {
      "content-type":
        TYPES[extname(file).toLowerCase()] || "application/octet-stream",
      etag,
      "last-modified": info.mtime.toUTCString(),
    };
    if (file.endsWith(".html")) headers["cache-control"] = "no-cache";

    const noneMatch = request.headers.get("if-none-match");
    if (
      noneMatch &&
      noneMatch.split(",").some((tag) => tag.trim() === etag)
    ) {
      return new Response(null, { status: 304, headers });
    }
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    return new Response(await readFile(file), { status: 200, headers });
  }

  return {
    async fetch(request) {
      let pathname;
      try {
        pathname = decodeURIComponent(new URL(request.url).pathname);
      } catch {
        return new Response("bad request", { status: 400 });
      }
      if (pathname === "/" || pathname.endsWith("/")) {
        pathname += "index.html";
      }

      const file = resolve(join(root, pathname));
      if (!inside(root, file)) {
        return new Response("forbidden", { status: 403 });
      }

      try {
        return await fileResponse(file, request);
      } catch {
        // Unknown path: the shell, exactly as the Sites manifest's SPA fallback
        // answers. A missing /assets/ file lands here too, which is why the
        // Worker checks for HTML before granting the immutable lifetime.
        try {
          return await fileResponse(index, request);
        } catch {
          return new Response("not found", { status: 404 });
        }
      }
    },
  };
}
