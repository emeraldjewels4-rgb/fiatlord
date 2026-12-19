// @ts-check
/**
 * Shared AI advisor for the chain RPC and the dashboard Worker.
 *
 * This is a plain ESM module so every supported Node runtime and the Worker
 * bundle can load it without a TypeScript loader.
 *
 * The settings match the dashboard Worker (`AI_API_KEY`, `AI_API_BASE`,
 * `AI_MODEL`; `OPENAI_API_KEY` is accepted as a fallback). The key stays in
 * process environment and is never returned, logged or placed in an error.
 * Without a key the advisor reports itself as not configured and makes no
 * outbound request.
 */

import { ChainError, errorMessage } from "./errors.mjs";

export const AI_QUESTION_MAX_CHARS = 1000;
export const AI_ANSWER_MAX_CHARS = 4000;
export const AI_DEFAULT_BASE = "https://api.openai.com/v1";
export const AI_DEFAULT_MODEL = "gpt-4o-mini";
export const AI_TIMEOUT_MS = 20_000;
export const AI_SYSTEM_PROMPT =
  "You are the FiatLord AI advisor. Answer in plain, short English using only " +
  "the dashboard context supplied by the user. If the context does not contain " +
  "the answer, say that you do not know. Do not invent prices, and do not give " +
  "financial advice.";
export const AI_USER_AGENT = "fiatlord-ai-advisor/1.0";

/** @typedef {(input: string | URL | Request, init?: RequestInit) => Promise<Response>} FetchLike */

/**
 * @typedef {object} AdvisorSettings
 * @property {string} key
 * @property {string} base
 * @property {string} model
 * @property {number} timeoutMs
 */

/**
 * @typedef {object} AdvisorStatus
 * @property {boolean} configured
 * @property {string} model
 */

/**
 * @typedef {object} AdvisorAnswer
 * @property {string} answer
 * @property {string} model
 */

/**
 * @typedef {object} AiAdvisorOptions
 * @property {FetchLike} [fetchImpl]
 * @property {number} [timeoutMs]
 * @property {() => number} [now]
 * @property {string} [userAgent]
 */

/** @returns {Record<string, string | undefined>} */
function defaultEnv() {
  return typeof process !== "undefined" && process.env ? process.env : {};
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {AdvisorSettings}
 */
export function advisorSettings(env = defaultEnv()) {
  const key = (env.AI_API_KEY ?? env.OPENAI_API_KEY ?? "").trim();
  const configuredBase = (env.AI_API_BASE ?? "").trim().replace(/\/+$/, "");
  const configuredModel = (env.AI_MODEL ?? "").trim();
  return {
    key,
    base: configuredBase || AI_DEFAULT_BASE,
    model: configuredModel || AI_DEFAULT_MODEL,
    timeoutMs: AI_TIMEOUT_MS,
  };
}

export class AiAdvisor {
  /**
   * @param {AdvisorSettings} [settings]
   * @param {AiAdvisorOptions} [options]
   */
  constructor(settings = advisorSettings(), options = {}) {
    /** @type {AdvisorSettings} */
    this.settings = {
      ...settings,
      base: settings.base.replace(/\/+$/, ""),
      timeoutMs: options.timeoutMs ?? settings.timeoutMs ?? AI_TIMEOUT_MS,
    };
    /** @type {FetchLike} */
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    /** @type {string} */
    this.userAgent = options.userAgent ?? AI_USER_AGENT;
  }

  get configured() {
    return this.settings.key.length > 0;
  }

  /** @returns {AdvisorStatus} */
  status() {
    return { configured: this.configured, model: this.settings.model };
  }

  /**
   * @param {string} question
   * @param {unknown} context
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<AdvisorAnswer>}
   */
  async ask(question, context, options = {}) {
    const text = typeof question === "string" ? question.trim() : "";
    if (!text) throw new ChainError("question is required", "bad_request");
    if (text.length > AI_QUESTION_MAX_CHARS) {
      throw new ChainError(
        `question must be ${AI_QUESTION_MAX_CHARS} characters or fewer`,
        "bad_request",
      );
    }
    if (!this.configured) {
      throw new ChainError("AI advisor is not configured", "advisor_not_configured");
    }
    options.signal?.throwIfAborted();

    const timeout = AbortSignal.timeout(this.settings.timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const userContent = JSON.stringify({ question: text, context }).slice(0, 12_000);
    /** @type {Response} */
    let response;
    try {
      response = await this.fetchImpl(`${this.settings.base}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.settings.key}`,
          "user-agent": this.userAgent,
        },
        body: JSON.stringify({
          model: this.settings.model,
          messages: [
            { role: "system", content: AI_SYSTEM_PROMPT },
            { role: "user", content: userContent },
          ],
          temperature: 0.2,
          max_completion_tokens: 350,
        }),
        signal,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw new ChainError("AI advisor request was cancelled", "timeout");
      }
      throw new ChainError(`AI advisor could not answer: ${errorMessage(error)}`, "advisor_upstream");
    }
    if (!response.ok) {
      throw new ChainError("AI advisor could not answer", "advisor_upstream");
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw new ChainError("AI advisor could not answer", "advisor_upstream");
    }
    const parsed = /** @type {{ choices?: { message?: { content?: unknown } }[] } | null} */ (body);
    const content = parsed?.choices?.[0]?.message?.content;
    const answer = typeof content === "string" ? content.trim() : "";
    if (!answer) {
      throw new ChainError("AI advisor returned an empty answer", "advisor_empty");
    }
    return { answer: answer.slice(0, AI_ANSWER_MAX_CHARS), model: this.settings.model };
  }
}

/**
 * Build the advisor from environment variables (no key means disabled).
 * @param {Record<string, string | undefined>} [env]
 * @param {AiAdvisorOptions} [options]
 * @returns {AiAdvisor}
 */
export function createAiAdvisor(env = defaultEnv(), options = {}) {
  return new AiAdvisor(advisorSettings(env), options);
}
