/** Application fee assessment, not a network fee or proof of settlement. */
export interface AudTradeFee {
  status: 'assessed-not-collected';
  currency: 'AUD';
  basis: 'input-market-value';
  rateBps: '69.9991';
  tradeCents: string;
  totalCents: string;
  loveriverCents: string;
  bitcoinCents: string;
  rounding: 'floor-total-cents; odd-cent-to-bitcoin';
}

export function assessAudTradeFee(_asset: string, tradeCents: bigint): AudTradeFee {
  if (tradeCents < 0n) throw new RangeError('AUD trade cents must be non-negative');
  // Four decimal places of basis points, using integer arithmetic throughout.
  const numerator = 699991n;
  const total = tradeCents * numerator / 100000000n;
  const loveriver = total / 2n;
  return {
    status: 'assessed-not-collected', currency: 'AUD', basis: 'input-market-value',
    rateBps: '69.9991', tradeCents: tradeCents.toString(),
    totalCents: total.toString(), loveriverCents: loveriver.toString(),
    bitcoinCents: (total - loveriver).toString(),
    rounding: 'floor-total-cents; odd-cent-to-bitcoin',
  };
}
