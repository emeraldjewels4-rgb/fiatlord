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
 * The fee does not get larger at the fork. Version-1 blocks add the compiled
 * `LVR_FEE_PER_ASSET` (0.66 LVR) to the sender's own network fee; version-2
 * blocks stop adding it and instead treat the network fee itself as the protocol
 * fee, with the same 0.66 LVR as the floor. Paying it once and splitting it is
 * the whole point of the change; `LVR_MINIMUM_FEE` is therefore that fee, not an
 * unrelated smaller number.
 *
 * The fork is scheduled, not live. `chain.config.json` launches with genesis
 * 2026-12-01T00:00:00Z and a 15 s block target, so height 1,000,000 is about
 * 173 days of continuous mining -- late May 2027 at the earliest, later when
 * blocks run slow -- and roughly midway between launch and the 2,000,000-block
 * first halving. The height and the rates are compiled, like `LVR_FEE_PER_ASSET`
 * in `fees.ts`; changing any of them is a consensus change that goes through
 * review and a release, not a config edit.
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
import { feeUnits } from "./fees.ts";
import type { SplitFeePolicy } from "./state.ts";
import { DECIMALS, formatAmount } from "./units.ts";

export const LVR_LEGACY_BLOCK_VERSION = 1;
export const LVR_BLOCK_VERSION = 2;

/**
 * The first version-2 block, fixed in code: about 173 days after the configured
 * genesis at the 15 s target, and half of the first reward halving.
 */
export const LVR_FORK_HEIGHT = 1_000_000;

/**
 * The smallest fee a version-2 transaction may carry. It is the same 0.66 LVR
 * the pre-fork surcharge charges, because at the fork that surcharge becomes the
 * transaction's own fee instead of being added on top of it.
 */
export const LVR_MINIMUM_FEE = feeUnits(DECIMALS);

/**
 * 80% to the block's miner, 20% to the treasury; together they are 10,000. The
 * miner keeps the larger share so mining stays worth doing without the old
 * surcharge, and the treasury's fifth is what the monthly burn spends. Both
 * numbers are inside `lvrFeePolicyHash`, so changing either changes the policy a
 * version-2 header commits to.
 */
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
