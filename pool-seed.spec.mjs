import { expect, test } from '@playwright/test';
import { openDashboard } from './dashboard-test-harness.mjs';

const origin = 'http://pool-seed.test';

const OWNER = '0x1111111111111111111111111111111111111111';
const NON_OWNER = '0x2222222222222222222222222222222222222222';
const POLYGON_MARKET = '0xD6456eaa804a9207c0F04ea1604c85026B87C191';
const POLYGON_AUD = '0xd42CAA627739Df6EFE827CbC210aDd9e376d661D';

// 1,234.56 AUD at 18 decimals. The last word is the zero coin amount.
const EXPECTED_APPROVAL_CALLDATA = [
  '0x095ea7b3',
  '000000000000000000000000d6456eaa804a9207c0f04ea1604c85026b87c191',
  '000000000000000000000000000000000000000000000042ecf6330552400000',
].join('');
const EXPECTED_SEED_CALLDATA = [
  '0xb0fd1506',
  '0000000000000000000000002a1bbf548c92a08500c6555f775cef9057b8dce5',
  '000000000000000000000000000000000000000000000042ecf6330552400000',
  '0000000000000000000000000000000000000000000000000000000000000000',
].join('');

const POOL_COINSPOT_PRICES = {
  btc: { last: 100000 },
  eth: { last: 4000 },
};

/**
 * Serve the real patched dashboard on the Pool tab with the Polygon wallet
 * mock. Default reads succeed; each test can make individual reads fail.
 */
async function openPool(page, walletOptions = {}) {
  const wallet = {
    account: OWNER,
    chainId: '0x89',
    owner: OWNER,
    deskAud: '5000000000000000000000',
    audBalance: '2500000000000000000000',
    allowance: '0',
    ...walletOptions,
    fail: {
      owner: false,
      deskAud: false,
      balanceOf: false,
      ...(walletOptions.fail ?? {}),
    },
  };
  await openDashboard(page, {
    origin,
    market: POLYGON_MARKET,
    audToken: POLYGON_AUD,
    wallet,
    coinspotPrices: POOL_COINSPOT_PRICES,
  });
  const card = page
    .getByRole('heading', { name: 'Seed Polygon with AUD' })
    .locator(
      'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " rounded-xl ")][1]',
    );
  await expect(card).toBeVisible();
  return { card };
}

test('Pool Polygon AUD card switches chain, retries reads, and gates by owner', async ({
  page,
}) => {
  const { card } = await openPool(page, {
    chainId: '0x2105',
    fail: { owner: true, deskAud: true, balanceOf: true },
  });

  await expect(
    card.getByText('Your wallet is on Base. Switch to Polygon to seed its desk.'),
  ).toBeVisible();
  await expect(card.locator('#polygon-seed-aud')).toHaveCount(0);

  await card.getByRole('button', { name: 'Switch to Polygon' }).click();
  await expect
    .poll(() => page.evaluate(() => window.__mockWallet.state.switchCalls))
    .toEqual(['0x89']);

  const ownerAlert = card.getByText(
    'Could not read the Polygon market owner. Check the Polygon RPC.',
  );
  await expect(ownerAlert).toBeVisible();
  await expect(card.getByText('Polygon float unavailable')).toBeVisible();
  await expect(card.locator('#polygon-seed-aud')).toHaveCount(0);

  // Retry the owner read alone; the AUD balance and float reads still fail.
  await page.evaluate(() => {
    window.__mockWallet.setReadFailure('owner', false);
  });
  await ownerAlert.locator('..').getByRole('button', { name: 'Retry' }).click();

  const balanceAlert = card.getByText(
    'Could not read your AUD balance on Polygon. Check the wallet connection.',
  );
  await expect(balanceAlert).toBeVisible();
  await expect(card.getByText('Polygon float unavailable')).toBeVisible();

  // Retry the AUD balance read; the form appears while the float is still down.
  await page.evaluate(() => {
    window.__mockWallet.setReadFailure('balanceOf', false);
  });
  await balanceAlert.locator('..').getByRole('button', { name: 'Retry' }).click();
  await expect(card.locator('#polygon-seed-aud')).toBeVisible();
  await expect(card.getByText('Your wallet holds A$2,500 AUD on Polygon.')).toBeVisible();
  await expect(card.getByText('Polygon float unavailable')).toBeVisible();

  // Retry the shared Polygon float read from the card header.
  await page.evaluate(() => {
    window.__mockWallet.setReadFailure('deskAud', false);
  });
  await card
    .getByText('Polygon float unavailable')
    .locator('..')
    .getByRole('button', { name: 'Retry' })
    .click();
  await expect(card.getByText('Polygon float A$5,000')).toBeVisible();
  await expect(card.locator('#polygon-seed-aud')).toBeVisible();

  // A connected non-owner cannot reach the seed form.
  await page.evaluate((account) => {
    window.__mockWallet.setAccount(account);
  }, NON_OWNER);
  await expect(card.getByText('Only the Polygon market owner can seed.')).toBeVisible();
  await expect(card).toContainText(
    'Owner 0x11111111…111111; connected 0x22222222…222222.',
  );
  await expect(card.locator('#polygon-seed-aud')).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Seed Polygon with AUD' })).toHaveCount(0);
  expect(await page.evaluate(() => window.__mockWallet.state.txs)).toEqual([]);
});

test('Pool Polygon AUD card approves AUD, then sends exact AUD-only seedDesk calldata', async ({
  page,
}) => {
  const { card } = await openPool(page);

  const input = card.locator('#polygon-seed-aud');
  await expect(input).toBeVisible();
  await expect(card.getByText('Polygon float A$5,000')).toBeVisible();
  await expect(card.getByText('Your wallet holds A$2,500 AUD on Polygon.')).toBeVisible();

  await input.fill('1234.56');
  const seedButton = card.getByRole('button', { name: 'Seed Polygon with AUD' });
  await expect(seedButton).toBeEnabled();
  await seedButton.click();

  await expect(card.getByRole('status')).toHaveText(
    'Seeded A$1,234.56 on Polygon. No coin was sent.',
  );
  await expect(input).toHaveValue('');
  await expect(card).toContainText('Approval: 0xaaaaaaaa…aaaaaaa1');
  await expect(card).toContainText('Seed: 0xaaaaaaaa…aaaaaaa2');

  const txs = await page.evaluate(() => window.__mockWallet.state.txs);
  expect(txs).toHaveLength(2);

  expect(txs[0].from.toLowerCase()).toBe(OWNER);
  expect(txs[0].to.toLowerCase()).toBe(POLYGON_AUD.toLowerCase());
  expect(txs[0].data).toBe(EXPECTED_APPROVAL_CALLDATA);

  // seedDesk(btc, audAmount, 0): the BTC desk entry receives 0 coin, and the
  // exact selector, address, and 18-decimal AUD amount are pinned here.
  expect(txs[1].from.toLowerCase()).toBe(OWNER);
  expect(txs[1].to.toLowerCase()).toBe(POLYGON_MARKET.toLowerCase());
  expect(txs[1].data).toBe(EXPECTED_SEED_CALLDATA);
});
