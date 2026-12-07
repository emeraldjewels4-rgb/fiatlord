/**
 * The LVR fee fork.
 *
 * Version 1 is the block this chain has always produced: the header carries no
 * fee policy, and fees are the legacy surcharge, added to the sender's own fee
 * and paid to one wallet.
 *
 * Version 2 is proposed at `LVR_FORK_HEIGHT_PLACEHOLDER`, but consensus uses
 * `LVR_FORK_HEIGHT`, which is `Infinity` while `LVR_FORK_POLICY_APPROVED` is
 * false. No finite block can activate the fork until approval, so every chain
 * path keeps producing and validating version-1 blocks. The transaction fee
 * becomes the whole protocol fee -- nothing is added on top of it -- and it is
 * split between the block's miner and the treasury by basis points, without
 * rounding a unit away (the miner takes the remainder). The header commits to
 * the split policy with its hash, so a block cannot be re-interpreted against a
 * different treasury after the fact.
 *
 * ## The three numbers below are placeholders, not approved policy
 *
 * No one has signed off on them. They were chosen to make the mechanism run and
 * are named `_PLACEHOLDER` so that they cannot be mistaken for a decision at a
 * call site. Each becomes a consensus value when the fork activates: once a
 * block at the active fork height is mined, changing one is another fork, not a
 * release note.
 *
 * - `LVR_FORK_HEIGHT_PLACEHOLDER` is only the proposed height. The active
 *   `LVR_FORK_HEIGHT` is `Infinity` while unapproved, so no finite height starts
 *   version 2 or the treasury requirement. After approval the two are the same.
 * - `LVR_MINIMUM_FEE_PLACEHOLDER` is the floor on a version-2 fee. A transaction
 *   under it is refused (`fee_below_minimum`) and a header cannot claim the
 *   policy without it, so it doubles as the smallest fee the split can divide.
 * - `LVR_MINER_BPS_PLACEHOLDER` / `LVR_TREASURY_BPS_PLACEHOLDER` divide every
 *   version-2 fee. The treasury share is floored and the miner takes the
 *   remainder. Both are inside the policy hash.
 *
 * Replace the name and the value together, in the release that carries the
 * approval, update the tripwire test in `test/lvr-fork.test.ts`, and set
 * `LVR_FORK_POLICY_APPROVED` in the same commit. Do not promote a placeholder by
 * removing the suffix alone, and do not flip the approval flag before the
 * values are approved: chain replay, block validation, startup and `wallet send`
 * all refuse the fork while it is false.
 *
 * The proposed values, for reference only:
 *
 * - proposed height `1_000_000` (inactive while unapproved): with the configured
 *   genesis (2026-12-01T00:00:00Z) and a 15 s block target that is about 173
 *   days of continuous mining -- late May 2027 at the earliest, later when blocks
 *   run slow -- and roughly midway between launch and the 2,000,000-block first
 *   halving.
 * - fee `0.66` LVR: the same amount version-1 blocks already add as the compiled
 *   `LVR_FEE_PER_ASSET`, so the fork folds that surcharge into the fee instead of
 *   raising it.
 * - split `80/20`: the miner keeps four fifths and the treasury takes the fifth.
 *
 * Version 2 needs `fees.wallets.lvr` to exist, because the header commits to it.
 * From the active fork height the chain refuses blocks without that wallet
 * (`missing_fee_treasury`) rather than falling back to the surcharge, so funding
 * the treasury is part of the release, not a runtime switch. Until approval the
 * active height is `Infinity`, so the version-2 path cannot run on a live chain
 * at all; `test/lvr-fork.test.ts` builds the proposed boundary by hand instead of
 * mining to it.
 */

import type { ChainConfig } from "./config.ts";
import { isValidAddress, sha256Hex } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { feeUnits, feeWalletAddress, parseAssetAmount } from "./fees.ts";
import type { SplitFeePolicy } from "./state.ts";
import { DECIMALS, formatAmount } from "./units.ts";

export const LVR_LEGACY_BLOCK_VERSION = 1;
export const LVR_BLOCK_VERSION = 2;

/** PLACEHOLDER: the proposed first version-2 block. Not active; see below. */
export const LVR_FORK_HEIGHT_PLACEHOLDER = 1_000_000;

/** PLACEHOLDER: the smallest version-2 fee, currently the 0.66 LVR surcharge. */
export const LVR_MINIMUM_FEE_PLACEHOLDER = feeUnits(DECIMALS);

/** PLACEHOLDER: 80% to the miner, 20% to the treasury; together, 10,000. */
export const LVR_MINER_BPS_PLACEHOLDER = 8_000;
export const LVR_TREASURY_BPS_PLACEHOLDER = 10_000 - LVR_MINER_BPS_PLACEHOLDER;

/**
 * Whether the height, minimum fee and split above have been replaced by
 * approved consensus values. This is deliberately false while they are still
 * `_PLACEHOLDER` constants: flipping it is only valid in the release that
 * carries the approval and updates the tripwire test with the approved values.
 */
export const LVR_FORK_POLICY_APPROVED: boolean = false;

/**
 * The height consensus actually activates version 2 at.
 *
 * While the policy is unapproved this is `Infinity`, not the proposed
 * placeholder height: `blockVersionAt`, `sendFeeAt`, chain fee policy, the CLI
 * and the startup guards all compare against this value, so no finite block can
 * activate the fork. Approval must replace the placeholder values and flip the
 * flag together; only then does the proposed height become active.
 */
export const LVR_FORK_HEIGHT = LVR_FORK_POLICY_APPROVED
  ? LVR_FORK_HEIGHT_PLACEHOLDER
  : Number.POSITIVE_INFINITY;

/** The network fee `wallet send` charges when `--fee` is omitted, before the fork. */
export const DEFAULT_SEND_FEE = parseAssetAmount("0.001", DECIMALS);

/**
 * The fee `wallet send` should use when the caller did not pass `--fee`.
 *
 * Before the active fork -- which includes every height while the policy is
 * unapproved -- that is the 0.001 LVR the command has always charged. At and
 * after it, the network fee is the whole protocol fee, so the default has to be
 * the policy minimum: leaving it at 0.001 would hand every post-fork send a fee
 * its own minimum check refuses. Callers that pass `--fee` keep control, and the
 * CLI names the value to use when they pass one that is too small.
 */
export function sendFeeAt(height: number): bigint {
  return Number.isInteger(height) && height >= LVR_FORK_HEIGHT
    ? LVR_MINIMUM_FEE_PLACEHOLDER
    : DEFAULT_SEND_FEE;
}

const BPS_SCALE = 10_000n;
const POLICY_TAG = "lvr-fee-split-v2";

/** The block version a header at `height` must carry. */
export function blockVersionAt(height: number): number {
  return Number.isInteger(height) && height >= LVR_FORK_HEIGHT
    ? LVR_BLOCK_VERSION
    : LVR_LEGACY_BLOCK_VERSION;
}

/** The fork treasury, accepting either lower- or upper-case config keys. */
export function lvrFeeTreasury(config: ChainConfig): string | null {
  return feeWalletAddress(config.fees, "lvr");
}

/**
 * The version-1 fee wallet: the literal lowercase `lvr` key only.
 *
 * Version-1 consensus has always read this key without case folding. The
 * case-insensitive lookup above belongs to the fork treasury, so an
 * uppercase-only `LVR` config must not silently activate the legacy surcharge.
 */
export function lvrLegacyFeeTreasury(config: ChainConfig): string | null {
  return config.fees.wallets.lvr ?? null;
}

/** Refuse to activate a fork whose consensus values are still placeholders. */
export function assertLvrForkApproved(): void {
  if (!LVR_FORK_POLICY_APPROVED) {
    throw new ChainError(
      "the LVR fork policy is still an unapproved placeholder; the chain cannot activate it",
      "fork_policy_unapproved",
    );
  }
}

/** Refuse a startup whose next block would activate an unapproved fork. */
export function assertLvrForkApprovedReachable(nextHeight: number): void {
  if (nextHeight >= LVR_FORK_HEIGHT) assertLvrForkApproved();
}

/**
 * The fork schedule the node is running under. Production always uses the
 * compiled constants; tests pass an approved, finite schedule so the activation
 * behavior can be exercised while the shipped fork stays inert.
 */
export interface LvrForkSchedule {
  approved: boolean;
  height: number;
}

const COMPILED_LVR_FORK: LvrForkSchedule = {
  approved: LVR_FORK_POLICY_APPROVED,
  height: LVR_FORK_HEIGHT,
};

/**
 * Refuse to start a node that cannot extend past an approved fork because the
 * treasury is missing.
 *
 * At or after the fork a block fails (`missing_fee_treasury`) without that
 * wallet, so the check moves the failure to startup while the operator can
 * still fix the config. Once the fork is approved and finite the treasury is
 * required at every startup, not only when the next block is already at the
 * boundary: a node started before it would otherwise pass here and halt when
 * the chain arrives, with no later startup to catch it. While unapproved the
 * active height is `Infinity`, so the guard stays dormant.
 */
export function assertLvrFeeTreasuryReachable(
  config: ChainConfig,
  nextHeight: number,
  fork: LvrForkSchedule = COMPILED_LVR_FORK,
): void {
  const approvedAndScheduled = fork.approved && Number.isFinite(fork.height);
  if (!approvedAndScheduled && nextHeight < fork.height) return;
  if (lvrFeeTreasury(config)) return;
  const where = approvedAndScheduled
    ? `the LVR fork is approved at height ${fork.height}`
    : `block ${nextHeight} is at or after the LVR fork`;
  throw new ChainError(
    `${where}, but fees.wallets.lvr is not configured`,
    "missing_fee_treasury",
  );
}

/**
 * Refuse an LVR fee-wallet burn that would land at or after the fork.
 *
 * Before the fork the state transition leaves the burn address uncredited, so
 * sending the wallet's balance there removes it from supply. A version-2 block
 * instead splits the fee and credits every transfer normally, including the
 * burn address: the coins still move, but total supply does not change, and
 * `fee-wallet burn` would delete the key after reporting a burn that was not
 * one. Refusing keeps the key and makes the monthly timer fail loudly instead
 * of logging a false success. `forkHeight` is injectable so the activation path
 * can be tested while the shipped fork is inactive (`Infinity`).
 */
export function assertLvrBurnReducesSupply(
  nextHeight: number,
  forkHeight: number = LVR_FORK_HEIGHT,
): void {
  if (nextHeight < forkHeight) return;
  throw new ChainError(
    `the LVR fee fork is active at height ${forkHeight}; a split block credits every transfer, including the burn address, so fee-wallet burn no longer removes coins from supply. Sweep the LVR fee wallet to the treasury and retire it instead.`,
    "burn_disabled_after_fork",
  );
}

/**
 * Splits a version-2 fee the way `State.executeSplit` does. Throws below the
 * minimum so a caller learns why the mempool will refuse the transaction,
 * rather than printing a split of a fee that can never be mined.
 */
export function lvrFeeSplit(fee: bigint): { miner: bigint; treasury: bigint } {
  if (fee < LVR_MINIMUM_FEE_PLACEHOLDER) {
    throw new ChainError(
      `a version-2 fee of ${formatAmount(fee)} LVR is below the ` +
        `${formatAmount(LVR_MINIMUM_FEE_PLACEHOLDER)} LVR minimum`,
      "fee_below_minimum",
    );
  }
  const treasury = (fee * BigInt(LVR_TREASURY_BPS_PLACEHOLDER)) / BPS_SCALE;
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
    minimumFee: LVR_MINIMUM_FEE_PLACEHOLDER,
    minerBps: LVR_MINER_BPS_PLACEHOLDER,
    treasuryBps: LVR_TREASURY_BPS_PLACEHOLDER,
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
      minimumFee: LVR_MINIMUM_FEE_PLACEHOLDER.toString(),
      minerBps: LVR_MINER_BPS_PLACEHOLDER,
      treasuryBps: LVR_TREASURY_BPS_PLACEHOLDER,
      treasury,
    }),
  );
}
