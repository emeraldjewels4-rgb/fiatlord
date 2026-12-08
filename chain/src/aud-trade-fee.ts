/** Application fee assessment, not a network fee or proof of settlement. */
export interface AudTradeFee {
  status: 'assessed-not-collected';
  currency: 'AUD';
  basis: 'input-market-value';
  rateBps: '69.6666' | '34.8333';
  tradeCents: string;
  totalCents: string;
  loveriverCents: string;
  bitcoinCents: string;
  rounding: 'floor-total-cents; odd-cent-to-bitcoin';
}

export function assessAudTradeFee(asset: string, tradeCents: bigint): AudTradeFee {
  if (tradeCents < 0n) throw new RangeError('AUD trade cents must be non-negative');
  const bitcoin = asset.trim().toLowerCase() === 'btc';
  // Four decimal places of basis points, using integer arithmetic throughout.
  const numerator = bitcoin ? 348333n : 696666n;
  const total = tradeCents * numerator / 100000000n;
  const loveriver = total / 2n;
  return {
    status: 'assessed-not-collected', currency: 'AUD', basis: 'input-market-value',
    rateBps: bitcoin ? '34.8333' : '69.6666', tradeCents: tradeCents.toString(),
    totalCents: total.toString(), loveriverCents: loveriver.toString(),
    bitcoinCents: (total - loveriver).toString(),
    rounding: 'floor-total-cents; odd-cent-to-bitcoin',
  };
}
