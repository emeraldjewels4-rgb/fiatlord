// Self-hosted Loveriver Entangle host.
//
// This runs build/site-loveriver-entangle.worker.js -- the same file the Sites deployment
// uploads -- under Node, unchanged. The Worker asks its environment for two
// things a Worker runtime normally supplies:
//
//   env.ASSETS.fetch(request)   static files plus the SPA fallback
//   env.DB.prepare(...)         the price-snapshot store
//
// assets.mjs and sqlite-store.mjs provide those, so the prices path, its
// ?diag=stored / ?diag=cold probes, the /api/version identity and the
// fiatgod.x10.mx network proxy behave exactly as they do on the Worker.
// No route is reimplemented here; a route change belongs in the Worker and is
// picked up by the next bundle.
//
// Node 22.13 or newer is required for unflagged node:sqlite.

import http from "node:http";
import { Readable } from "node:stream";
import worker from "./worker.js";
import { createAssets } from "./assets.mjs";
import { openStore } from "./sqlite-store.mjs";

const PUBLIC_DIR =
  process.env.PUBLIC_DIR || new URL("./public/", import.meta.url).pathname;
const DATA_DIR =
  process.env.DATA_DIR || new URL("./data/", import.meta.url).pathname;
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";

// An unusable DATA_DIR must fail immediately and say which path failed: a
// process that starts and then answers 500s looks healthy to systemd while
// every request is broken. The unit's StartLimitBurst turns repeated exits
// into a visible failed state instead of a silent loop.
let store;
try {
  store = openStore(DATA_DIR);
} catch (error) {
  console.error(
    `fatal: cannot open the snapshot store at ${DATA_DIR}: ${error?.message || error}`,
  );
  process.exit(1);
}
const assets = createAssets(PUBLIC_DIR);
const env = { ASSETS: assets, DB: store.DB };

// The Worker's only background work is the snapshot mirror it schedules with
// ctx.waitUntil() after answering. A process outlives the response, but a
// shutdown must still let that write land, so the promises are tracked.
const pending = new Set();
const ctx = {
  waitUntil(work) {
    const done = Promise.resolve(work).catch((error) => {
      console.error("background work failed:", error?.message || error);
    });
    pending.add(done);
    done.finally(() => pending.delete(done));
  },
};

// Node's Request rejects some hop-by-hop headers, and a length header would
// contradict a streamed body. Nothing the dashboard sends needs either.
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function requestFor(req) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(key) || key === "content-length") continue;
    if (value === undefined) continue;
    headers[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const init = { method: req.method, headers };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = Readable.toWeb(req);
    init.duplex = "half";
  }
  return new Request(url, init);
}

async function send(res, response, method) {
  const headers = {};
  for (const [key, value] of response.headers) headers[key] = value;
  res.writeHead(response.status, headers);
  if (method === "HEAD" || response.status === 304 || !response.body) {
    res.end();
    return;
  }
  res.end(Buffer.from(await response.arrayBuffer()));
}

const server = http.createServer(async (req, res) => {
  try {
    const response = await worker.fetch(requestFor(req), env, ctx);
    await send(res, response, req.method);
  } catch (error) {
    console.error("request failed:", error?.stack || error);
    if (!res.headersSent) {
      res.writeHead(500, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
    }
    res.end(JSON.stringify({ ok: false, error: "internal error" }));
  }
});

let stopping = false;
function stop(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: stopping`);
  server.closeIdleConnections();
  server.close(async () => {
    await Promise.allSettled([...pending]);
    store.close();
    process.exit(0);
  });
  // A client holding a request open must not keep the unit from restarting.
  setTimeout(() => {
    console.error("shutdown timed out");
    process.exit(1);
  }, 10_000).unref();
}

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("unhandledRejection", (error) => {
  console.error("unhandled rejection:", error?.stack || error);
});

server.listen(PORT, HOST, () => {
  console.log(`loveriver-entangle vps listening on http://${HOST}:${PORT}`);
  console.log(`public ${PUBLIC_DIR}`);
  console.log(`data   ${DATA_DIR}`);
});
