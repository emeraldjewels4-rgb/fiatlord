# RUNE etch plan — BUFFRUNE · part 6

Part 6 of 6: failure modes and what was and was not verified. Previous is [part 5](RUNE-etch-plan-BUFFRUNE-part5.md); back to [part 1](RUNE-etch-plan-BUFFRUNE.md).

## 7. Failure modes worth knowing

- **Etching disregarded (fee spent, no rune, no refund):** name still locked, name already etched, or the commitment is missing / malformed / not in a taproot input / younger than 6 confirmations. This is silent — not even a cenotaph.
- **Cenotaph:** a malformed runestone, or `SupplyOverflow` if premine + cap × amount overflows u128. Burns every rune in the transaction's inputs. The supply identity above is checked precisely to avoid this.
- **Divisibility > 38:** ignored, silently defaults to 0. Your etch still succeeds, just not as intended.
- **Front-running:** prevented by the commitment, but only if you broadcast the commit and wait properly. Etching twice on the same name wastes the second fee — the name is already taken.
- **Immutability:** nothing above can be changed after the reveal. No re-issuing, no adjusting supply, no fixing a typo in the name.

## 8. What I did and did not verify

**Verified:** the name unlock schedule against the protocol rules and the live height (977,971 on 28 Nov 2026); that `BUFFRUNE` — and the backups `BUFFRUNES` and `FREEBUFF` — appear nowhere in the indexed rune set; the current fee environment; the supply arithmetic; and the size model for both transactions. The name's own unlock block (926,303) is computed from the schedule — ord's `unlock_height` arithmetic, worked in §2a — not fetched from Ordiscan.

**Not verified by the authoritative source:** Ordiscan's own `status` and `unlock_block_height`. That endpoint is x402 pay-per-request and requires an authenticated header, which this session could not send, so it answered 402/403. Availability comes from UniSat's index; the unlock height is computed (§2a). One request closes both gaps: call `https://api.ordiscan.com/v1/rune-name/BUFFRUNE` with your Ordiscan key supplied by the environment variable `ORDISCAN_API_KEY` — never commit the key itself.

Expect `status: "AVAILABLE"`. If `unlock_block_height` differs from 926,303, §2a's transcription of ord's formula is what's wrong — the name is still free either way.

No mempool-level check for a competitor's pending commit on `BUFFRUNE` was possible, so a raced name would not have shown up. The vB figures are now counted byte by byte from the constructions in §4 and §5 rather than estimated from field sizes — but they remain hand computation, since no transaction was built or signed. A wallet's own estimate will differ by the variance listed in those sections.

**Verified since: the name-to-value encoding.** `BUFFRUNE` → `22,625,212,692` is no longer a reconstruction. Step 4 now reproduces it letter by letter from the encoding in ord's own `FromStr for Rune`, with a closed form and six published handbook values as independent checks; the byte string `14 59 91 44 05` then follows from ord's `Rune::commitment()` rule. That also caught an off-by-one in §2a's `ZZZZZZZZ` endpoint, now `217,180,147,157`. What remains unobserved is narrower than before: that a wallet's actual commit transaction carries that push. No real commit has been inspected, so step 4 keeps the structural check that does not depend on the bytes.

Nothing was signed, broadcast, or paid for. Rehearse on signet or testnet with `ord wallet etch` and a throwaway name (see the rehearsal runbook), then compare the on-chain commit/reveal vsize to 154 / 203 vB before any mainnet funds move. No in-repo signer is needed: ord is the reference implementation.
