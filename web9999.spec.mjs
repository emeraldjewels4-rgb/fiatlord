import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const root = path.dirname(fileURLToPath(import.meta.url));
const pageHtml = await readFile(path.join(root, 'build/web/web9999/index.html'), 'utf8');
const liveJs = await readFile(path.join(root, 'build/web/live.js'), 'utf8');
const origin = 'http://web9999.test';

/**
 * Serve the real page from memory and make chains.json answer 404. Routing the
 * requests keeps the test off the network while still exercising the page's own
 * fetch and JSON handling in Chromium.
 */
async function openPage(page, options = {}) {
  if (options.fakeClock) await page.clock.install();
  await page.addInitScript(() => {
    try {
      localStorage.clear();
    } catch {
      // Storage is unavailable in some browser contexts; the page handles that too.
    }
  });

  let nightowlReads = 0;
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const { pathname } = url;
    if (pathname === '/' || pathname === '/index.html') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: pageHtml });
    }
    if (pathname === '/live.js') {
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: liveJs });
    }
    if (pathname === '/chains.json') {
      return route.fulfill({ status: 404, contentType: 'text/html', body: 'not found' });
    }
    if (pathname === '/api/hub/health' && options.hubHealth) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(options.hubHealth) });
    }
    if (pathname === '/nightowl.php' && options.nightowl !== undefined) {
      const reply = typeof options.nightowl === 'function'
        ? options.nightowl(nightowlReads++)
        : options.nightowl;
      const status = reply?.status ?? (reply ? 200 : 503);
      const body = reply?.body ?? reply ?? { ok: false, error: 'the chain node did not answer' };
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    }
    return route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'not part of this browser test' }),
    });
  });

  await page.goto(`${origin}/`);
}

test('missing chains.json leaves the network count unknown', async ({ page }) => {
  await openPage(page);

  await expect(page.locator('#chains tbody')).toContainText('chains.json is missing from this build');
  await expect(page.locator('#space-networks')).toHaveText('—');
});

test('rapid Space presses advance to unique consecutive blocks', async ({ page }) => {
  await openPage(page);

  await page.evaluate(() => {
    for (let index = 0; index < 5; index += 1) {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          code: 'Space',
          key: ' ',
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  });

  await expect(page.locator('#space-block')).toHaveText('5');

  const rows = await page.locator('#space-ledger tbody tr').evaluateAll((elements) =>
    elements.map((row) => ({
      block: Number(row.cells[0].textContent),
      hash: row.cells[1].textContent,
    })),
  );

  expect(rows.map((row) => row.block)).toEqual([5, 4, 3, 2, 1]);
  expect(new Set(rows.map((row) => row.hash)).size).toBe(5);
});

const NIGHTOWL_PAYLOAD = {
  ok: true,
  chain: {
    name: 'Loveriver Entangle',
    id: 'loveriver-entangle-1',
    head: 42,
    genesisHash: '000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942',
  },
  coin: {
    symbol: 'NIGHTOWL',
    decimals: 8,
    supply: '9998999990001000000000',
    blockReward: '100000000',
    accounts: 9999,
  },
  readAt: 1797000000,
};

test('nightowl table shows chain and coin from the relay', async ({ page }) => {
  await openPage(page, { nightowl: NIGHTOWL_PAYLOAD });

  const table = page.locator('#nightowl tbody');
  await expect(table).toContainText('Loveriver Entangle · loveriver-entangle-1');
  await expect(table).toContainText('99,989,999,900,010');
  await expect(table).toContainText('1 NIGHTOWL');
  await expect(table).toContainText('9,999');
  await expect(table).toContainText('000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942');
  await expect(page.locator('#nightowl-status')).toContainText('read');
});

test('nightowl relay error shows an error row when no data was read', async ({ page }) => {
  await openPage(page, { nightowl: () => null });

  await expect(page.locator('#nightowl tbody')).toContainText('the chain relay did not answer');
  await expect(page.locator('#nightowl-status')).toHaveText('unavailable');
});

test('nightowl table refreshes, keeps last data on failure and marks it stale', async ({ page }) => {
  await openPage(page, {
    fakeClock: true,
    nightowl: (reads) => (reads === 0 ? NIGHTOWL_PAYLOAD : null),
  });

  const status = page.locator('#nightowl-status');
  await expect(page.locator('#nightowl tbody')).toContainText('9,999');
  await expect(status).toContainText('read');

  await page.clock.fastForward(31_000);
  await expect(status).toContainText('unavailable — showing last good read');
  await expect(page.locator('#nightowl tbody')).toContainText('9,999');

  await page.clock.fastForward(66_000);
  await expect(status).toContainText('stale — last good read');
});

test('stale hub health shows the stale marker and snapshot age', async ({ page }) => {
  await openPage(page, {
    hubHealth: {
      asOf: '2026-12-18T10:00:00.000Z',
      age: 7200,
      stale: true,
      sources: {
        bitcoin: { ok: true, latencyMs: 12 },
        bisq: { ok: true, latencyMs: 5 },
        p2pool: { ok: false, latencyMs: 7, error: { code: 'p2pool_unreachable', message: 'offline' } },
        ord: { ok: true, latencyMs: 4 },
        monero: { ok: true, latencyMs: 3 },
        blink: { ok: true, latencyMs: 2 },
      },
    },
  });

  const asOf = page.locator('#hub-asof');
  await expect(asOf).toContainText('stale');
  await expect(asOf).toContainText('snapshot age 2h');
  await expect(asOf).toContainText('as of 2026-12-18T10:00:00.000Z');
  await expect(asOf).toHaveAttribute('data-tone', 'warn');
  await expect(page.locator('#hub-status')).toContainText('Stale hub snapshot (2h old)');
});
