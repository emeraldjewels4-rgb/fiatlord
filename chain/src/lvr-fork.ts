/**
 * The LVR fee fork.
 *
 * Version 1 is the block this chain has always produced: the header carries no
 * fee policy, and fees are the legacy surcharge, added to the sender's own fee
 * and paid to one wallet.
 *
 * Version 2 starts at `LVR_FORK_HEIGHT`. The transaction fee becomes the whole
 * protocol fee -- nothing is added on top of it -- and it is split between the
 * block's miner and the treasury by basis points, without rounding a unit away
 * (the miner takes the remainder). The header commits to the split policy with
 * its hash, so a block cannot be re-interpreted against a different treasury
 * after the fact.
 *
 * The fork is scheduled, not live: `LVR_FORK_HEIGHT` is above every chain this
 * repository builds, so the node still produces and accepts version-1 blocks
 * today and the split path below is inert until that height. The height and the
 * rates are compiled, like `LVR_FEE_PER_ASSET` in `fees.ts`; changing any of
 * them is a consensus change that goes through review and a release, not a
 * config edit. `validateBlock()` rejects either version at the wrong height.
 */

import { isValidAddress, sha256Hex } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { parseAssetAmount } from "./fees.ts";
import type { SplitFeePolicy } from "./state.ts";
import { DECIMALS } from "./units.ts";

export const LVR_LEGACY_BLOCK_VERSION = 1;
export const LVR_BLOCK_VERSION = 2;

/** The first version-2 block: halfway to the first reward halving. */
export const LVR_FORK_HEIGHT = 1_000_000;

/** The smallest fee a version-2 transaction may carry: 0.001 LVR. */
export const LVR_MINIMUM_FEE = parseAssetAmount("0.001", DECIMALS);

/** 80% to the block's miner, 20% to the treasury; together they are 10,000. */
export const LVR_MINER_BPS = 8_000;
export const LVR_TREASURY_BPS = 10_000 - LVR_MINER_BPS;

const BPS_SCALE = 10_000n;
const POLICY_TAG = "lvr-fee-split-v2";

/** The block version a header at `height` must carry. */
export function blockVersionAt(height: number): number {
  return Number.isInteger(height) && height >= LVR_FORK_HEIGHT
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
      `a version-2 fee of ${fee} is below the ${LVR_MINIMUM_FEE} LVR minimum`,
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
