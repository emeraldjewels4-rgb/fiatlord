import { expect, test } from '@playwright/test';
import { openDashboard } from './dashboard-test-harness.mjs';

const origin = 'http://quote-gap.test';

const OWNER = '0x1111111111111111111111111111111111111111';
const BASE_CHAIN = '0x2105';
const BASE_MARKET = '0xf1121c592017a4e558a5700e52a6464cf8485351';
const BASE_AUD = '0x0aabe10fc7a359b87c4a1a2c27bf08744f0e234f';

// The ten shipped Base coins, in the dashboard's coin order. Seven have a
// CoinSpot AUD quote; BNB, DOT and AVAX do not.
const BASE_COINS = [
  {
    id: 'btc',
    symbol: 'BTC',
    address: '0x5dd1cbada3938c53d20a210bfea23722cec94e0d',
    feedPrice: 100000,
    deskPrice: '80000',
  },
  {
    id: 'eth',
    symbol: 'ETH',
    address: '0x2b9147af380d8b7431e428f76535326a0e4c1a6c',
    feedPrice: 3000,
    deskPrice: '2500',
  },
  {
    id: 'sol',
    symbol: 'SOL',
    address: '0x7529ae266e7af698e06b4424678527e655a40bac',
    feedPrice: 150,
    deskPrice: '100',
  },
  {
    id: 'bnb',
    symbol: 'BNB',
    address: '0x39ecb074731f5e6b73818bd6f3e0bf58be095661',
    feedPrice: null,
    deskPrice: '600',
  },
  {
    id: 'xrp',
    symbol: 'XRP',
    address: '0x25209b291f9be5dfe7c3b4c6f9dedaa4c1630588',
    feedPrice: 2,
    deskPrice: '1.5',
  },
  {
    id: 'ada',
    symbol: 'ADA',
    address: '0x81d81e9f03c3eec220c01f406fe68211b0468477',
    feedPrice: 1,
    deskPrice: '0.8',
  },
  {
    id: 'doge',
    symbol: 'DOGE',
    address: '0xc14817c8f2ca3e040cc25bd9927a31339be93fbe',
    feedPrice: 0.5,
    deskPrice: '0.4',
  },
  {
    id: 'dot',
    symbol: 'DOT',
    address: '0x115747df1c28979d23a5c57ca175537588454f1c',
    feedPrice: null,
    deskPrice: '7',
  },
  {
    id: 'avax',
    symbol: 'AVAX',
    address: '0x2c07f1651c0c0a54e68b60cd874bddcafa8f02fc',
    feedPrice: null,
    deskPrice: '40',
  },
  {
    id: 'ltc',
    symbol: 'LTC',
    address: '0xa8f0bfcbd64bb64e0b740f2fcfce8aabfdfbb13e',
    feedPrice: 100,
    deskPrice: '80',
  },
];

const feedPrices = Object.fromEntries(
  BASE_COINS.filter((coin) => coin.feedPrice !== null).map((coin) => [
    coin.id,
    { last: coin.feedPrice },
  ]),
);

function units(value) {
  const [whole, fraction = ''] = String(value).split('.');
  const digits = `${whole}${fraction.padEnd(18, '0')}`.replace(/^0+(?=\d)/, '');
  return BigInt(digits).toString();
}

const deskUnits = Object.fromEntries(
  BASE_COINS.map((coin) => [coin.address, units(coin.deskPrice)]),
);

// setDeskPrice(address,uint256) for the seven quoted coins, in coin order.
// The amount is the mocked CoinSpot AUD quote at 18 decimals.
const EXPECTED_REPRICE_CALLDATA = [
  '0x9c335b7a0000000000000000000000005dd1cbada3938c53d20a210bfea23722cec94e0d00000000000000000000000000000000000000000000152d02c7e14af6800000',
  '0x9c335b7a0000000000000000000000002b9147af380d8b7431e428f76535326a0e4c1a6c0000000000000000000000000000000000000000000000a2a15d09519be00000',
  '0x9c335b7a0000000000000000000000007529ae266e7af698e06b4424678527e655a40bac00000000000000000000000000000000000000000000000821ab0d4414980000',
  '0x9c335b7a00000000000000000000000025209b291f9be5dfe7c3b4c6f9dedaa4c16305880000000000000000000000000000000000000000000000001bc16d674ec80000',
  '0x9c335b7a00000000000000000000000081d81e9f03c3eec220c01f406fe68211b04684770000000000000000000000000000000000000000000000000de0b6b3a7640000',
  '0x9c335b7a000000000000000000000000c14817c8f2ca3e040cc25bd9927a31339be93fbe00000000000000000000000000000000000000000000000006f05b59d3b20000',
  '0x9c335b7a000000000000000000000000a8f0bfcbd64bb64e0b740f2fcfce8aabfdfbb13e0000000000000000000000000000000000000000000000056bc75e2d63100000',
];

/**
 * Serve the real patched dashboard with a seven-quote CoinSpot feed and the
 * Base wallet mock. Only the quote-gap reprice panel is exercised.
 */
async function openQuoteGap(page) {
  await openDashboard(page, {
    origin,
    market: BASE_MARKET,
    audToken: BASE_AUD,
    wallet: {
      account: OWNER,
      chainId: BASE_CHAIN,
      owner: OWNER,
      deskUnits,
      autoRepriceOff: true,
    },
    coinspotPrices: feedPrices,
  });
  const panel = page
    .getByRole('heading', { name: 'Desk prices vs the CoinSpot feed' })
    .locator(
      'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " rounded-xl ")][1]',
    );
  await expect(panel).toBeVisible();
  return { panel };
}

test('reprice panel skips coins without a CoinSpot AUD quote and sends seven wallet calls', async ({
  page,
}) => {
  const { panel } = await openQuoteGap(page);

  await expect(panel).toContainText(
    '7 of 10 shipped coins on this chain have a CoinSpot AUD quote.',
  );
  await expect(panel).toContainText(/No quote:\s*BNB, DOT, AVAX\s*— not repriced\./);
  await expect(panel).toContainText(
    '7 quoted desks are more than 0.5% from the feed — BTC A$100,000, ETH A$3,000, SOL A$150, XRP A$2, ADA A$1, DOGE A$0.5, LTC A$100',
  );
  await expect(panel).toContainText('Coins without a CoinSpot AUD quote are skipped.');

  const repriceButton = panel.getByRole('button', { name: 'Reprice 7 desks to the feed' });
  await expect(repriceButton).toBeEnabled();
  await repriceButton.click();

  const message =
    'Repriced 7 desks to the feed: BTC, ETH, SOL, XRP, ADA, DOGE, LTC. Skipped 3 shipped coins with no CoinSpot AUD quote: BNB, DOT, AVAX.';
  await expect(panel.getByRole('status')).toHaveText(message);

  // The refreshed desks are now at the feed, while the three unquoted desks
  // remain skipped and visible in the panel.
  await expect(panel).toContainText('All 7 quoted desks are within 0.5% of the feed.');
  await expect(panel).toContainText(/No quote:\s*BNB, DOT, AVAX\s*— not repriced\./);
  await expect(panel.getByRole('button', { name: 'Quoted desks are current' })).toBeDisabled();
  await expect(panel.getByRole('status')).toHaveText(message);

  const txs = await page.evaluate(() => window.__mockWallet.state.txs);
  expect(txs).toEqual(
    EXPECTED_REPRICE_CALLDATA.map((data) => ({
      from: OWNER,
      to: BASE_MARKET,
      data,
      value: null,
    })),
  );
});
