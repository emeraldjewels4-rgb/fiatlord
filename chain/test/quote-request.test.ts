import assert from "node:assert/strict";
import { test } from "node:test";
import { ChainError } from "../src/errors.ts";
import { chainIdOf, parseQuoteQuery, validateQuoteRequest } from "../src/quote-request.ts";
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

test("on-chain decimals are optional and come from the provider", () => {
  assert.doesNotThrow(() =>
    validateQuoteRequest(request({
      from: { decimals: undefined },
      to: { decimals: undefined },
    })),
  );

  const parsed = parseQuoteQuery(new URLSearchParams(
    "from=USDC&to=ETH&fromChain=1&toChain=1&amount=1000000",
  ));
  assert.equal(parsed.from.decimals, undefined);
  assert.equal(parsed.to.decimals, undefined);
});

test("a symbol-only token pair uses the fiat book like BTC", () => {
  const parsed = parseQuoteQuery(new URLSearchParams(
    "from=USDC&to=ETH&amount=1000000&fromDecimals=6&toDecimals=18",
  ));
  assert.equal(parsed.from.chain, "fiat");
  assert.equal(parsed.to.chain, "fiat");
  assert.equal(parsed.from.token, "USDC");
  assert.equal(parsed.to.token, "ETH");
});

test("fiat quotes still require decimals for the non-AUD side", () => {
  rejectsBadRequest(
    () => validateQuoteRequest(request({
      from: { symbol: "BTC", chain: "fiat", token: "BTC", decimals: undefined },
      to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    })),
    /^fromDecimals is required for a fiat quote$/,
  );
  rejectsBadRequest(
    () => parseQuoteQuery(new URLSearchParams("from=BTC&to=AUD&amount=100000000")),
    /^fromDecimals is required for a fiat quote$/,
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

test("chain keys can be supplied by the deployment", () => {
  assert.equal(chainIdOf("custom", { custom: 777 }), 777);
  assert.equal(chainIdOf("custom", { Custom: 777 }), 777);
  assert.equal(chainIdOf("unknown", { custom: 777 }), null);
  assert.equal(chainIdOf("ethereum", { ethereum: 999 }), 999);
});

test("the same ticker and chain is the same asset when neither side has an address", () => {
  rejectsBadRequest(
    () =>
      validateQuoteRequest(
        request({
          from: { symbol: "USDC", token: "USDC" },
          to: { symbol: "usdc", token: "usdc" },
        }),
      ),
    /^from and to are the same asset$/,
  );

  // Chain ids compare by value, so a number and its string form are one chain.
  rejectsBadRequest(
    () =>
      validateQuoteRequest(
        request({
          from: { symbol: "USDC", chain: 1, token: "USDC" },
          to: { symbol: "USDC", chain: "1", token: "USDC" },
        }),
      ),
    /^from and to are the same asset$/,
  );
});

test("two addresses with the same ticker are not assumed to be one token", () => {
  assert.doesNotThrow(() =>
    validateQuoteRequest(
      request({
        from: { symbol: "USDC", token: "0x00000000000000000000000000000000000000a1" },
        to: { symbol: "USDC", token: "0x00000000000000000000000000000000000000c3" },
      }),
    ),
  );
});

test("the same address with different tickers is still the same asset", () => {
  rejectsBadRequest(
    () =>
      validateQuoteRequest(
        request({
          from: { symbol: "USDC", token: USDC.token },
          to: { symbol: "USDCX", token: USDC.token },
        }),
      ),
    /^from and to are the same asset$/,
  );
});

test("an explicit token address is not assumed to match a same-symbol ticker", () => {
  assert.doesNotThrow(() =>
    validateQuoteRequest(
      request({
        from: { symbol: "USDC", token: USDC.token },
        to: { symbol: "USDC", token: "USDC" },
      }),
    ),
  );
});

test("token addresses compare case-insensitively on the same chain", () => {
  rejectsBadRequest(
    () =>
      validateQuoteRequest(
        request({
          from: { symbol: "USDC", token: USDC.token },
          to: { symbol: "USDC", token: "0x00000000000000000000000000000000000000A1" },
        }),
      ),
    /^from and to are the same asset$/,
  );
});

test("the zero address is one native asset per chain regardless of ticker", () => {
  rejectsBadRequest(
    () =>
      validateQuoteRequest(
        request({
          from: { symbol: "ETH", token: "0x0000000000000000000000000000000000000000" },
          to: { symbol: "NATIVE", token: "0x0000000000000000000000000000000000000000" },
        }),
      ),
    /^from and to are the same asset$/,
  );
});

test("a zero-address native and a ticker-only native are not assumed equal", () => {
  assert.doesNotThrow(() =>
    validateQuoteRequest(
      request({
        from: { symbol: "ETH", token: "0x0000000000000000000000000000000000000000" },
        to: { symbol: "ETH", token: "ETH" },
      }),
    ),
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

test("amount must fit in uint256", () => {
  rejectsBadRequest(
    () => validateQuoteRequest(request({ amount: (1n << 256n) })),
    /^amount must fit in uint256$/,
  );
  assert.doesNotThrow(() => validateQuoteRequest(request({ amount: (1n << 256n) - 1n })));
});

test("asset identifiers are bounded and well formed", () => {
  rejectsBadRequest(
    () => validateQuoteRequest(request({ from: { symbol: "A".repeat(33) } })),
    /^from\.symbol must be 1 to 32 characters$/,
  );
  rejectsBadRequest(
    () => validateQuoteRequest(request({ to: { token: "0x1234" } })),
    /^to\.token is not a 20-byte EVM address$/,
  );
  rejectsBadRequest(
    () => validateQuoteRequest(request({ to: { token: `0x${"z".repeat(40)}` } })),
    /^to\.token is not a 20-byte EVM address$/,
  );
  rejectsBadRequest(
    () => validateQuoteRequest(request({ from: { token: "T".repeat(129) } })),
    /^from\.token must be 1 to 128 characters$/,
  );
  rejectsBadRequest(
    () => validateQuoteRequest(request({ from: { chain: 0 } })),
    /^from\.chain must be a positive integer or chain key$/,
  );
  rejectsBadRequest(
    () => validateQuoteRequest(request({ to: { chain: "k".repeat(33) } })),
    /^to\.chain must be 1 to 32 characters$/,
  );
});

test("wallet addresses must be 20-byte EVM addresses", () => {
  rejectsBadRequest(
    () =>
      validateQuoteRequest({
        ...request(),
        fromAddress: "0x1234",
      }),
    /^fromAddress must be a 20-byte EVM address$/,
  );
  rejectsBadRequest(
    () =>
      validateQuoteRequest({
        ...request(),
        toAddress: "not-an-address",
      }),
    /^toAddress must be a 20-byte EVM address$/,
  );
});
