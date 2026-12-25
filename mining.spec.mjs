import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const root = path.dirname(fileURLToPath(import.meta.url));
const miningHtml = await readFile(path.join(root, 'build/web/mining/index.html'), 'utf8');
const web9999Html = await readFile(path.join(root, 'build/web/web9999/index.html'), 'utf8');
const liveJs = await readFile(path.join(root, 'build/web/live.js'), 'utf8');
const origin = 'http://loveriver-entangle.test';

const COINS = {
  ok: true,
  stale: true,
  count: 3,
  coins: [
    {
      chain: 'bitcoin',
      name: 'Bitcoin',
      symbol: 'BTC',
      blocks: 900001,
      difficulty: 12345678901234,
      mempool: 4321,
      hashrate: 1.25e21,
      age_seconds: 172800,
      read_at: 1795680000,
      error: null,
    },
    {
      chain: 'monero',
      name: 'Monero',
      symbol: 'XMR',
      blocks: 3000001,
      difficulty: 745194721938,
      mempool: 24,
      hashrate: 6209956016,
      age_seconds: 172800,
      read_at: 1795680000,
      error: null,
    },
    {
      chain: 'ethereum',
      name: 'Ethereum',
      symbol: 'ETH',
      blocks: 26495801,
      difficulty: 0,
      mempool: 410,
      hashrate: 0,
      age_seconds: 172800,
      read_at: 1795680000,
      error: null,
    },
  ],
};

const STATUS = {
  ok: true,
  chain: { id: 137, name: 'Polygon', head: 98379000 },
  databases: [],
  index_lag_blocks: null,
};

function snapshot(coins, overrides = {}) {
  return {
    ok: true,
    revision: 'live-1',
    generatedAt: '2026-12-03T05:00:00.000Z',
    stale: false,
    errors: {},
    topics: { coins, status: STATUS },
    ...overrides,
  };
}

/**
 * Serve the real mining page from memory. The coins and status APIs are mocked
 * at the same same-origin paths the page calls, so Chromium exercises the page's
 * own fetch, JSON, table and live-event code without touching the network.
 */
async function openMining(page, options = {}) {
  const requests = [];
  const coins = options.coins ?? COINS;
  let liveRequests = 0;

  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.pathname);
    if (url.origin !== origin) return route.abort();

    if (url.pathname === '/mining/' || url.pathname === '/mining/index.html') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: miningHtml });
    }
    if (url.pathname === '/live.js') {
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: liveJs });
    }
    if (url.pathname === '/api/web9999/coins') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(coins),
      });
    }
    if (url.pathname === '/api/web9999/' || url.pathname === '/api/web9999') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(STATUS),
      });
    }
    if (url.pathname === '/live.php') {
      liveRequests += 1;
      if (liveRequests === 1 && options.live !== undefined) {
        // Give the initial fetch time to land before the live snapshot replaces it.
        await new Promise((resolve) => setTimeout(resolve, 200));
        return route.fulfill({
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
          },
          body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify(options.live)}\n\n`,
        });
      }
      return route.fulfill({ status: 204, body: '' });
    }
    return route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'not part of this browser test' }),
    });
  });

  await page.goto(`${origin}/mining/`);
  return { requests };
}

test('mining page renders real network telemetry, not market labels or a browser miner', async ({ page }) => {
  const { requests } = await openMining(page);

  await expect(page.getByRole('heading', { name: /Loveriver Entangle Mining/ })).toBeVisible();
  await expect(page.locator('#pow-count')).toHaveText('2');
  await expect(page.locator('#xmr-hashrate')).toHaveText('6.21 GH/s');
  await expect(page.locator('#feed')).toHaveText('stale · 2.0d');
  await expect(page.locator('#status')).toContainText('3 networks from /api/web9999/coins');
  await expect(page.locator('#local-miner')).toHaveText('not exposed');

  const rows = page.locator('#coins tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('Bitcoin');
  await expect(rows.nth(0)).toContainText('SHA-256d');
  await expect(rows.nth(0)).toContainText('900,001');
  await expect(rows.nth(0)).toContainText('12,345,678,901,234');
  await expect(rows.nth(0)).toContainText('1.25 ZH/s');
  await expect(rows.nth(0)).toContainText('4,321');
  await expect(rows.nth(0)).toContainText('2.0d');
  await expect(rows.nth(1)).toContainText('Monero');
  await expect(rows.nth(2)).toContainText('Ethereum');
  await expect(rows.nth(2)).toContainText('—');

  expect(requests).toContain('/api/web9999/coins');
  expect(requests).not.toContain('/api/markets');
  expect(requests).not.toContain('/api/hub');
  await expect(page.locator('#shards')).toHaveCount(0);
  await expect(page.locator('#lanes')).toHaveCount(0);
});

test('the coins SSE snapshot updates hashrate and freshness on the mining page', async ({ page }) => {
  const updated = {
    ...COINS,
    stale: false,
    coins: COINS.coins.map((coin) =>
      coin.symbol === 'XMR'
        ? { ...coin, hashrate: 2.5e12, age_seconds: 5 }
        : { ...coin, age_seconds: 5 },
    ),
  };

  await openMining(page, { live: snapshot(updated) });

  // The page prints the network hashrate with two digits at most.
  await expect(page.locator('#xmr-hashrate')).toHaveText('2.50 TH/s');
  await expect(page.locator('#feed')).toHaveText('current');
  await expect(page.locator('#status')).toContainText('3 networks from /api/web9999/coins');
});

test('the Loveriver lane and hashrate show for both LVR and NIGHTOWL symbols', async ({ page }) => {
  const loveriver = {
    ok: true,
    stale: false,
    count: 2,
    coins: [
      {
        chain: 'loveriver-entangle',
        name: 'Loveriver',
        symbol: 'LVR',
        blocks: 1200,
        difficulty: 4096,
        mempool: 2,
        hashrate: 4200000,
        age_seconds: 12,
        read_at: 1795680000,
        error: null,
      },
      {
        chain: 'loveriver-entangle',
        name: 'Loveriver Entangle',
        symbol: 'NIGHTOWL',
        blocks: 1300,
        difficulty: 8192,
        mempool: 0,
        hashrate: 8200000,
        age_seconds: 12,
        read_at: 1795680000,
        error: null,
      },
    ],
  };

  await openMining(page, { coins: loveriver });

  await expect(page.locator('#pow-count')).toHaveText('2');
  await expect(page.locator('#coins tbody tr')).toHaveCount(2);
  await expect(page.locator('#coins tbody tr', { hasText: 'LVR · NIGHTOWL PoW' })).toContainText('4.20 MH/s');
  await expect(page.locator('#coins tbody tr', { hasText: 'NIGHTOWL · NIGHTOWL PoW' })).toContainText('8.20 MH/s');
});

test('web9999 Mining link navigates to the mining page', async ({ page }) => {
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();

    if (url.pathname === '/') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: web9999Html });
    }
    if (url.pathname === '/mining/') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: miningHtml });
    }
    if (url.pathname === '/live.js') {
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: liveJs });
    }
    if (url.pathname === '/api/web9999/' || url.pathname === '/api/web9999') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(STATUS),
      });
    }
    if (url.pathname === '/api/web9999/coins') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(COINS),
      });
    }
    if (url.pathname === '/api/markets') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, coins: [] }),
      });
    }
    if (url.pathname === '/chains.json') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ networks: [], checkedAt: '2026-12-03T05:00:00.000Z' }),
      });
    }
    if (url.pathname === '/api/monero/stats.php') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: 'not part of this browser test' }),
      });
    }
    if (url.pathname === '/live.php') {
      return route.fulfill({ status: 204, body: '' });
    }
    return route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'not part of this browser test' }),
    });
  });

  await page.goto(`${origin}/`);
  const link = page.getByRole('link', { name: 'Mining' });
  await expect(link).toHaveAttribute('href', '/mining/');
  await expect(link).toBeVisible();

  await link.click();
  await expect(page).toHaveURL(`${origin}/mining/`);
  await expect(page.getByRole('heading', { name: /Loveriver Entangle Mining/ })).toBeVisible();
  await expect(page.locator('#pow-count')).toHaveText('2');
});
