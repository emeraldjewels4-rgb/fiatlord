/** Application fee assessment, not a network fee or proof of settlement. */
export interface AudTradeFee {
  status: 'assessed-not-collected';
  currency: 'AUD';
  basis: 'input-market-value';
  rateBps: '316.66';
  tradeCents: string;
  totalCents: string;
  nightowlCents: string;
  loveriverCents: string;
  rounding: 'floor-total-cents; odd-cent-to-loveriver';
}

export function assessAudTradeFee(_asset: string, tradeCents: bigint): AudTradeFee {
  if (tradeCents < 0n) throw new RangeError('AUD trade cents must be non-negative');
  // Four decimal places of basis points, using integer arithmetic throughout.
  const numerator = 3166600n;
  const total = tradeCents * numerator / 100000000n;
  const nightowl = total / 2n;
  return {
    status: 'assessed-not-collected', currency: 'AUD', basis: 'input-market-value',
    rateBps: '316.66', tradeCents: tradeCents.toString(),
    totalCents: total.toString(), nightowlCents: nightowl.toString(),
    loveriverCents: (total - nightowl).toString(),
    rounding: 'floor-total-cents; odd-cent-to-loveriver',
  };
}
