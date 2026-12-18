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
  await page.addInitScript(() => {
    try {
      localStorage.clear();
    } catch {
      // Storage is unavailable in some browser contexts; the page handles that too.
    }
  });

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
