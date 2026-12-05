/**
 * The LVR fee fork.
 *
 * Version 1 is the block this chain has always produced: the header carries no
 * fee policy, and fees are the legacy surcharge, added to the sender's own fee
 * and paid to one wallet.
 *
 * Version 2 starts at `LVR_FORK_HEIGHT`. The transaction fee becomes
 * the whole protocol fee -- nothing is added on top of it -- and it is split
 * between the block's miner and the treasury by basis points, without rounding a
 * unit away (the miner takes the remainder). The header commits to the split
 * policy with its hash, so a block cannot be re-interpreted against a different
 * treasury after the fact.
 *
 * ## The fork policy
 *
 * These are the approved values, not settings. Each is a consensus value: once a
 * block at the fork height is mined, changing one is another fork, not a release
 * note. The approval release renamed them out of the placeholder form and pinned
 * them in the tripwire test in `test/lvr-fork.test.ts`; changing a value now
 * means a new fork, not an edit.
 *
 * - `LVR_FORK_HEIGHT` (`1_000_000`) says when version 2 begins. Before it, a
 *   version-2 block is invalid; from it, a version-1 block is. It also starts the
 *   treasury requirement, because a version-2 header commits to the treasury.
 *   With the configured genesis (2026-12-01T00:00:00Z) and a 15 s block target
 *   that is about 173 days of continuous mining -- late May 2027 at the
 *   earliest, later when blocks run slow -- and roughly midway between launch
 *   and the 2,000,000-block first halving.
 * - `LVR_MINIMUM_FEE` (`0.66` LVR) is the floor on a version-2 fee. A transaction
 *   under it is refused (`fee_below_minimum`) and a header cannot claim the
 *   policy without it, so it doubles as the smallest fee the split can divide.
 *   It is the same amount version-1 blocks already add as the compiled
 *   `LVR_FEE_PER_ASSET`, so the fork folds that surcharge into the fee instead of
 *   raising it.
 * - `LVR_MINER_BPS` / `LVR_TREASURY_BPS` (`8_000` / `2_000`, 80/20) divide every
 *   version-2 fee. The miner keeps four fifths and the treasury takes the fifth;
 *   the treasury share is floored and the miner takes the remainder. Both are
 *   inside the policy hash.
 *
 * Version 2 needs `fees.wallets.lvr` to exist, because the header commits to it.
 * From the fork height the chain refuses blocks without that wallet
 * (`missing_fee_treasury`) rather than falling back to the surcharge, so funding
 * the treasury is part of the release, not a runtime switch. Until then the
 * version-2 path cannot run on a live chain at all, which is why
 * `test/lvr-fork.test.ts` builds the boundary by hand instead of mining to it.
 */

import { isValidAddress, sha256Hex } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { feeUnits, parseAssetAmount } from "./fees.ts";
import type { SplitFeePolicy } from "./state.ts";
import { DECIMALS, formatAmount } from "./units.ts";

export const LVR_LEGACY_BLOCK_VERSION = 1;
export const LVR_BLOCK_VERSION = 2;

/** The first version-2 block. */
export const LVR_FORK_HEIGHT = 1_000_000;

/** The smallest version-2 fee, the same 0.66 LVR the legacy surcharge added. */
export const LVR_MINIMUM_FEE = feeUnits(DECIMALS);

/** 80% of every version-2 fee to the miner, 20% to the treasury; 10,000 total. */
export const LVR_MINER_BPS = 8_000;
export const LVR_TREASURY_BPS = 10_000 - LVR_MINER_BPS;

/** A height a test has pinned in place of the approved constant, or null. */
let forkHeightOverride: number | null = null;

/**
 * The fork height in force. Production always gets `LVR_FORK_HEIGHT`; a test
 * that wants to exercise the version-2 path at block 1 sets an override with
 * `setLvrForkHeightForTests` instead of mining a million blocks.
 *
 * Every runtime decision reads this, not the constant, so the chain, the CLI and
 * the fee wallet cannot disagree about where the boundary is.
 */
export function lvrForkHeight(): number {
  return forkHeightOverride ?? LVR_FORK_HEIGHT;
}

/**
 * Test seam: lower (or raise) the fork height for this process. Pass `null` to
 * restore the approved constant. The height is consensus and compiled in, so
 * this exists for tests only and must not be called by shipped code.
 */
export function setLvrForkHeightForTests(height: number | null): void {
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
 * Before the fork that is the 0.001 LVR the command has always charged. At and
 * after it, the network fee is the whole protocol fee, so the default has to be
 * the policy minimum: leaving it at 0.001 would hand every post-fork send a fee
 * its own minimum check refuses. Callers that pass `--fee` keep control, and the
 * CLI names the value to use when they pass one that is too small.
 */
export function sendFeeAt(height: number): bigint {
  return Number.isInteger(height) && height >= lvrForkHeight()
    ? LVR_MINIMUM_FEE
    : DEFAULT_SEND_FEE;
}

const BPS_SCALE = 10_000n;
const POLICY_TAG = "lvr-fee-split-v2";

/** The block version a header at `height` must carry. */
export function blockVersionAt(height: number): number {
  return Number.isInteger(height) && height >= lvrForkHeight()
    ? LVR_BLOCK_VERSION
    : LVR_LEGACY_BLOCK_VERSION;
}

/**
 * Splits a version-2 fee the way `State.executeSplit` does. Throws below the
 * minimum so a caller learns why the mempool will refuse the transaction,
 * rather than printing a split of a fee that can never be mined.
 */
export function lvrFeeSplit(fee: bigint): { miner: bigint; treasury: bigint } {
  if (fee < LVR_MINIMUM_FEE) {
    throw new ChainError(
      `a version-2 fee of ${formatAmount(fee)} LVR is below the ` +
        `${formatAmount(LVR_MINIMUM_FEE)} LVR minimum`,
      "fee_below_minimum",
    );
  }
  const treasury = (fee * BigInt(LVR_TREASURY_BPS)) / BPS_SCALE;
  return { miner: fee - treasury, treasury };
}

/** The policy in force at and after the fork. */
export function lvrFeePolicy(treasury: string): SplitFeePolicy {
  if (!isValidAddress(treasury)) {
    throw new ChainError(
      `the LVR fee treasury ${JSON.stringify(treasury)} is not a valid address`,
      "bad_fee_treasury",
    );
  }
  return {
    mode: "split",
    minimumFee: LVR_MINIMUM_FEE,
    minerBps: LVR_MINER_BPS,
    treasuryBps: LVR_TREASURY_BPS,
    treasury,
    policyHash: lvrFeePolicyHash(treasury),
  };
}

/**
 * The canonical hash a version-2 header carries in `feePolicyHash`. Every value
 * that changes what the policy pays is inside it, so two nodes that disagree
 * about a rate or a treasury disagree about the block.
 */
export function lvrFeePolicyHash(treasury: string): string {
  return sha256Hex(
    canonicalJson({
      policy: POLICY_TAG,
      minimumFee: LVR_MINIMUM_FEE.toString(),
      minerBps: LVR_MINER_BPS,
      treasuryBps: LVR_TREASURY_BPS,
      treasury,
    }),
  );
}
