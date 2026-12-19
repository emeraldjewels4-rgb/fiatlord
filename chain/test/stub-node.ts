/**
 * A local stand-in for the node, shared by the CLI fee tests.
 *
 * The wallet commands decide a fee from the height of the block they target and
 * broadcast one transaction, so the tests that pin those defaults run the real
 * CLI against this server: it reports a height, answers the account and status
 * reads with a fixed balance, accepts a broadcast, and reports any transaction
 * it was given as confirmed once polled by hash. Every POSTed transaction is
 * recorded so the test can assert what the command actually sent.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const BALANCE = "1000000000";

export type Broadcast = { fee?: string; amount?: string; to?: string };

/** A stub node that reports `height` and records every transaction POSTed to it. */
export async function stubNode(
  height: number,
  broadcast: Broadcast[],
  chainId = "loveriver-entangle-1",
) {
  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };

    if (request.method === "POST" && request.url === "/api/tx") {
      let raw = "";
      request.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      request.on("end", () => {
        broadcast.push(JSON.parse(raw) as Broadcast);
        send(200, { accepted: true, hash: "ab".repeat(32) });
      });
      return;
    }
    if (request.url?.startsWith("/api/tx/")) {
      send(200, { inChain: true });
      return;
    }
    if (request.url?.startsWith("/api/account/")) {
      send(200, { balance: BALANCE, nonce: 0 });
      return;
    }
    if (request.url === "/api/status") {
      send(200, { height, chainId });
      return;
    }
    send(404, { error: "not found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
