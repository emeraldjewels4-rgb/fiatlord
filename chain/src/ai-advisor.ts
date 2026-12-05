/**
 * Loveriver Entangle AI advisor.
 *
 * This is an advisory layer, not consensus. It sends a small, explicitly
 * allowlisted node-status snapshot to an OpenAI-compatible chat-completions
 * endpoint and validates the model's JSON before returning it. It never signs,
 * broadcasts, edits configuration, applies an upgrade or touches a wallet.
 *
 * The model can be wrong. Its output is data for an operator to review, which
 * is why the returned `autoApply` field is always false and cannot be changed
 * by the model.
 */

import { ChainError } from "./errors.ts";

export const DEFAULT_AI_MODEL = "gpt-4o-mini";
export const DEFAULT_AI_BASE = "https://api.openai.com/v1";

const MAX_SUMMARY = 1_200;
const MAX_MESSAGE = 500;
const MAX_ITEMS = 20;
const MAX_STEPS = 20;

export interface ChainAiAdvisorOptions {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export type AiHealth = "ok" | "watch" | "critical";
export type AiSeverity = "info" | "watch" | "critical";
export type AiRisk = "low" | "medium" | "high";

export interface AiFinding {
  severity: AiSeverity;
  code: string;
  message: string;
}

export interface AiUpgrade {
  id: string;
  title: string;
  activationHeight: number | null;
  risk: AiRisk;
  additive: boolean;
  steps: string[];
}

export interface AiAdvice {
  advisor: "loveriver-entangle-ai";
  version: 1;
  asOf: string;
  model: string;
  health: AiHealth;
  summary: string;
  findings: AiFinding[];
  upgrades: AiUpgrade[];
  autoApply: false;
  note: string;
}

/** Status keys that are safe to send to a model. No node id or peer address. */
const STATUS_KEYS = [
  "chainId",
  "height",
  "bestHash",
  "genesisHash",
  "totalWork",
  "difficulty",
  "blockTimeMs",
  "timestamp",
  "supply",
  "accounts",
  "pendingReward",
  "mempool",
  "peers",
  "version",
  "uptimeSeconds",
] as const;

export class ChainAiAdvisor {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(options: ChainAiAdvisorOptions = {}) {
    if (!options.apiKey) {
      throw new ChainError(
        "CHAIN_AI_API_KEY (or AI_API_KEY) is not set; the AI advisor is disabled",
        "ai_key_missing",
      );
    }
    this.baseUrl = normalizeBase(options.baseUrl ?? DEFAULT_AI_BASE);
    this.apiKey = options.apiKey;
    this.model = options.model?.trim() || DEFAULT_AI_MODEL;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxResponseBytes = options.maxResponseBytes ?? 250_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  /** Ask for one advisory review. Nothing is written anywhere. */
  async advise(status: Record<string, unknown>, signal?: AbortSignal): Promise<AiAdvice> {
    const snapshot = publicStatus(status);
    const request = {
      model: this.model,
      temperature: 0.1,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "You are the Loveriver Entangle chain advisor. Review the supplied node status. " +
            "Reply with strict JSON only: " +
            '{"health":"ok|watch|critical","summary":"...",' +
            '"findings":[{"severity":"info|watch|critical","code":"short_code","message":"..."}],' +
            '"upgrades":[{"id":"short_id","title":"...","activationHeight":null|number,' +
            '"risk":"low|medium|high","additive":true|false,"steps":["..."]}]}. ' +
            "Be conservative. Do not claim a transaction, block, key, config change or upgrade was made. " +
            "Upgrades must be additive, height-gated proposals for a human operator. " +
            "Never propose shell commands, key export, remote code execution or an automatic consensus change.",
        },
        { role: "user", content: JSON.stringify({ node: snapshot }) },
      ],
    };

    const text = await this.request(JSON.stringify(request), signal);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new ChainError("the AI provider returned non-JSON", "ai_bad_response");
    }
    const content = chatContent(payload);
    const advice = parseAdvice(content, this.model, this.now());
    return advice;
  }

  private async request(body: string, signal?: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
          "user-agent": "loveriver-entangle-ai/1.0",
        },
        body,
        signal: combined,
      });
    } catch (error) {
      throw new ChainError(
        `AI provider is unreachable: ${error instanceof Error ? error.message : String(error)}`,
        "ai_unreachable",
      );
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > this.maxResponseBytes) {
      throw new ChainError("AI provider response exceeded the size limit", "ai_bad_response");
    }
    if (!response.ok) {
      throw new ChainError(
        `AI provider answered HTTP ${response.status}`,
        response.status === 401 || response.status === 403 ? "ai_unauthorized" : "ai_provider_error",
      );
    }
    return text;
  }
}

/** Build from the environment. The key is never printed or persisted. */
export function createChainAiAdvisor(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<ChainAiAdvisorOptions, "apiKey"> & { apiKey?: string } = {},
): ChainAiAdvisor {
  return new ChainAiAdvisor({
    ...options,
    apiKey: options.apiKey ?? env.CHAIN_AI_API_KEY ?? env.AI_API_KEY ?? env.OPENAI_API_KEY,
    baseUrl: options.baseUrl ?? env.CHAIN_AI_API_BASE ?? env.AI_API_BASE,
    model: options.model ?? env.CHAIN_AI_MODEL ?? env.AI_MODEL,
  });
}

/** A tiny, explicit view: no peers, ports or node id. */
export function publicStatus(status: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const key of STATUS_KEYS) {
    const value = status[key];
    if (typeof value === "string") {
      // A chain id or version is short. Clamping every string keeps an
      // unexpectedly long status field from becoming a prompt-sized payload.
      out[key] = value.slice(0, 256);
    } else if (typeof value === "boolean" || value === null) {
      out[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  return out;
}

/** Validate and clamp one model reply. Exported so the checks are testable. */
export function parseAdvice(content: string, model: string, now: Date): AiAdvice {
  const record = extractObject(content);
  const health = oneOf(record.health, ["ok", "watch", "critical"], "watch");
  const summary = text(record.summary, MAX_SUMMARY) || "No summary was returned.";
  const findings = Array.isArray(record.findings)
    ? record.findings.slice(0, MAX_ITEMS).flatMap((entry) => {
        const item = asRecord(entry);
        if (!item) return [];
        const code = text(item.code, 80);
        const message = text(item.message, MAX_MESSAGE);
        if (!code || !message) return [];
        return [{ severity: oneOf(item.severity, ["info", "watch", "critical"], "info"), code, message }];
      })
    : [];
  const upgrades = Array.isArray(record.upgrades)
    ? record.upgrades.slice(0, MAX_ITEMS).flatMap((entry) => {
        const item = asRecord(entry);
        if (!item) return [];
        const id = text(item.id, 80);
        const title = text(item.title, 200);
        if (!id || !title) return [];
        const activationHeight =
          item.activationHeight === null
            ? null
            : Number.isSafeInteger(item.activationHeight) && Number(item.activationHeight) >= 0
              ? Number(item.activationHeight)
              : null;
        const steps = Array.isArray(item.steps)
          ? item.steps.slice(0, MAX_STEPS).map((step) => text(step, 300)).filter(Boolean)
          : [];
        return [
          {
            id,
            title,
            activationHeight,
            risk: oneOf(item.risk, ["low", "medium", "high"], "high"),
            additive: item.additive === true,
            steps,
          },
        ];
      })
    : [];

  return {
    advisor: "loveriver-entangle-ai",
    version: 1,
    asOf: now.toISOString(),
    model,
    health,
    summary,
    findings,
    upgrades,
    autoApply: false,
    note: "Advisory only. No transaction, block, wallet, config or upgrade was changed.",
  };
}

function extractObject(content: string): Record<string, unknown> {
  const cleaned = content.trim().replace(/^```[A-Za-z]*\s*/, "").replace(/\s*```$/, "");
  for (const candidate of [cleaned, cleaned.slice(cleaned.indexOf("{"), cleaned.lastIndexOf("}") + 1)]) {
    try {
      const value = JSON.parse(candidate);
      const record = asRecord(value);
      if (record) return record;
    } catch {
      // Try the next candidate.
    }
  }
  throw new ChainError("the AI provider did not return a JSON object", "ai_bad_response");
}

function chatContent(payload: unknown): string {
  const root = asRecord(payload);
  const choices = root?.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new ChainError("the AI provider returned no choices", "ai_bad_response");
  }
  const message = asRecord(asRecord(choices[0])?.message);
  const content = message?.content;
  if (typeof content !== "string" || content.trim() === "") {
    throw new ChainError("the AI provider returned empty content", "ai_bad_response");
  }
  return content;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function normalizeBase(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new ChainError("AI base URL must start with http:// or https://", "ai_bad_config");
  }
  return trimmed;
}
