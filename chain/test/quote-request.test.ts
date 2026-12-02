import assert from "node:assert/strict";
import { test } from "node:test";
import { ChainError } from "../src/errors.ts";
import { validateQuoteRequest } from "../src/quote-request.ts";
import type { AssetRef, QuoteRequest } from "../src/quote-request.ts";

const USDC: AssetRef = {
  symbol: "USDC",
  chain: 1,
  token: "0x00000000000000000000000000000000000000a1",
  decimals: 6,
};

const ETH: AssetRef = {
  symbol: "ETH",
  chain: 1,
  token: "0x00000000000000000000000000000000000000b2",
  decimals: 18,
};

function request(overrides: {
  from?: Partial<AssetRef>;
  to?: Partial<AssetRef>;
  amount?: bigint;
  slippage?: number;
} = {}): QuoteRequest {
  return {
    from: { ...USDC, ...overrides.from },
    to: { ...ETH, ...overrides.to },
    amount: overrides.amount ?? 10_000_000n,
    ...(overrides.slippage !== undefined ? { slippage: overrides.slippage } : {}),
  };
}

function rejectsBadRequest(run: () => void, message: RegExp): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ChainError);
    assert.equal(error.code, "bad_request");
    assert.match(error.message, message);
    return true;
  });
}

test("decimals must be an integer from 0 to 36", () => {
  for (const decimals of [-1, 1.5, 37, Number.NaN]) {
    rejectsBadRequest(
      () => validateQuoteRequest(request({ from: { decimals } })),
      /^from\.decimals must be an integer from 0 to 36$/,
    );
    rejectsBadRequest(
      () => validateQuoteRequest(request({ to: { decimals } })),
      /^to\.decimals must be an integer from 0 to 36$/,
    );
  }

  assert.doesNotThrow(() =>
    validateQuoteRequest(request({ from: { decimals: 0 }, to: { decimals: 36 } })),
  );
});

test("amount must be a positive integer", () => {
  for (const amount of [0n, -1n, -10_000_000n]) {
    rejectsBadRequest(
      () => validateQuoteRequest(request({ amount })),
      /^amount must be a positive integer$/,
    );
  }

  assert.doesNotThrow(() => validateQuoteRequest(request({ amount: 1n })));
});

test("slippage must be strictly between 0 and 1", () => {
  for (const slippage of [0, 1, -0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
    rejectsBadRequest(
      () => validateQuoteRequest(request({ slippage })),
      /^slippage must be between 0 and 1$/,
    );
  }

  assert.doesNotThrow(() => validateQuoteRequest(request()));
  assert.doesNotThrow(() => validateQuoteRequest(request({ slippage: 0.01 })));
  assert.doesNotThrow(() => validateQuoteRequest(request({ slippage: 0.999 })));
});

test("the same ticker on the same chain is the same asset", () => {
  rejectsBadRequest(
    () =>
      validateQuoteRequest(
        request({
          from: { symbol: "USDC" },
          to: { symbol: "usdc", token: "0x00000000000000000000000000000000000000c3" },
        }),
      ),
    /^from and to are the same asset$/,
  );

  // Chain ids compare by string, so a number and its string form are one chain.
  rejectsBadRequest(
    () =>
      validateQuoteRequest(
        request({
          from: { symbol: "USDC", chain: 1 },
          to: { symbol: "USDC", chain: "1", token: USDC.token },
        }),
      ),
    /^from and to are the same asset$/,
  );
});

test("the same ticker on another chain is not the same asset", () => {
  assert.doesNotThrow(() =>
    validateQuoteRequest(
      request({
        from: { symbol: "ETH", chain: "fiat", token: "ETH" },
        to: { symbol: "ETH", chain: 1 },
      }),
    ),
  );
});
