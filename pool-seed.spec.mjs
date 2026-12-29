import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const root = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.join(root, 'build/web');
const indexHtml = await readFile(path.join(webRoot, 'index.html'), 'utf8');
const assetUrls = [...indexHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(
  (match) => match[1],
);
const assets = new Map(
  await Promise.all(
    assetUrls.map(async (url) => [url, await readFile(path.join(webRoot, url.slice(1)), 'utf8')]),
  ),
);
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

/**
 * Install an EIP-1193 wallet mock in the page. It implements only the calls the
 * dashboard makes, plus the three Polygon card reads that the tests switch
 * between failing and succeeding.
 */
async function installWallet(page, options) {
  await page.addInitScript(
    ({ wallet, market, audToken }) => {
      try {
        localStorage.clear();
      } catch {
        // The page handles blocked storage too.
      }

      const listeners = new Map();
      const emit = (event, ...args) => {
        for (const listener of listeners.get(event) ?? []) listener(...args);
      };
      const state = {
        account: wallet.account,
        chainId: wallet.chainId,
        owner: wallet.owner,
        deskAud: BigInt(wallet.deskAud),
        audBalance: BigInt(wallet.audBalance),
        allowance: BigInt(wallet.allowance),
        fail: { ...wallet.fail },
        txs: [],
        receipts: {},
        switchCalls: [],
      };
      const marketHex = market.toLowerCase();
      const audHex = audToken.toLowerCase();
      const SELECTOR = {
        owner: '0x8da5cb5b',
        deskAud: '0x56f564eb',
        balanceOf: '0x70a08231',
        allowance: '0xdd62ed3e',
        approve: '0x095ea7b3',
      };
      const word = (value) => `0x${BigInt(value).toString(16).padStart(64, '0')}`;
      const abiAddress = (data, index) =>
        `0x${data.slice(10 + index * 64 + 24, 10 + (index + 1) * 64)}`;
      const hash = (n) => `0x${n.toString(16).padStart(64, 'a')}`;
      const blockHash = `0x${'1'.repeat(64)}`;
      const block = {
        number: '0x1',
        hash: blockHash,
        parentHash: `0x${'0'.repeat(64)}`,
        nonce: '0x0000000000000000',
        sha3Uncles: `0x${'0'.repeat(64)}`,
        logsBloom: `0x${'0'.repeat(512)}`,
        transactionsRoot: `0x${'0'.repeat(64)}`,
        stateRoot: `0x${'0'.repeat(64)}`,
        receiptsRoot: `0x${'0'.repeat(64)}`,
        miner: `0x${'0'.repeat(40)}`,
        difficulty: '0x0',
        totalDifficulty: '0x0',
        extraData: '0x',
        size: '0x0',
        gasLimit: '0x1c9c380',
        gasUsed: '0x0',
        timestamp: '0x1',
        transactions: [],
        uncles: [],
        baseFeePerGas: '0x3b9aca00',
      };
      let txNonce = 0;

      function receipt(txHash, tx) {
        return {
          transactionHash: txHash,
          transactionIndex: '0x0',
          blockHash,
          blockNumber: '0x1',
          from: tx.from,
          to: tx.to,
          cumulativeGasUsed: '0x5208',
          gasUsed: '0x5208',
          contractAddress: null,
          logs: [],
          logsBloom: `0x${'0'.repeat(512)}`,
          status: '0x1',
          effectiveGasPrice: '0x1',
          type: '0x0',
        };
      }

      async function request({ method, params = [] }) {
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') {
          return state.account === null ? [] : [state.account];
        }
        if (method === 'eth_chainId') return state.chainId;
        if (method === 'net_version') return String(Number(state.chainId));
        if (method === 'eth_getBalance') return '0xde0b6b3a7640000';
        if (method === 'eth_call') {
          const tx = params[0] ?? {};
          const to = String(tx.to ?? '').toLowerCase();
          const data = String(tx.data ?? tx.input ?? '').toLowerCase();
          const selector = data.slice(0, 10);
          if (to === marketHex && selector === SELECTOR.owner) {
            if (state.fail.owner) throw { code: -32000, message: 'owner read failed' };
            return `0x${state.owner.slice(2).toLowerCase().padStart(64, '0')}`;
          }
          if (to === marketHex && selector === SELECTOR.deskAud) {
            if (state.fail.deskAud) throw { code: -32000, message: 'deskAud read failed' };
            return word(state.deskAud);
          }
          if (to === audHex && selector === SELECTOR.balanceOf) {
            if (state.account === null || abiAddress(data, 0) !== state.account.toLowerCase()) {
              throw { code: -32602, message: 'balanceOf account mismatch' };
            }
            if (state.fail.balanceOf) throw { code: -32000, message: 'balance read failed' };
            return word(state.audBalance);
          }
          if (to === audHex && selector === SELECTOR.allowance) {
            if (
              state.account === null ||
              abiAddress(data, 0) !== state.account.toLowerCase() ||
              abiAddress(data, 1) !== marketHex
            ) {
              throw { code: -32602, message: 'allowance arguments mismatch' };
            }
            return word(state.allowance);
          }
          return `0x${'0'.repeat(64)}`;
        }
        if (method === 'eth_sendTransaction') {
          const tx = params[0] ?? {};
          const txData = String(tx.data ?? '').toLowerCase();
          const to = String(tx.to ?? '').toLowerCase();
          if (to === audHex && txData.startsWith(SELECTOR.approve)) {
            if (abiAddress(txData, 0) !== marketHex) {
              throw { code: -32602, message: 'approve spender mismatch' };
            }
            state.allowance = BigInt(`0x${txData.slice(10 + 64, 10 + 128)}`);
          }
          const txHash = hash(++txNonce);
          state.txs.push({ from: tx.from, to: tx.to, data: tx.data, value: tx.value });
          state.receipts[txHash] = receipt(txHash, tx);
          return txHash;
        }
        if (method === 'eth_getTransactionReceipt') return state.receipts[params[0]] ?? null;
        if (method === 'eth_getTransactionByHash') return null;
        if (method === 'eth_getBlockByNumber' || method === 'eth_getBlockByHash') return block;
        if (method === 'eth_blockNumber') return '0x1';
        if (method === 'eth_getTransactionCount') return '0x0';
        if (method === 'eth_estimateGas') return '0x5208';
        if (method === 'eth_gasPrice') return '0x1';
        if (method === 'eth_maxPriorityFeePerGas') return '0x1';
        if (method === 'eth_feeHistory') {
          return {
            oldestBlock: '0x1',
            baseFeePerGas: ['0x3b9aca00', '0x3b9aca00'],
            gasUsedRatio: [0],
            reward: [['0x1']],
          };
        }
        if (method === 'wallet_addEthereumChain') return null;
        if (method === 'wallet_switchEthereumChain') {
          const chainId = params[0].chainId;
          state.switchCalls.push(chainId);
          state.chainId = chainId;
          emit('chainChanged', chainId);
          return null;
        }
        throw { code: -32601, message: `unsupported wallet method ${method}` };
      }

      const provider = {
        request,
        isMetaMask: true,
        on(event, listener) {
          const list = listeners.get(event) ?? [];
          list.push(listener);
          listeners.set(event, list);
          return provider;
        },
        removeListener(event, listener) {
          listeners.set(
            event,
            (listeners.get(event) ?? []).filter((item) => item !== listener),
          );
        },
      };
      window.ethereum = provider;
      window.__mockWallet = {
        state,
        setReadFailure(read, failing) {
          state.fail[read] = failing;
        },
        setAccount(next) {
          state.account = next;
          emit('accountsChanged', next === null ? [] : [next]);
        },
      };
    },
    {
      wallet: options,
      market: POLYGON_MARKET,
      audToken: POLYGON_AUD,
    },
  );
}

/**
 * Serve the real patched dashboard from memory. External RPCs fail fast, so
 * the Polygon public-RPC fallback cannot leak network traffic into the test.
 */
async function openPool(page, walletOptions = {}) {
  const wallet = {
    account: OWNER,
    chainId: '0x89',
    owner: OWNER,
    deskAud: '5000000000000000000000',
    audBalance: '2500000000000000000000',
    allowance: '0',
    fail: { owner: false, deskAud: false, balanceOf: false },
    ...walletOptions,
    fail: {
      owner: false,
      deskAud: false,
      balanceOf: false,
      ...(walletOptions.fail ?? {}),
    },
  };
  await installWallet(page, wallet);
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      if (request.method() === 'POST') {
        let id = 1;
        try {
          id = JSON.parse(request.postData() ?? '{}').id ?? 1;
        } catch {
          // Keep the default id for malformed bodies.
        }
        return route.fulfill({
          status: 200,
          headers: {
            'access-control-allow-origin': '*',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: 'not mocked' },
          }),
        });
      }
      return route.fulfill({ status: 204, body: '' });
    }
    if (url.pathname === '/') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: indexHtml });
    }
    const asset = assets.get(url.pathname);
    if (asset !== undefined) {
      return route.fulfill({
        status: 200,
        contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
        body: asset,
      });
    }
    if (url.pathname === '/ads.html' || url.pathname === '/ads.js') {
      return route.fulfill({ status: 200, contentType: 'text/plain', body: '' });
    }
    if (url.pathname === '/api/coinspot/prices') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          prices: { btc: { last: 100000 }, eth: { last: 4000 } },
        }),
      });
    }
    return route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'not part of this browser test' }),
    });
  });

  await page.goto(`${origin}/`);
  await page.getByRole('tab', { name: 'Pool' }).click();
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
