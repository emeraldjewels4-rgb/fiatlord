/**
 * A small in-process stand-in for Redis used by the shared rate-limit tests.
 *
 * It speaks RESP2 and implements the two EVAL scripts from rate-limit-store.ts
 * (hit and peek) with the same fixed-window rules, so tests can exercise the
 * real Redis client and backend without a Redis server.
 */

import { createServer } from "node:net";
import type { Server, Socket } from "node:net";

interface Counter {
  count: number;
  expiresAt: number;
}

export interface FakeRedisOptions {
  username?: string;
  password?: string;
  requiredDb?: number;
}

function parseCommand(input: string): { args: string[]; next: number } | null {
  if (!input.startsWith("*")) return null;
  const lineEnd = input.indexOf("\r\n");
  if (lineEnd === -1) return null;
  const count = Number(input.slice(1, lineEnd));
  if (!Number.isInteger(count) || count < 1) return null;
  let offset = lineEnd + 2;
  const args: string[] = [];
  for (let index = 0; index < count; index += 1) {
    if (input[offset] !== "$") return null;
    const lengthEnd = input.indexOf("\r\n", offset);
    if (lengthEnd === -1) return null;
    const length = Number(input.slice(offset + 1, lengthEnd));
    if (!Number.isInteger(length) || length < 0) return null;
    const start = lengthEnd + 2;
    const end = start + length;
    if (input.length < end + 2) return null;
    args.push(input.slice(start, end));
    offset = end + 2;
  }
  return { args, next: offset };
}

function integerReply(socket: Socket, values: number[]): void {
  let out = `*${values.length}\r\n`;
  for (const value of values) out += `:${value}\r\n`;
  socket.write(out);
}

export class FakeRedis {
  readonly commands: string[][] = [];
  port = 0;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly counters = new Map<string, Counter>();
  private readonly options: FakeRedisOptions;

  constructor(options: FakeRedisOptions = {}) {
    this.options = options;
    this.server = createServer((socket) => this.accept(socket));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = this.server.address();
    this.port = typeof address === "object" && address ? address.port : 0;
  }

  url(options: { username?: string; password?: string; db?: number } = {}): string {
    const username = options.username ?? "";
    const password = options.password ?? "";
    const auth = password ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : "";
    const db = options.db ? `/${options.db}` : "";
    return `redis://${auth}127.0.0.1:${this.port}${db}`;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    let buffer = "";
    let authed = !this.options.password;
    let selectedDb = 0;
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => this.sockets.delete(socket));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const parsed = parseCommand(buffer);
        if (!parsed) return;
        buffer = buffer.slice(parsed.next);
        const { args } = parsed;
        this.commands.push(args);
        const name = (args[0] ?? "").toUpperCase();
        if (name === "AUTH") {
          const parts = args.slice(1);
          const username = parts.length === 2 ? parts[0] : "";
          const password = parts.length === 2 ? parts[1] : parts[0] ?? "";
          const userOk = !this.options.username || username === this.options.username;
          if (userOk && password === (this.options.password ?? "")) {
            authed = true;
            socket.write("+OK\r\n");
          } else {
            socket.write("-WRONGPASS invalid username-password pair\r\n");
          }
          continue;
        }
        if (name === "SELECT") {
          selectedDb = Number(args[1] ?? "0");
          if (this.options.requiredDb !== undefined && selectedDb !== this.options.requiredDb) {
            socket.write("-ERR DB index is out of range\r\n");
            continue;
          }
          socket.write("+OK\r\n");
          continue;
        }
        if (!authed) {
          socket.write("-NOAUTH Authentication required.\r\n");
          continue;
        }
        if (name === "PING") {
          socket.write("+PONG\r\n");
          continue;
        }
        if (name === "EVAL") this.evalScript(socket, selectedDb, args);
        else socket.write(`-ERR unknown command '${name}'\r\n`);
      }
    });
  }

  private evalScript(socket: Socket, selectedDb: number, args: string[]): void {
    const script = args[1] ?? "";
    const numkeys = Number(args[2] ?? "0");
    const keys = args.slice(3, 3 + numkeys);
    const argv = args.slice(3 + numkeys);
    const key = `${selectedDb}:${keys[0] ?? ""}`;
    const now = Date.now();
    const existing = this.counters.get(key);
    const live = existing && existing.expiresAt > now ? existing : undefined;

    if (script.includes("INCR")) {
      const windowMs = Number(argv[0] ?? "60000");
      const limit = Number(argv[1] ?? "1");
      if (live && live.count >= limit) {
        integerReply(socket, [live.count, live.expiresAt - now, 0]);
        return;
      }
      const count = (live?.count ?? 0) + 1;
      const expiresAt = live ? live.expiresAt : now + windowMs;
      this.counters.set(key, { count, expiresAt });
      integerReply(socket, [count, expiresAt - now, 1]);
      return;
    }
    if (!live) {
      integerReply(socket, [0, -2]);
      return;
    }
    integerReply(socket, [live.count, live.expiresAt - now]);
  }
}
