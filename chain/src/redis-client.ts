/**
 * A small Redis client for shared rate-limit counters.
 *
 * The chain only needs a few commands (`AUTH`, `SELECT` and `EVAL`), so this
 * speaks just enough RESP2 over `node:net` or `node:tls` instead of pulling in
 * a full client library. Commands are pipelined on one connection and a
 * dropped connection rejects the in-flight commands; the next command opens a
 * new connection.
 */

import { isIP } from "node:net";
import { connect as netConnect } from "node:net";
import type { Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

export type RespValue = string | number | null | RespValue[];

export interface RedisClientOptions {
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

interface PendingCommand {
  resolve: (value: RespValue) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function encodeCommand(args: string[]): Buffer {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    out += `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`;
  }
  return Buffer.from(out, "utf8");
}

interface ParsedReply {
  value: RespValue | Error;
  next: number;
}

function parseReply(input: string, offset: number): ParsedReply | null {
  if (offset >= input.length) return null;
  const type = input[offset];
  const lineEnd = input.indexOf("\r\n", offset + 1);
  if (lineEnd === -1) return null;
  const line = input.slice(offset + 1, lineEnd);
  const afterLine = lineEnd + 2;

  if (type === "+") return { value: line, next: afterLine };
  if (type === "-") return { value: new Error(line), next: afterLine };
  if (type === ":") {
    const value = Number(line);
    return { value: Number.isFinite(value) ? value : new Error(`invalid Redis integer: ${line}`), next: afterLine };
  }
  if (type === "$") {
    const length = Number(line);
    if (!Number.isFinite(length)) return { value: new Error(`invalid Redis bulk length: ${line}`), next: afterLine };
    if (length < 0) return { value: null, next: afterLine };
    const end = afterLine + length;
    if (input.length < end + 2) return null;
    return { value: input.slice(afterLine, end), next: end + 2 };
  }
  if (type === "*") {
    const count = Number(line);
    if (!Number.isFinite(count)) return { value: new Error(`invalid Redis array length: ${line}`), next: afterLine };
    if (count < 0) return { value: null, next: afterLine };
    const items: RespValue[] = [];
    let cursor = afterLine;
    for (let index = 0; index < count; index += 1) {
      const item = parseReply(input, cursor);
      if (!item) return null;
      if (item.value instanceof Error) return item;
      items.push(item.value);
      cursor = item.next;
    }
    return { value: items, next: cursor };
  }
  return { value: new Error(`invalid RESP type byte: ${String(type)}`), next: afterLine };
}

export class RedisClient {
  private readonly url: URL;
  private readonly connectTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private socket: Socket | null = null;
  private ready: Promise<void> | null = null;
  private buffer = "";
  private pending: PendingCommand[] = [];
  private closed = false;

  constructor(url: string, options: RedisClientOptions = {}) {
    this.url = new URL(url);
    if (this.url.protocol !== "redis:" && this.url.protocol !== "rediss:") {
      throw new Error(`unsupported Redis URL protocol: ${this.url.protocol}`);
    }
    if (!this.url.hostname) throw new Error("Redis URL needs a host");
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3_000;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 2_000;
  }

  async command(args: string[]): Promise<RespValue> {
    if (this.closed) throw new Error("Redis client is closed");
    await this.ensureReady();
    return this.request(args);
  }

  close(): void {
    this.closed = true;
    this.teardown(new Error("Redis client closed"));
  }

  private ensureReady(): Promise<void> {
    if (!this.ready) {
      this.ready = this.connect().catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.teardown(failure);
        throw failure;
      });
    }
    return this.ready;
  }

  private async connect(): Promise<void> {
    const host = this.url.hostname;
    const port = this.url.port ? Number(this.url.port) : 6379;
    const secure = this.url.protocol === "rediss:";
    const socket = secure
      ? tlsConnect({ host, port, servername: isIP(host) ? undefined : host })
      : netConnect({ host, port });
    this.socket = socket;
    this.buffer = "";
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer | string) => this.onData(chunk));
    socket.on("error", (error: Error) => this.teardown(error));
    socket.on("close", () => this.teardown(new Error("Redis connection closed")));

    await new Promise<void>((resolve, reject) => {
      const event = secure ? "secureConnect" : "connect";
      const onConnect = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Redis connect timed out after ${this.connectTimeoutMs} ms`));
      }, this.connectTimeoutMs);
      timer.unref?.();
      const cleanup = (): void => {
        clearTimeout(timer);
        socket.off(event, onConnect);
        socket.off("error", onError);
      };
      socket.once(event, onConnect);
      socket.once("error", onError);
    });

    const username = decodeURIComponent(this.url.username);
    const password = decodeURIComponent(this.url.password);
    if (password) {
      await this.request(username ? ["AUTH", username, password] : ["AUTH", password]);
    }
    const db = this.url.pathname.replace(/^\//, "");
    if (/^\d+$/.test(db) && Number(db) > 0) {
      await this.request(["SELECT", db]);
    }
  }

  private request(args: string[]): Promise<RespValue> {
    const socket = this.socket;
    if (!socket || socket.destroyed) return Promise.reject(new Error("Redis is not connected"));
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.teardown(new Error(`Redis command timed out after ${this.commandTimeoutMs} ms`));
      }, this.commandTimeoutMs);
      timer.unref?.();
      this.pending.push({ resolve, reject, timer });
      socket.write(encodeCommand(args), (error) => {
        if (error) this.teardown(error);
      });
    });
  }

  private onData(chunk: Buffer | string): void {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (;;) {
      const parsed = parseReply(this.buffer, 0);
      if (!parsed) return;
      this.buffer = this.buffer.slice(parsed.next);
      const waiting = this.pending.shift();
      if (!waiting) continue;
      clearTimeout(waiting.timer);
      if (parsed.value instanceof Error) waiting.reject(parsed.value);
      else waiting.resolve(parsed.value);
    }
  }

  private teardown(error: Error): void {
    const socket = this.socket;
    this.socket = null;
    this.ready = null;
    this.buffer = "";
    if (socket) {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
    }
    const pending = this.pending;
    this.pending = [];
    for (const item of pending) {
      clearTimeout(item.timer);
      item.reject(error);
    }
  }
}
