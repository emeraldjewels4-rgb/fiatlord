import test from 'node:test';
import assert from 'node:assert/strict';
import { assessAudTradeFee } from '../src/aud-trade-fee.ts';
import { applySpreadUnits } from '../src/fiat.ts';

test('AUD assessments use the confirmed rates and conserve the split', () => {
  const normal = assessAudTradeFee('eth', 100000000n);
  const btc = assessAudTradeFee('BTC', 100000000n);
  assert.equal(normal.totalCents, '699991');
  assert.equal(btc.totalCents, '699991');
  assert.equal(normal.loveriverCents, '349995');
  assert.equal(btc.loveriverCents, '349995');
  assert.equal(btc.bitcoinCents, '349996');
  for (const fee of [normal, btc]) {
    assert.equal(BigInt(fee.loveriverCents) + BigInt(fee.bitcoinCents), BigInt(fee.totalCents));
    assert.equal(fee.status, 'assessed-not-collected');
  }
});
test('tiny, large and invalid assessments have explicit rounding and no size clamp', () => {
  assert.equal(assessAudTradeFee('nightowl', 1n).totalCents, '0');
  const large = 10n ** 40n;
  assert.equal(assessAudTradeFee('nightowl', large).totalCents, (large * 699991n / 100000000n).toString());
  assert.throws(() => assessAudTradeFee('nightowl', -1n), RangeError);
  assert.equal(applySpreadUnits(10000n, 50), 9950n);
  assert.throws(() => applySpreadUnits(10000n, 20000), RangeError);
});
