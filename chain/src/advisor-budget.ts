/**
 * Persistent daily budget for the RPC AI advisor.
 *
 * The count belongs to one UTC day and lives in the node data directory, so a
 * restart on the same day keeps the used count. A new UTC day starts at zero.
 * Each allowed request is saved before the upstream call; a denied request
 * does not change the file.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ChainError } from "./errors.ts";

export const ADVISOR_DAILY_BUDGET_FILE = "advisor-daily-budget.json";

export interface AdvisorDailyBudgetState {
  version: 1;
  day: string;
  count: number;
}

export interface AdvisorDailyBudgetReservation {
  allowed: boolean;
  count: number;
}

type Persist = (state: AdvisorDailyBudgetState) => Promise<void>;

function emptyState(): AdvisorDailyBudgetState {
  return { version: 1, day: "", count: 0 };
}

function isUtcDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function parseState(value: unknown): AdvisorDailyBudgetState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ChainError("AI advisor daily budget state is not an object", "bad_advisor_budget_state");
  }
  const state = value as Record<string, unknown>;
  if (state.version !== 1) {
    throw new ChainError("AI advisor daily budget state version must be 1", "bad_advisor_budget_state");
  }
  if (typeof state.day !== "string" || !isUtcDay(state.day)) {
    throw new ChainError("AI advisor daily budget state day is invalid", "bad_advisor_budget_state");
  }
  if (
    typeof state.count !== "number" ||
    !Number.isSafeInteger(state.count) ||
    state.count < 0
  ) {
    throw new ChainError("AI advisor daily budget state count is invalid", "bad_advisor_budget_state");
  }
  return { version: 1, day: state.day, count: state.count };
}

export class AdvisorDailyBudgetStore {
  private readonly path: string;
  private state: AdvisorDailyBudgetState = emptyState();
  private queue: Promise<void> = Promise.resolve();
  private readonly persist: Persist;

  constructor(dataDir: string, persist?: Persist) {
    this.path = join(dataDir, ADVISOR_DAILY_BUDGET_FILE);
    this.persist = persist ?? (async (next) => {
      let temporary: string | null = null;
      try {
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        temporary = join(dataDir, `.advisor-daily-budget-${randomUUID()}.tmp`);
        await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, this.path);
      } catch {
        if (temporary !== null) await rm(temporary, { force: true });
        throw new ChainError("could not save AI advisor daily budget", "advisor_budget_store_failed");
      }
    });
  }

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = emptyState();
        return;
      }
      throw new ChainError("AI advisor daily budget is unreadable", "bad_advisor_budget_state");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ChainError("AI advisor daily budget is not valid JSON", "bad_advisor_budget_state");
    }
    this.state = parseState(parsed);
  }

  /**
   * Reserve one request for the given UTC day. Allowed counts are persisted
   * before the in-memory state changes. Concurrent calls run one at a time.
   */
  reserve(day: string, limit: number): Promise<AdvisorDailyBudgetReservation> {
    const run = async (): Promise<AdvisorDailyBudgetReservation> => {
      const current = this.state.day === day ? this.state.count : 0;
      if (current >= limit) return { allowed: false, count: current };
      const next: AdvisorDailyBudgetState = { version: 1, day, count: current + 1 };
      await this.persist(next);
      this.state = next;
      return { allowed: true, count: next.count };
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
