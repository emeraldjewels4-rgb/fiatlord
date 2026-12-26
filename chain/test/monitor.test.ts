import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const script = new URL("../scripts/monitor.mjs", import.meta.url).pathname;

interface RunResult {
  code: number;
  json: {
    ok: boolean;
    results: { label: string; ok: boolean; reason?: string; url?: string }[];
    alert?: { sent: boolean; status?: number };
  };
}

async function runMonitorCli(args: string[]): Promise<RunResult> {
  try {
    const { stdout } = await execFileAsync(process.execPath, [script, ...args], { timeout: 15_000 });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (error) {
    const e = error as { code?: number; stdout?: string };
    return { code: typeof e.code === "number" ? e.code : 1, json: JSON.parse(e.stdout ?? "{}") };
  }
}

test("monitor reports healthy chain, faucet, disk, peers and EVM RPC", async () => {
  const alerts: unknown[] = [];
  let balance = "500000000";
  let timestamp = Date.now();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub.local");
    if (req.method === "POST" && url.pathname === "/webhook") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        alerts.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
      return;
    }
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const payload = JSON.parse(body) as { method?: string };
        res.writeHead(200, { "content-type": "application/json" });
        if (payload.method === "eth_chainId") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1e20" }));
        } else {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "nope" } }));
        }
      });
      return;
    }
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/health") {
      res.end(JSON.stringify({ status: "ok" }));
    } else if (url.pathname === "/info") {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
    } else if (url.pathname === "/api/status") {
      res.end(JSON.stringify({ height: 42, timestamp, peers: 2 }));
    } else if (url.pathname.startsWith("/api/account/")) {
      res.end(JSON.stringify({ address: "flFaucet", balance }));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dataDir = await mkdtemp(join(tmpdir(), "monitor-"));

  try {
    const healthy = await runMonitorCli([
      "--loveriver", base,
      "--zipchain", base,
      "--evm", base,
      "--faucet", "flFaucet",
      "--min-faucet", "1000000",
      "--data-dir", dataDir,
      "--min-free-disk", "0",
      "--max-block-age", "10",
      "--alert-webhook", `${base}/webhook`,
    ]);
    assert.equal(healthy.code, 0);
    assert.equal(healthy.json.ok, true);
    const labels = healthy.json.results.map((r) => r.label);
    for (const label of [
      "loveriver-health",
      "loveriver-status",
      "zipchain-health",
      "faucet-balance",
      "disk-usage",
      "evm-rpc",
      "loveriver-block-age",
      "loveriver-peers",
    ]) {
      assert.ok(labels.includes(label), `missing check ${label}`);
    }
    assert.equal(alerts.length, 0);

    // Now make the faucet empty and the head stale: both checks must fail and
    // the webhook must receive one alert.
    balance = "0";
    timestamp = Date.now() - 3_600_000;
    const failBase = base;
    const failing = await runMonitorCli([
      "--loveriver", failBase,
      "--zipchain", failBase,
      "--faucet", "flFaucet",
      "--min-faucet", "1000000",
      "--max-block-age", "1",
      "--alert-webhook", `${failBase}/webhook`,
    ]);
    assert.equal(failing.code, 1);
    assert.equal(failing.json.ok, false);
    const failedLabels = failing.json.results.filter((r) => !r.ok).map((r) => r.label);
    assert.ok(failedLabels.includes("faucet-balance"));
    assert.ok(failedLabels.includes("loveriver-block-age"));
    assert.equal(failing.json.alert?.sent, true);
    assert.equal(alerts.length, 1);
  } finally {
    server.close();
  }
});

test("monitor waits for chain health during startup before running checks", async () => {
  let healthRequests = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub.local");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/health") {
      healthRequests += 1;
      if (healthRequests === 1) {
        res.writeHead(503);
        res.end(JSON.stringify({ status: "starting" }));
      } else {
        res.end(JSON.stringify({ status: "ok" }));
      }
    } else if (url.pathname === "/info") {
      res.end(JSON.stringify({ service: "ZipChain node" }));
    } else if (url.pathname === "/api/status") {
      res.end(JSON.stringify({ height: 42, timestamp: Date.now(), peers: 1 }));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const started = Date.now();
    const healthy = await runMonitorCli([
      "--loveriver", base,
      "--zipchain", base,
      "--startup-wait", "5",
    ]);
    assert.equal(healthy.code, 0);
    assert.equal(healthy.json.ok, true);
    assert.ok(healthRequests >= 2, `expected health polling, got ${healthRequests} request(s)`);
    assert.ok(Date.now() - started >= 1_000, "monitor did not wait for startup health");
  } finally {
    server.close();
  }
});

test("monitor fails after startup wait expires if the chain stays unready", async () => {
  let healthRequests = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub.local");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/health") {
      healthRequests += 1;
      res.writeHead(503);
      res.end(JSON.stringify({ status: "starting" }));
    } else if (url.pathname === "/info") {
      res.end(JSON.stringify({ service: "ZipChain node" }));
    } else if (url.pathname === "/api/status") {
      res.end(JSON.stringify({ height: 42, timestamp: Date.now(), peers: 1 }));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const started = Date.now();
    const result = await runMonitorCli([
      "--loveriver", base,
      "--zipchain", base,
      "--startup-wait", "1",
    ]);
    assert.equal(result.code, 1);
    assert.equal(result.json.ok, false);
    assert.ok(healthRequests >= 2, `expected health polling, got ${healthRequests} request(s)`);
    assert.ok(Date.now() - started >= 900, "monitor returned before startup wait expired");
    assert.ok(result.json.results.some((r) => r.label === "loveriver-health" && !r.ok));
  } finally {
    server.close();
  }
});

test("monitor accepts ZipChain /info when /health is absent", async () => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub.local");
    if (req.method === "POST") {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1e20" }));
      });
      return;
    }
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/health") {
      res.end(JSON.stringify({ status: "ok" }));
    } else if (url.pathname === "/info") {
      res.end(JSON.stringify({ service: "ZipChain node", coin_symbol: "ZPC", height: 0 }));
    } else if (url.pathname === "/api/status") {
      res.end(JSON.stringify({ height: 42, timestamp: Date.now(), peers: 0 }));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dataDir = await mkdtemp(join(tmpdir(), "monitor-info-"));

  try {
    const healthy = await runMonitorCli([
      "--loveriver", base,
      "--zipchain", base,
      "--evm", base,
      "--data-dir", dataDir,
      "--min-free-disk", "0",
      "--max-block-age", "10",
    ]);
    assert.equal(healthy.code, 0);
    assert.equal(healthy.json.ok, true);
    const zipchain = healthy.json.results.find((r) => r.label === "zipchain-health");
    assert.equal(zipchain?.ok, true);
    assert.match(zipchain?.url ?? "", /\/info$/);
  } finally {
    server.close();
  }
});
