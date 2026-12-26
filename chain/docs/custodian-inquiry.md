# Draft inquiry: native NIGHTOWL custody and wrapping

Status: draft only. Do not send until the sender name, reply address and legal
contact are filled in.

## Shared chain facts

Include these facts in both inquiries.

- Asset: NIGHTOWL, the native coin of the Loveriver Entangle chain.
- Network: `loveriver-entangle-1`, proof-of-work, live since 12 December 2026.
- Native units: 8 decimals. 1 NIGHTOWL = 100,000,000 base units.
- Supply: uncapped. Mining adds 1 NIGHTOWL per block, with no halving.
- Block time: about 15 seconds.
- Smart contracts: none. The chain has no smart-contract virtual machine.
- Wallet connection: an EVM JSON-RPC endpoint exposes balances, blocks,
  receipts and plain NIGHTOWL transfers only. The wallet chain ID in the
  current docs is `7712`; confirm it is unused before publishing it.
- Addresses: `fl...` and `0x...` forms carry the same 20-byte body.
- Public explorer:
  `https://loveriver.93-127-143-110.sslip.io/explorer`
- Separate asset: the project also has a separate fixed-supply ERC-20 NIGHTOWL
  with no reserve or redemption. It is not the native coin. The proposed
  wrapped asset is a new 18-decimal ERC-20, `wNIGHTOWL`, backed 1:1 by native
  NIGHTOWL held in custody.
- Status: no bridge exists today. No custodian has agreed to support Loveriver.

## Inquiry 1: Wrapped.com / Tokensoft

Subject: Custody and wrapping inquiry: native NIGHTOWL on Loveriver Entangle

Hello Tokensoft and Wrapped.com team,

We are developing Loveriver Entangle and its native coin NIGHTOWL. We want to
explore a 1:1 wrapped ERC-20 on Polygon, Base, Arbitrum One and Ethereum, with
the native reserve held by a regulated custodian. We are asking whether
Wrapped.com and Anchorage Digital can support this asset and network.

Chain facts:
- Native coin: NIGHTOWL, 8 decimals, uncapped supply, about 15-second blocks.
- Network: `loveriver-entangle-1`, proof-of-work, live since 12 December 2026.
- No smart-contract VM. The chain supports plain native transfers only.
- Explorer: https://loveriver.93-127-143-110.sslip.io/explorer

Questions:
1. Do you still onboard new wrapped layer-1 assets, or has Wrapped.com moved
   away from that service?
2. Can Anchorage Digital custody native NIGHTOWL on Loveriver Entangle?
3. Can Tokensoft monitor custody and mint/burn a new 18-decimal `wNIGHTOWL`
   ERC-20 on EVM chains, without a smart-contract VM on Loveriver?
4. What onboarding checks and documents do you need? Please include entity and
   KYC/AML review, chain and node review, confirmation policy, wallet/SDK
   requirements, smart-contract audit requirements, reserve reporting and any
   minimum scale or fee requirements.
5. What are the next steps and expected timeline?

We understand that Loveriver is new and experimental. We are not assuming
acceptance. A short list of blockers would help us decide whether to continue.

Regards,
[Name]
[Role]
[Reply address]
Project: https://github.com/emeraldjewels4-rgb/fiatlord

## Inquiry 2: Hex Trust

Subject: Native NIGHTOWL custody and canonical wrapping inquiry

Hello Hex Trust team,

We are developing Loveriver Entangle and its native coin NIGHTOWL. We are
reviewing custodial wrapping options for a new 18-decimal `wNIGHTOWL` ERC-20
on EVM chains. We are asking whether Hex Trust can custody native NIGHTOWL and
support the Loveriver network for deposits and withdrawals.

Chain facts:
- Native coin: NIGHTOWL, 8 decimals, uncapped supply, about 15-second blocks.
- Network: `loveriver-entangle-1`, proof-of-work, live since 12 December 2026.
- No smart-contract VM. The chain supports plain native transfers only.
- Explorer: https://loveriver.93-127-143-110.sslip.io/explorer

Questions:
1. Can Hex Trust add Loveriver Entangle and custody native NIGHTOWL?
2. Does your Canonical Token Wrapping service support a new native coin on a
   chain without smart contracts? If yes, who operates the wrapped ERC-20 and
   the mint/burn process?
3. What onboarding checks and documents do you need? Please include entity and
   KYC/AML review, chain and node review, confirmation policy, wallet/SDK
   requirements, smart-contract audit requirements, reserve reporting and any
   minimum scale or fee requirements.
4. Can you support target chains Polygon, Base, Arbitrum One and Ethereum, or
   only a subset at first?
5. What are the next steps and expected timeline?

We understand that Loveriver is new and experimental. We are not assuming
acceptance. A short list of blockers would help us decide whether to continue.

Regards,
[Name]
[Role]
[Reply address]
Project: https://github.com/emeraldjewels4-rgb/fiatlord
