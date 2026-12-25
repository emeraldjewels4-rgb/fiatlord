import type { IncomingMessage } from "node:http";

/**
 * Client IP for rate limiting. When the request arrives from a trusted reverse
 * proxy (nginx), use the last X-Forwarded-For entry: nginx appends the real
 * client address there, so an attacker-supplied prefix cannot spoof a bucket.
 *
 * Trusted proxies are loopback and the comma-separated addresses in
 * CHAIN_TRUSTED_PROXIES. In Docker, set it to the bridge gateway (for example
 * 172.18.0.1), because a host-published port reaches the container from there.
 */
export function clientIp(request: IncomingMessage): string {
  const remote = request.socket.remoteAddress ?? "unknown";
  if (isTrustedProxy(remote)) {
    const header = request.headers["x-forwarded-for"];
    const raw = Array.isArray(header) ? header.join(",") : header;
    if (raw) {
      const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return last;
    }
  }
  return remote;
}

function normalizeAddress(address: string): string {
  return (address.startsWith("::ffff:") ? address.slice(7) : address).toLowerCase();
}

function isTrustedProxy(remote: string): boolean {
  const address = normalizeAddress(remote);
  if (address === "127.0.0.1" || address === "::1") return true;
  const configured = (process.env.CHAIN_TRUSTED_PROXIES ?? "")
    .split(",")
    .map((entry) => normalizeAddress(entry.trim()))
    .filter(Boolean);
  return configured.includes(address);
}
