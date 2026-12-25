/**
 * The NIGHTOWL fee fork.
 *
 * Version 1 is the block this chain has always produced: the header carries no
 * fee policy, and fees are the legacy surcharge, added to the sender's own fee
 * and paid to one wallet.
 *
 * Version 2 starts at `NIGHTOWL_FORK_HEIGHT`. The transaction fee becomes the
 * whole protocol fee -- nothing is added on top of it. The fee is paid in the
 * coin being transferred: a ZPC transfer pays in ZPC, another genesis coin pays
 * in that coin, and a native transfer pays in NIGHTOWL.
 *
 * The fee is divided between two wallets:
 *
 * - The base/minimum fee (0.66 of that coin's unit, rounded up; 1 ZPC because
 *   ZPC has no decimals) goes to `fees.wallets.nightowl` in the coin that was
 *   paid. This is the NIGHTOWL fee wallet share.
 * - Any fee above that minimum goes to the coin's own fee wallet
 *   (`fees.wallets.<coin>`) in that same coin.
 *
 * For a native NIGHTOWL transfer both shares belong to the NIGHTOWL fee wallet,
 * so the whole fee goes there. The miner gets only the block reward.
 *
 * The header commits to the policy with its hash, so a block cannot be
 * re-interpreted against different minimums or fee wallets after the fact.
 *
 * ## The fork policy
 *
 * These are approved consensus values, not settings:
 *
 * - `NIGHTOWL_FORK_HEIGHT` (`172_800`) says when version 2 begins.
 * - `NIGHTOWL_MINIMUM_FEE` (`0.66` NIGHTOWL) is the native minimum. Every
 *   genesis coin has its own minimum: 0.66 of its unit, rounded up to the
 *   smallest unit. A transaction under its minimum is refused
 *   (`fee_below_minimum`).
 * - `NIGHTOWL_MINER_BPS` / `NIGHTOWL_TREASURY_BPS` (`0` / `10_000`) mean the
 *   collected fee goes to the fee wallets, not the miner. The miner still gets
 *   the block reward.
 * - Genesis coins need their own fee wallet in `fees.wallets.<coin>` for any fee
 *   above the minimum. The NIGHTOWL wallet is always required at the fork.
 *
 * Version 2 needs `fees.wallets.nightowl` to exist, because the header commits
 * to it. From the fork height the chain refuses blocks without that wallet
 * (`missing_fee_treasury`) rather than falling back to the surcharge.
 */

import { isValidAddress, sha256Hex } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { evmForkHeight } from "./evm-tx.ts";
import { feeUnits, parseAssetAmount } from "./fees.ts";
import type { SplitFeePolicy } from "./state.ts";
import { DECIMALS, formatAmount } from "./units.ts";

export const NIGHTOWL_LEGACY_BLOCK_VERSION = 1;
export const NIGHTOWL_BLOCK_VERSION = 2;
/** The EVM block version: version 2 with an EVM transfer list allowed. */
export const NIGHTOWL_EVM_BLOCK_VERSION = 3;

/** The first version-2 block. */
export const NIGHTOWL_FORK_HEIGHT = 172_800;

/** The smallest version-2 native fee, the same 0.66 NIGHTOWL the legacy surcharge added. */
export const NIGHTOWL_MINIMUM_FEE = feeUnits(DECIMALS);

/** 0% of the version-2 fee to the miner; the fee wallets take 100%. */
export const NIGHTOWL_MINER_BPS = 0;
export const NIGHTOWL_TREASURY_BPS = 10_000 - NIGHTOWL_MINER_BPS;

/** A height a test has pinned in place of the approved constant, or null. */
let forkHeightOverride: number | null = null;

/**
 * The fork height in force. Production always gets `NIGHTOWL_FORK_HEIGHT`; a test
 * that wants to exercise the version-2 path at block 1 sets an override with
 * `setNightowlForkHeightForTests` instead of mining to the fork height.
 */
export function nightowlForkHeight(): number {
  return forkHeightOverride ?? NIGHTOWL_FORK_HEIGHT;
}

/**
 * Test seam: lower (or raise) the fork height for this process. Pass `null` to
 * restore the approved constant. The height is consensus and compiled in, so
 * this exists for tests only and must not be called by shipped code.
 */
export function setNightowlForkHeightForTests(height: number | null): void {
  if (height !== null && (!Number.isInteger(height) || height < 0)) {
    throw new ChainError(
      `a test fork height must be a non-negative integer, got ${height}`,
      "bad_fork_height",
    );
  }
  forkHeightOverride = height;
}

/** The network fee `wallet send` charges when `--fee` is omitted, before the fork. */
export const DEFAULT_SEND_FEE = parseAssetAmount("0.001", DECIMALS);

/**
 * The fee `wallet send` should use when the caller did not pass `--fee`.
 *
 * Before the fork that is the 0.001 NIGHTOWL the command has always charged. At
 * and after it, the network fee is the whole protocol fee, so the default is the
 * asset's own minimum: 0.66 NIGHTOWL for native transfers, or 0.66 of the coin
 * rounded up for a genesis coin transfer (1 ZPC for ZPC).
 */
export function sendFeeAt(height: number, coinDecimals?: number): bigint {
  if (!Number.isInteger(height) || height < nightowlForkHeight()) return DEFAULT_SEND_FEE;
  return coinDecimals === undefined ? NIGHTOWL_MINIMUM_FEE : minimumFeeForDecimals(coinDecimals);
}

/**
 * The smallest fee for a coin with `decimals`, in that coin's smallest unit:
 * ceil(0.66 * 10^decimals). ZPC has 0 decimals, so its minimum is 1 ZPC.
 */
export function minimumFeeForDecimals(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new ChainError(`invalid asset decimals ${decimals}`, "bad_amount");
  }
  const scale = 10n ** BigInt(decimals);
  // 0.66 = 66 / 100; add 99 so integer division rounds up.
  return (66n * scale + 99n) / 100n;
}

const BPS_SCALE = 10_000n;
const POLICY_TAG = "nightowl-fee-split-v3";

/**
 * The block version a header at `height` must carry.
 *
 * Genesis stays version 1 even when a test lowers the EVM height to 0. At and
 * after the EVM height the block is version 3, which allows `evmTransactions`.
 */
export function blockVersionAt(height: number): number {
  if (!Number.isInteger(height) || height < 1) return NIGHTOWL_LEGACY_BLOCK_VERSION;
  if (height >= evmForkHeight()) return NIGHTOWL_EVM_BLOCK_VERSION;
  return height >= nightowlForkHeight()
    ? NIGHTOWL_BLOCK_VERSION
    : NIGHTOWL_LEGACY_BLOCK_VERSION;
}

/** A genesis coin and the accounts that receive its genesis allocation. */
export interface GenesisCoinAccounts {
  symbol: string;
  /** Display decimals; used to derive this coin's minimum fee. */
  decimals?: number;
  allocations: readonly { address: string }[];
}

function lookupFeeWallet(
  wallets: Readonly<Record<string, string>>,
  symbol: string,
): string | undefined {
  return wallets[symbol.toLowerCase()] ?? wallets[symbol.toUpperCase()] ?? wallets[symbol];
}

function coinPolicyMaps(
  coins: readonly GenesisCoinAccounts[],
  feeWallets: Readonly<Record<string, string>>,
): { coinMinimumFees: Record<string, bigint>; coinFeeWallets: Record<string, string> } {
  const coinMinimumFees: Record<string, bigint> = {};
  const coinFeeWallets: Record<string, string> = {};
  for (const coin of [...coins].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))) {
    if (typeof coin.decimals === "number") {
      coinMinimumFees[coin.symbol] = minimumFeeForDecimals(coin.decimals);
    }
    const wallet = lookupFeeWallet(feeWallets, coin.symbol);
    if (wallet !== undefined) {
      if (!isValidAddress(wallet)) {
        throw new ChainError(
          `the fee wallet for ${coin.symbol} ${JSON.stringify(wallet)} is not a valid address`,
          "bad_fee_wallet",
        );
      }
      coinFeeWallets[coin.symbol] = wallet;
    }
  }
  return { coinMinimumFees, coinFeeWallets };
}

/**
 * Splits a version-2 fee the way `State.executeSplit` does. Throws below the
 * minimum so a caller learns why the mempool will refuse the transaction.
 *
 * For a native transfer the whole fee goes to the NIGHTOWL fee wallet. For a
 * coin transfer the minimum goes to the NIGHTOWL fee wallet and the excess goes
 * to the coin's own fee wallet, both in that coin. `coinWallet` is the excess
 * share; it must be zero or the caller must have configured `hasOwnWallet`.
 */
export function nightowlFeeSplit(
  fee: bigint,
  minimum = NIGHTOWL_MINIMUM_FEE,
  options: { coin?: boolean; hasOwnWallet?: boolean } = {},
): { miner: bigint; treasury: bigint; coinWallet: bigint } {
  if (fee < 0n) {
    throw new ChainError("a version-2 fee cannot be negative", "bad_amount");
  }
  if (fee < minimum) {
    throw new ChainError(
      `a version-2 fee of ${formatAmount(fee)} is below the ` +
        `${formatAmount(minimum)} minimum`,
      "fee_below_minimum",
    );
  }
  if (!options.coin) {
    return { miner: 0n, treasury: fee, coinWallet: 0n };
  }
  const coinWallet = fee - minimum;
  if (coinWallet > 0n && options.hasOwnWallet === false) {
    throw new ChainError(
      "a coin fee above the minimum needs the coin's own fee wallet in fees.wallets.<coin>",
      "missing_coin_fee_wallet",
    );
  }
  return { miner: 0n, treasury: minimum, coinWallet };
}

/** The policy in force at and after the fork. */
export function nightowlFeePolicy(
  treasury: string,
  coins: readonly GenesisCoinAccounts[] = [],
  feeWallets: Readonly<Record<string, string>> = {},
): SplitFeePolicy {
  if (!isValidAddress(treasury)) {
    throw new ChainError(
      `the NIGHTOWL fee treasury ${JSON.stringify(treasury)} is not a valid address`,
      "bad_fee_treasury",
    );
  }
  const { coinMinimumFees, coinFeeWallets } = coinPolicyMaps(coins, feeWallets);
  return {
    mode: "split",
    minimumFee: NIGHTOWL_MINIMUM_FEE,
    minerBps: NIGHTOWL_MINER_BPS,
    treasuryBps: NIGHTOWL_TREASURY_BPS,
    treasury,
    coinMinimumFees,
    coinFeeWallets,
    policyHash: nightowlFeePolicyHash(treasury, coins, feeWallets),
  };
}

/**
 * The canonical hash a version-2 header carries in `feePolicyHash`. Every value
 * that changes what the policy pays is inside it, so two nodes that disagree
 * about a rate, a minimum or a fee wallet disagree about the block.
 */
export function nightowlFeePolicyHash(
  treasury: string,
  coins: readonly GenesisCoinAccounts[] = [],
  feeWallets: Readonly<Record<string, string>> = {},
): string {
  const { coinMinimumFees, coinFeeWallets } = coinPolicyMaps(coins, feeWallets);
  const minimums: Record<string, string> = {};
  for (const key of Object.keys(coinMinimumFees).sort()) {
    minimums[key] = coinMinimumFees[key]!.toString();
  }
  const wallets: Record<string, string> = {};
  for (const key of Object.keys(coinFeeWallets).sort()) {
    wallets[key] = coinFeeWallets[key]!;
  }
  return sha256Hex(
    canonicalJson({
      policy: POLICY_TAG,
      minimumFee: NIGHTOWL_MINIMUM_FEE.toString(),
      minerBps: NIGHTOWL_MINER_BPS,
      treasuryBps: NIGHTOWL_TREASURY_BPS,
      treasury,
      feeAsset: "transfer-coin",
      feeSplit: "minimum-to-nightowl-excess-to-coin-wallet",
      coinMinimumFees: minimums,
      coinFeeWallets: wallets,
    }),
  );
}
