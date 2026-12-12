import test from 'node:test';
import assert from 'node:assert/strict';
import { assessAudTradeFee } from '../src/aud-trade-fee.ts';
import { applySpreadUnits } from '../src/fiat.ts';

test('AUD assessments use the confirmed rates and conserve the split', () => {
  const normal = assessAudTradeFee('eth', 100000000n);
  const btc = assessAudTradeFee('BTC', 100000000n);
  assert.equal(normal.rateBps, '316.66');
  assert.equal(normal.totalCents, '3166600');
  assert.equal(btc.totalCents, '3166600');
  assert.equal(normal.nightowlCents, '1583300');
  assert.equal(normal.loveriverCents, '1583300');
  assert.equal(btc.nightowlCents, '1583300');
  const odd = assessAudTradeFee('BTC', 95n);
  assert.equal(odd.totalCents, '3');
  assert.equal(odd.nightowlCents, '1');
  assert.equal(odd.loveriverCents, '2');
  for (const fee of [normal, btc, odd]) {
    assert.equal(BigInt(fee.nightowlCents) + BigInt(fee.loveriverCents), BigInt(fee.totalCents));
    assert.equal(fee.status, 'assessed-not-collected');
  }
});
test('tiny, large and invalid assessments have explicit rounding and no size clamp', () => {
  assert.equal(assessAudTradeFee('nightowl', 1n).totalCents, '0');
  const large = 10n ** 40n;
  assert.equal(assessAudTradeFee('nightowl', large).totalCents, (large * 3166600n / 100000000n).toString());
  assert.throws(() => assessAudTradeFee('nightowl', -1n), RangeError);
  assert.equal(applySpreadUnits(10000n, 50), 9950n);
  assert.throws(() => applySpreadUnits(10000n, 20000), RangeError);
});
