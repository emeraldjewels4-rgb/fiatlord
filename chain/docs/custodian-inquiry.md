# Custodian inquiry and onboarding pack: NIGHTOWL, EMBR and TIDE

**Status:** sent on 2026-12-30 after owner approval. Section 6 records the
approved details, the official recipient addresses and the Gmail message IDs.

This file covers all three native Loveriver coins:

- **NIGHTOWL** on Loveriver Entangle (`loveriver-entangle-1`)
- **Ember (EMBR)** on Loveriver Ember (`loveriver-ember-1`)
- **Tide (TIDE)** on Loveriver Tide (`loveriver-tide-1`)

The same custodial wrapped-token route is proposed for all three:
**Wrapped.com (Tokensoft) with Anchorage Digital** holding the native reserve,
or **Hex Trust** as the fallback. **BitGo Mint** can be asked for a quote, but
its custom-chain work is not the first choice.

This is an inquiry and preparation pack. No custodian has agreed to support any
Loveriver chain. No trustless bridge, wrapped token, listing or market exists
today. The inquiry asks one custodian to hold the native reserve for all three
coins, with a separate reserve account, contract and ledger for each coin.

## 1. Live asset and chain facts

Use these facts for custodian review. They come from the live chain APIs and
the launch records, checked on 2026-12-30. The live chains are the source of
truth.

| Item | NIGHTOWL | EMBR | TIDE |
| --- | --- | --- | --- |
| Chain ID | `loveriver-entangle-1` | `loveriver-ember-1` | `loveriver-tide-1` |
| Native coin | NIGHTOWL | Ember (EMBR) | Tide (TIDE) |
| Decimals | 8 | 8 | 8 |
| Supply cap | No cap | 21,000,000 EMBR | 21,000,000 TIDE |
| Genesis allocation | 99,989,999,900,010 NIGHTOWL to 9,999 wallets | 1,000,000 EMBR: 950,000 treasury, 50,000 deployment | 1,000,000 TIDE: 950,000 treasury, 50,000 deployment |
| Mining reward | 1 NIGHTOWL per block, no halving | 1 EMBR per block, halves every 10,000,000 blocks; 20,000,000 EMBR mining allocation | 1 TIDE per block, halves every 10,000,000 blocks; 20,000,000 TIDE mining allocation |
| Block time | About 15 seconds | About 15 seconds | About 15 seconds |
| Consensus | Proof of work | Proof of work | Proof of work |
| Launch time | 2026-12-12 12:00 UTC | 2026-12-29 08:00 UTC | 2026-12-29 08:00 UTC |
| Genesis hash | `0000014a08bee4bd20aaf5cfe7691ad8318418e5ea2a7d63fa0e5ac32c020ce7` | `00363c77d5cc400d254fbc02f0efddda0c27aaf8b57b8332578f52400eec032c` | `0028fa617ee3a06c2bcbbef43263a417a275b1f0637181ead02eeddb4a50b271` |
| Transfer fee | 0.001 NIGHTOWL network fee plus 0.66 NIGHTOWL surcharge before block 172,800; at least 0.66 NIGHTOWL from block 172,800 | Minimum 0.66 EMBR from block 1, paid to the EMBR fee wallet | Minimum 0.66 TIDE from block 1, paid to the TIDE fee wallet |
| Smart contracts | No smart-contract VM | No smart-contract VM; EVM off | No smart-contract VM; EVM off |
| Reserved EVM chain ID | `7712` | `7713` | `7714` |
| Address format | `fl...`; EVM form uses the same 20-byte body | `fl...` | `fl...` |
| Explorer | https://loveriver.93-127-143-110.sslip.io/explorer/ | https://loveriver.93-127-143-110.sslip.io/ember/ | https://loveriver.93-127-143-110.sslip.io/tide/ |
| Status API | https://loveriver.93-127-143-110.sslip.io/api/status | https://loveriver.93-127-143-110.sslip.io/ember/api/status | https://loveriver.93-127-143-110.sslip.io/tide/api/status |
| Live supply at check | About 99,989,999,921,183 NIGHTOWL | About 1,004,290 EMBR | About 1,004,358 TIDE |
| Public P2P seed | `93.127.143.110:20100` | `93.127.143.110:20110` | `93.127.143.110:20120` |
| Node API port on loopback | 8545 | 8555 | 8565 |

### Ember and Tide repo config

The live Ember and Tide chains use the launch configs recorded in
[`../records/ember-tide-launch-20261229.json`](../records/ember-tide-launch-20261229.json):
21,000,000 cap, 1,000,000 genesis allocation, and 20,000,000 mining allocation.

`chain/ember.config.json` and `chain/tide.config.json` now match those live
launch configs: same genesis hashes, 21,000,000 cap, 1,000,000 genesis
allocation, and 20,000,000 mining allocation. There is one supply rule for the
live chains and the repo configs.

### Separate assets that are not native coins

- The current **ERC-20 NIGHTOWL** is a separate 18-decimal token with a fixed
  1,000,000,000 supply. It has no reserve, backing or redemption. It is not
  native NIGHTOWL and must not be described as wrapped NIGHTOWL.
- The existing `AssetToken` build and `contracts/launch-quickswap.cjs` are not
  bridge tokens. The wrapped tokens must be new contracts, audited separately.
- There is no wNIGHTOWL, wEMBR or wTIDE token yet. No wrapped token or
  trustless bridge exists for any Loveriver chain.

## 2. What we are asking custodians to support

| Native asset | Proposed wrapped token | Decimals | Initial target chain |
| --- | --- | --- | --- |
| NIGHTOWL | `wNIGHTOWL` | 18 | Polygon, then Base, Arbitrum One, Ethereum |
| EMBR | `wEMBR` | 18 | Polygon, then Base, Arbitrum One, Ethereum |
| TIDE | `wTIDE` | 18 | Polygon, then Base, Arbitrum One, Ethereum |

Conversion rule for each asset: **1 wrapped coin = 1 native coin** in whole
coins. In base units, `1e18` wrapped units equal `1e8` native units.

Ask one custodian to onboard all three native coins. We are open to the order
the custodian prefers. We propose NIGHTOWL first because it has the longest live
history, then EMBR, then TIDE. Each coin needs its own reserve account,
mint/burn ledger, wrapped token contract, audits, and public reconciliation
report. A yes for one coin does not cover another.

### Proposed control model

- The custodian holds native NIGHTOWL, EMBR or TIDE 1:1 in segregated custody.
- A separate wrapping operator may mint and burn the matching wrapped ERC-20.
- No public mint. No hidden owner mint. No mint without matching native reserve.
- Admin controls use a named multisig, for example a 5-of-9 Safe{Wallet}, with
  a timelock. The wrapping operator role is separate from the admin multisig.
- Daily reserve check: wrapped supply equals native custody minus pending
  redemptions. Publish the ledger and periodic independent attestations.
- Per-transaction and daily limits start small and rise after live
  reconciliation passes.
- The public terms must state that this is a custodial wrapped token, not a
  trustless bridge. The custodian and operator can freeze or lose reserves.

## 3. Questions for each custodian

1. Do you still onboard new wrapped layer-1 assets?
2. Can you custody native NIGHTOWL on Loveriver Entangle, native EMBR on
   Loveriver Ember, and native TIDE on Loveriver Tide? Which asset can you
   support first, and which Loveriver chains can you support for deposits and
   withdrawals?
3. Can Tokensoft or your wrapping service monitor custody and mint/burn new
   18-decimal wNIGHTOWL, wEMBR and wTIDE ERC-20 tokens on Polygon, Base,
   Arbitrum One and Ethereum without a smart-contract VM on Loveriver?
4. What onboarding checks and documents do you need? Include entity and
   beneficial-owner KYC/KYB, AML and sanctions policy, chain and node review,
   confirmation and reorg policy, wallet/SDK requirements, smart-contract audit
   requirements, reserve reporting, attestation frequency, insurance or
   insolvency terms, and minimum scale or fee requirements.
5. What legal opinion or license is needed for each target market? Which
   jurisdictions do you restrict?
6. What are the next steps, expected timeline, and what blockers would stop
   onboarding?

## 4. Readiness and gaps

### What is ready now

- Live public chains, explorer pages and status APIs for all three coins.
- Fixed genesis hashes, chain IDs, supply rules, fee rules and launch records.
- Node source, CLI wallet, RPC API, backup and restore jobs, and monitoring.
- Disclosure that the chains are experimental and unaudited.
- Custodial wrapped-token and listing plans for NIGHTOWL and for EMBR/TIDE.
- Custodial wrapped-token design and reserve/reconciliation model.

### What is still missing before a custodian can accept

These are real blockers. Do not claim they are complete.

- **Legal entity and KYB:** registered legal entity, jurisdiction, website,
  beneficial owners, ownership chart, registered address, and corporate
  documents are not in this repo.
- **Legal and compliance:** no legal opinion, AML program, sanctions screening
  policy, or restricted-market analysis yet.
- **Independent infrastructure:** each chain currently has a seed and follower
  on the same VPS. Gate 1 needs at least two independent RPC nodes and one
  independent indexer per chain.
- **Chain review:** no independent chain audit, no completed reorg and
  duplicate-deposit test on a public test chain, and no published stagenet
  instructions yet.
- **Wrapped contracts:** wNIGHTOWL, wEMBR and wTIDE do not exist. Each needs a
  dedicated contract, two independent audits, verified source code, multisig
  setup, pause/limits, and a bug bounty.
- **Reserve operations:** no custodian agreement, reserve account, independent
  attestation provider, reconciliation report, or incident plan yet.
- **Market evidence:** there is no live market, DEX pool, exchange listing or
  meaningful trading volume for any of the three native coins.

A short written answer from the custodian on whether these gaps are acceptable,
and which ones must close before onboarding, is the purpose of this inquiry.

## 5. Email drafts

### Inquiry A: Wrapped.com and Tokensoft with Anchorage Digital

**To:** Wrapped.com / Tokensoft business development `<sales@wrapped.com>` and Anchorage Digital `<contact@anchorage.com>`
**Subject:** Custody and wrapping inquiry: native NIGHTOWL, EMBR and TIDE on Loveriver chains

Hello Tokensoft and Wrapped.com team,

We operate three proof-of-work Loveriver chains and want to explore 1:1
custodial wrapped ERC-20 tokens on EVM chains, with a regulated custodian
holding the native reserve. We are asking whether Wrapped.com and Anchorage
Digital can support these assets and networks.

Native assets and chains:
- NIGHTOWL on `loveriver-entangle-1`, 8 decimals, uncapped supply, live since
  12 December 2026. Explorer: https://loveriver.93-127-143-110.sslip.io/explorer/
- EMBR on `loveriver-ember-1`, 8 decimals, 21,000,000 cap, live since
  29 December 2026. Explorer: https://loveriver.93-127-143-110.sslip.io/ember/
- TIDE on `loveriver-tide-1`, 8 decimals, 21,000,000 cap, live since
  29 December 2026. Explorer: https://loveriver.93-127-143-110.sslip.io/tide/

Shared facts:
- Proof of work, about 15-second blocks, no smart-contract VM on any chain.
- The chains support plain native transfers only. EVM contract calls are off.
- Proposed wrapped tokens: wNIGHTOWL, wEMBR and wTIDE, each an 18-decimal
  ERC-20 on Polygon, Base, Arbitrum One and Ethereum, 1:1 backed in whole coins.
- A separate fixed-supply ERC-20 NIGHTOWL exists. It is not native NIGHTOWL and
  is not the proposed wrapped token.
- No wrapped token or trustless bridge exists today, and no custodian has
  agreed to support Loveriver.

Questions:
1. Do you still onboard new wrapped layer-1 assets?
2. Can Anchorage Digital custody native NIGHTOWL, EMBR and TIDE on the matching
   Loveriver chains? Which asset and chain can you support first?
3. Can Tokensoft monitor custody and mint/burn new 18-decimal wNIGHTOWL, wEMBR
   and wTIDE ERC-20s without a smart-contract VM on Loveriver?
4. What onboarding documents do you need for KYB/KYC, beneficial owners, AML
   and sanctions, chain and node review, confirmation policy, wallet/SDK,
   contract audits, reserve reporting, limits and fees?
5. What are the next steps and expected timeline?

We understand Loveriver is new and experimental. We are not assuming
acceptance. A short written list of blockers would help us decide whether to
continue.

Regards,
Aaron Gaughan
Individual project owner (no company registration)
Jurisdiction and address: Tasmania, Australia; 4 Drew Street, East Devonport, Tasmania, Australia
Beneficial owner: Aaron Gaughan
Website: none yet
Reply address: emeraldjewels4@gmail.com
Project: https://github.com/emeraldjewels4-rgb/fiatlord

### Inquiry B: Hex Trust

**To:** Hex Trust `<clients@hextrust.com>`
**Subject:** Native NIGHTOWL, EMBR and TIDE custody and canonical wrapping inquiry

Hello Hex Trust team,

We operate three proof-of-work Loveriver chains and are reviewing custodial
wrapping options for new 18-decimal ERC-20 tokens: wNIGHTOWL, wEMBR and wTIDE.
We are asking whether Hex Trust can custody the native coins and support the
Loveriver networks for deposits and withdrawals.

Native assets and chains:
- NIGHTOWL on `loveriver-entangle-1`, 8 decimals, uncapped supply, live since
  12 December 2026.
- EMBR on `loveriver-ember-1`, 8 decimals, 21,000,000 cap, live since
  29 December 2026.
- TIDE on `loveriver-tide-1`, 8 decimals, 21,000,000 cap, live since
  29 December 2026.

Shared facts:
- Proof of work, about 15-second blocks, no smart-contract VM on any chain.
- Plain native transfers only. EVM contract calls are off.
- Proposed wrapped tokens are separate 18-decimal ERC-20s, each backed 1:1 by
  its native coin in custody.
- No wrapped token or trustless bridge exists today, and no custodian has
  agreed to support Loveriver.

Questions:
1. Can Hex Trust add Loveriver Entangle, Loveriver Ember and Loveriver Tide and
   custody native NIGHTOWL, EMBR and TIDE? Which asset can you support first?
2. Does your Canonical Token Wrapping service support a new native coin on a
   chain without smart contracts? If yes, who operates each wrapped ERC-20 and
   the mint/burn process?
3. What onboarding checks and documents do you need for KYB/KYC, beneficial
   owners, AML and sanctions, chain and node review, confirmation policy,
   wallet/SDK, contract audits, reserve reporting, limits and fees?
4. Can you support Polygon, Base, Arbitrum One and Ethereum, or only a subset
   at first?
5. What are the next steps and expected timeline?

We understand Loveriver is new and experimental. We are not assuming
acceptance. A short written list of blockers would help us decide whether to
continue.

Regards,
Aaron Gaughan
Individual project owner (no company registration)
Jurisdiction and address: Tasmania, Australia; 4 Drew Street, East Devonport, Tasmania, Australia
Beneficial owner: Aaron Gaughan
Website: none yet
Reply address: emeraldjewels4@gmail.com
Project: https://github.com/emeraldjewels4-rgb/fiatlord

### Inquiry C: BitGo Mint quote (optional)

**To:** BitGo `<support@bitgo.com>`
**Subject:** BitGo Mint quote for native NIGHTOWL, EMBR and TIDE on Loveriver chains

Hello BitGo team,

We operate three custom proof-of-work Loveriver chains and want a written quote
for 1:1 backed wrapped tokens: wNIGHTOWL, wEMBR and wTIDE, each an 18-decimal
ERC-20 on EVM chains. We understand custom native blockchains need extra
engineering work.

Native assets: NIGHTOWL on `loveriver-entangle-1` (8 decimals, uncapped),
EMBR on `loveriver-ember-1` (8 decimals, 21,000,000 cap), and TIDE on
`loveriver-tide-1` (8 decimals, 21,000,000 cap). All three use proof of work,
about 15-second blocks, and plain native transfers only. None has a
smart-contract VM.

Questions:
1. Can BitGo custody native NIGHTOWL, EMBR and TIDE on the Loveriver chains?
2. Can BitGo Mint issue and redeem 1:1 backed wNIGHTOWL, wEMBR and wTIDE
   ERC-20 tokens on Polygon, Base, Arbitrum One and Ethereum?
3. What engineering work, audits, onboarding documents, limits and fees are
   required? What is the expected timeline?
4. Which asset and chain can you support first?

This is a request for a quote only. We are also asking other custodians and are
not assuming acceptance.

Regards,
Aaron Gaughan
Individual project owner (no company registration)
Jurisdiction and address: Tasmania, Australia; 4 Drew Street, East Devonport, Tasmania, Australia
Beneficial owner: Aaron Gaughan
Website: none yet
Reply address: emeraldjewels4@gmail.com
Project: https://github.com/emeraldjewels4-rgb/fiatlord

## 6. Approved details and send record

The project owner approved these details before sending. Do not add legal-entity
details beyond them.

- [x] Legal entity: no company registration; Aaron Gaughan is an individual
  project owner.
- [x] Registered jurisdiction and address: Tasmania, Australia; 4 Drew Street,
  East Devonport, Tasmania, Australia.
- [x] Website and official domain email: website none yet; no domain email.
  The reply address is emeraldjewels4@gmail.com.
- [x] Beneficial owner: Aaron Gaughan. There is no company ownership chart.
- [x] Approved contact name, role and reply address: Aaron Gaughan, individual
  project owner, emeraldjewels4@gmail.com.
- [x] Asset request: ask one custodian for all three native coins. Proposed
  order is NIGHTOWL first, then EMBR, then TIDE; the custodian may choose a
  different order.
- [x] Live facts in section 1 confirmed current on 2026-12-30.
- [x] Owner approval to send given. All three emails were sent on 2026-12-30
  from emeraldjewels4@gmail.com; Gmail shows each message in `SENT`.

### Sent emails

Timestamps are UTC. The message IDs are Gmail message IDs, not the RFC
Message-Id header.

| Inquiry | Official recipients | Sent (UTC) | Gmail message ID |
| --- | --- | --- | --- |
| Wrapped.com / Tokensoft and Anchorage Digital | `sales@wrapped.com`, `contact@anchorage.com` | 2026-12-30 09:20:50 | `1a2c64094c84cc52` |
| Hex Trust | `clients@hextrust.com` | 2026-12-30 09:20:51 | `1a2c6409444efa0d` |
| BitGo Mint quote | `support@bitgo.com` | 2026-12-30 09:20:51 | `1a2c6409524be396` |

## 7. Contacts

- Project contact: Aaron Gaughan, individual project owner
- Reply address: emeraldjewels4@gmail.com
- Jurisdiction and address: Tasmania, Australia; 4 Drew Street, East Devonport,
  Tasmania, Australia
- Beneficial owner: Aaron Gaughan
- Legal contact: Aaron Gaughan, emeraldjewels4@gmail.com
- Website: none yet
- Project: https://github.com/emeraldjewels4-rgb/fiatlord

## Sources

- NIGHTOWL wrapped-token plan: [`bridge-and-listing-plan.md`](bridge-and-listing-plan.md)
- Ember and Tide wrapped-token plan: [`ember-tide-bridge-and-listing-plan.md`](ember-tide-bridge-and-listing-plan.md)
- Live launch record: [`../records/ember-tide-launch-20261229.md`](../records/ember-tide-launch-20261229.md)
- Ember and Tide launch spec: [`ember-tide-launch-spec.md`](ember-tide-launch-spec.md)
- Wrapped.com model: <https://tokensoft.gitbook.io/wrapped-com>
- Tokensoft wrapped-asset architecture: <https://tokensoft.com/blog/tokenization-platform.html>
- Anchorage and Tokensoft wrapped Filecoin: <https://www.anchorage.com/press-room/anchorage-and-tokensoft-bring-wrapped-filecoin-wfil-to-ethereum>
- Hex Trust token wrapping: <https://hextrust.com/services/token-wrapping>
- BitGo Mint overview: <https://developers.bitgo.com/docs/mint-tokens-overview>
