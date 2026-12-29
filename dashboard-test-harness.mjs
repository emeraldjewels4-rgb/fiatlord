import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.join(root, 'build/web');

let dashboardPromise;

function loadDashboard() {
  dashboardPromise ??= (async () => {
    const indexHtml = await readFile(path.join(webRoot, 'index.html'), 'utf8');
    const assetUrls = [...indexHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(
      (match) => match[1],
    );
    const assets = new Map(
      await Promise.all(
        assetUrls.map(async (url) => [
          url,
          await readFile(path.join(webRoot, url.slice(1)), 'utf8'),
        ]),
      ),
    );
    return { indexHtml, assets };
  })();
  return dashboardPromise;
}

/**
 * Install an EIP-1193 wallet mock in the page. It implements the reads and
 * writes used by the dashboard's Pool panel, including owner/read switches,
 * AUD token reads, setDeskPrice and chain switching.
 */
async function installWalletMock(page, { market, audToken, wallet = {} }) {
  await page.addInitScript(
    ({ wallet, market, audToken }) => {
      try {
        localStorage.clear();
        if (wallet.autoRepriceOff) {
          // Manual reprice only, so a timer cannot race the click.
          localStorage.setItem('fiatlord_auto_reprice', 'off');
        }
      } catch {
        // The page handles blocked storage too.
      }

      const listeners = new Map();
      const emit = (event, ...args) => {
        for (const listener of listeners.get(event) ?? []) listener(...args);
      };
      const deskUnits = Object.fromEntries(
        Object.entries(wallet.deskUnits ?? {}).map(([key, value]) => [
          key.toLowerCase(),
          String(value),
        ]),
      );
      const state = {
        account: wallet.account ?? null,
        chainId: wallet.chainId,
        owner: wallet.owner,
        deskAud: BigInt(wallet.deskAud ?? '5000000000000000000000'),
        audBalance: BigInt(wallet.audBalance ?? '5000000000000000000000'),
        allowance: BigInt(wallet.allowance ?? '0'),
        deskUnits,
        fail: { ...(wallet.fail ?? {}) },
        txs: [],
        receipts: {},
        switchCalls: [],
      };
      const marketHex = market.toLowerCase();
      const audHex = audToken.toLowerCase();
      const SELECTOR = {
        owner: '0x8da5cb5b',
        deskAud: '0x56f564eb',
        audInPools: '0xa51a0206',
        deskOf: '0xdaaf8f73',
        setDeskPrice: '0x9c335b7a',
        poolOf: '0x988b1fa7',
        symbol: '0x95d89b41',
        name: '0x06fdde03',
        decimals: '0x313ce567',
        balanceOf: '0x70a08231',
        allowance: '0xdd62ed3e',
        approve: '0x095ea7b3',
      };
      const word = (value) => `0x${BigInt(value).toString(16).padStart(64, '0')}`;
      const numberWord = (value) => BigInt(value).toString(16).padStart(64, '0');
      const abiAddress = (data, index) =>
        `0x${data.slice(10 + index * 64 + 24, 10 + (index + 1) * 64)}`;
      const abiString = (text) => {
        const bytes = new TextEncoder().encode(text);
        const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        const padded = hex.padEnd(Math.max(64, Math.ceil(hex.length / 64) * 64), '0');
        return `${word(32)}${numberWord(bytes.length)}${padded}`;
      };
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
          if (to === marketHex) {
            if (selector === SELECTOR.owner) {
              if (state.fail.owner) throw { code: -32000, message: 'owner read failed' };
              return word(BigInt(state.owner));
            }
            if (selector === SELECTOR.deskAud) {
              if (state.fail.deskAud) throw { code: -32000, message: 'deskAud read failed' };
              return word(state.deskAud);
            }
            if (selector === SELECTOR.audInPools) return word(0);
            if (selector === SELECTOR.deskOf) {
              const coin = abiAddress(data, 0);
              return `${word(state.deskUnits[coin] ?? '0')}${numberWord(1000000000000000000000n)}`;
            }
            if (selector === SELECTOR.poolOf) return `${word(0)}${word(0)}`;
            return `0x${'0'.repeat(64)}`;
          }
          if (to === audHex) {
            if (selector === SELECTOR.symbol) return abiString('AUD');
            if (selector === SELECTOR.name) return abiString('Australian Dollar');
            if (selector === SELECTOR.decimals) return word(18);
            if (selector === SELECTOR.balanceOf) {
              if (state.account === null || abiAddress(data, 0) !== state.account.toLowerCase()) {
                throw { code: -32602, message: 'balanceOf account mismatch' };
              }
              if (state.fail.balanceOf) throw { code: -32000, message: 'balance read failed' };
              return word(state.audBalance);
            }
            if (selector === SELECTOR.allowance) {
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
          if (to === marketHex && txData.startsWith(SELECTOR.setDeskPrice)) {
            const coin = abiAddress(txData, 0);
            const price = BigInt(`0x${txData.slice(10 + 64, 10 + 128)}`).toString();
            state.deskUnits[coin] = price;
          }
          const txHash = hash(++txNonce);
          state.txs.push({
            from: String(tx.from ?? '').toLowerCase(),
            to,
            data: txData,
            value: tx.value ?? null,
          });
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
    { wallet, market, audToken },
  );
}

/**
 * Serve the real patched dashboard from memory. External RPCs fail fast, so
 * no request can leak network traffic into a browser test.
 */
async function routeDashboard(page, { origin, coinspotPrices = {} }) {
  const { indexHtml, assets } = await loadDashboard();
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
        body: JSON.stringify({ ok: true, prices: coinspotPrices }),
      });
    }
    return route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'not part of this browser test' }),
    });
  });
}

export async function openDashboard(
  page,
  { origin, market, audToken, wallet, coinspotPrices },
) {
  await installWalletMock(page, { wallet, market, audToken });
  await routeDashboard(page, { origin, coinspotPrices });
  await page.goto(`${origin}/`);
  await page.getByRole('tab', { name: 'Pool' }).click();
}
