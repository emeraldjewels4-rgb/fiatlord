# Moving imported ZPC with a 0x key

This page is for owners of imported ZPC accounts. Your account key is a
secp256k1 key. Wallets show it as a 0x Ethereum address. The chain CLI needs a
key file on the server, so it does not help you. Sign the transfer on your own
machine with MetaMask or ethers, then send the signed transfer to the node RPC.

## What you need

- Your 0x account key, in MetaMask or as a 0x hex private key for ethers.
- Enough ZPC for the amount plus the fee at and after block 172,800, and enough
  NIGHTOWL for the 0.66 NIGHTOWL surcharge before it.
- The node RPC URL. Ask your node operator. If the node runs on your own
  computer, the default is `http://127.0.0.1:8545`. Send the transfer to the
  node RPC itself. The read-only dashboard URL refuses POST requests.

In the examples, set `RPC` to your node RPC URL:

```bash
RPC=http://127.0.0.1:8545
```

## 1. Find your account, nonce and balance

Your 0x address and your `fl…` account are the same 20 bytes. The chain uses the
`fl…` form. Ask the node for the account behind any 0x address:

```bash
curl -sS "$RPC/api/account/0x<ADDRESS>"
```

The reply looks like this:

```json
{"address":"fl…","balance":"0","nonce":0,"coins":{"ZPC":"100"},"chainId":"loveriver-entangle-1"}
```

- `address` is the `fl…` address. Use it for `from` (your account) and `to`
  (the recipient).
- `coins.ZPC` is your ZPC balance. If it is missing or `"0"`, the account holds
  no ZPC.
- `nonce` is the next nonce to use. It goes up by 1 after each confirmed
  transfer.

If the recipient gave you a 0x address, call the same path with their address
to get the `fl…` form. The chain rejects a 0x address in `from` or `to`.

## 2. Choose the fee and plan the top-up

### The post-fork fee

From block 172,800, every ZPC transfer pays its fee in ZPC. The minimum is
`1` ZPC because ZPC has 0 decimals; the exact rule is
`ceil(0.66 * 10^decimals)` of the coin. `fee` is in ZPC units, so the minimum
is `"1"`. No account is exempt.

- The minimum goes to the NIGHTOWL fee wallet in ZPC. Any amount above 1 ZPC
  goes to the ZPC fee wallet in ZPC. For example, `"fee": "3"` sends 1 ZPC to
  the NIGHTOWL fee wallet and 2 ZPC to the ZPC fee wallet.
- Your ZPC balance must cover the amount plus the fee.
- A fee below 1 ZPC is refused by `/api/tx` with HTTP 400 and
  `fee_below_minimum`.
- Before block 172,800, `"fee": "0"` is valid. The shipped config has fees on
  (`fees.enabled: true`), so the block also charges a 0.66 NIGHTOWL surcharge on
  top of the fee before the fork, and the account needs that NIGHTOWL.

### Top-up plan

The chain charges the fee on every transfer. One minimum-fee post-fork transfer
costs 1 ZPC. Two minimum-fee transfers cost 2 ZPC. Each transfer needs its own
fee.

| Planned post-fork transfers | ZPC to hold | `coins.ZPC` shown by the API |
| --- | ---: | ---: |
| 1 | 1 | `"1"` |
| 2 | 2 | `"2"` |
| 3 | 3 | `"3"` |
| 5 | 5 | `"5"` |

The API shows ZPC in whole units. ZPC has 0 decimals.

To top up:

1. Get your `fl…` address from `/api/account/0x<ADDRESS>`.
2. From another ZPC wallet, send ZPC to that `fl…` address. The sender pays
   its own fee in ZPC after block 172,800.
3. Check your balance before you send:

   ```bash
   curl -sS "$RPC/api/account/0x<ADDRESS>"
   ```

   The ZPC balance must cover the amount plus 1 ZPC.
4. After the transfer confirms, the fee is spent. Check `coins.ZPC` again before
   the next transfer.

Check the current height:

```bash
curl -sS "$RPC/api/status"
```

Look at `height`. If `height` is 172799 or more, the next block is at or after
the fork.

`amount` and `fee` are in ZPC. ZPC has 0 decimals, so `"amount": "25"` is 25
ZPC. Write `amount` and `fee` as strings. Write `nonce` and `timestamp` as
numbers. `timestamp` is the current time in milliseconds (`Date.now()`).

## 3. The text you sign

The example uses `"fee": "1"` after the fork. Before the fork, use `"fee": "0"`
or `"1"`.

The chain verifies a signature over a JSON text. It is not a transaction
object. The text has these keys in alphabetical order, with no spaces:

```json
{"amount":"25","coin":"ZPC","fee":"1","from":"fl…","nonce":0,"scheme":"secp256k1","timestamp":1766500000000,"to":"fl…","version":1}
```

The signature covers exactly these fields. Sign the same values you send.

## 4. Sign and send with ethers

Install ethers v6: `npm install ethers@6`. Save this as `send-zpc.mjs`. Fill in
the three values at the top.

```js
import { ethers } from "ethers";

const RPC = "http://127.0.0.1:8545";      // your node RPC URL
const PRIVATE_KEY = "0x…";                // your 0x key; keep it private
const TO = "0x…";                         // recipient: 0x… or fl…

const get = async (path) => {
  const res = await fetch(`${RPC}${path}`);
  const body = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(body)}`);
  return body;
};

const wallet = new ethers.Wallet(PRIVATE_KEY);
const me = await get(`/api/account/${wallet.address}`);
const to = TO.startsWith("0x") ? (await get(`/api/account/${TO}`)).address : TO;

const tx = {
  version: 1,
  from: me.address,        // fl… account
  to,                      // fl… account
  amount: "25",            // ZPC; 25 means 25 ZPC
  fee: "1",                // ZPC; use "0" before block 172800
  nonce: me.nonce,
  timestamp: Date.now(),
  coin: "ZPC",
  scheme: "secp256k1",
};

// Sorted keys, no spaces: the exact text the chain verifies.
const payload = "{" + Object.keys(tx).sort()
  .map((key) => JSON.stringify(key) + ":" + JSON.stringify(tx[key])).join(",") + "}";

// Sign the text with personal_sign.
const signature = await wallet.signMessage(payload);
const publicKey = ethers.SigningKey.recoverPublicKey(ethers.hashMessage(payload), signature);

const res = await fetch(`${RPC}/api/tx`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    ...tx,
    publicKey: publicKey.slice(4).toLowerCase(),  // drop 0x04; 64-byte point
    signature: signature.slice(2).toLowerCase(),  // drop 0x; 65 bytes
  }),
});
console.log(res.status, await res.json());        // 202 {"accepted":true,"hash":"…"}
```

Run `node send-zpc.mjs`. A good reply is HTTP 202 and
`{"accepted":true,"hash":"…"}`.

## 5. Sign with MetaMask instead

MetaMask only signs the text here. This is not an Ethereum transaction, so no
ETH gas is spent and no Ethereum network is needed.

Load ethers v6 in a page served from `localhost`, in the same browser as
MetaMask. For example, add this tag to the page:

```html
<script src="https://cdn.jsdelivr.net/npm/ethers@6.17.0/dist/ethers.umd.min.js"></script>
```

Then use these lines in place of the key lines in the script above:

```js
const provider = new ethers.BrowserProvider(window.ethereum);
const signer = await provider.getSigner();
const address = await signer.getAddress();          // your 0x address
const me = await get(`/api/account/${address}`);
// ... build the payload from the same values ...
const signature = await signer.signMessage(payload); // MetaMask shows the text
const publicKey = ethers.SigningKey.recoverPublicKey(ethers.hashMessage(payload), signature);
```

MetaMask shows the exact text it signs. Check it against your values before
you click Sign. MetaMask does not give you a public key, so recover it from the
signature as shown.

## 6. Check the result

- HTTP 202 and `{"accepted":true,"hash":"…"}` means the node put the transfer
  in its mempool. A miner must include it in a block.
- Check the transfer: `curl -sS "$RPC/api/tx/<hash>"`.
- Check the account: `curl -sS "$RPC/api/account/<fl…>"`. After the block is
  mined, the nonce is 1 higher, the ZPC balance is lower by the amount plus
  the fee, and `balance` (NIGHTOWL) does not change.
- A minimum-fee ZPC transfer lowers `coins.ZPC` by 1 before the fee wallet
  shares are credited.

Common errors (`{"error":"…","code":"…"}`):

- `fee_below_minimum`: the fee is below 1 ZPC after block 172,800.
- `insufficient funds for ZPC`: your ZPC balance is less than amount plus fee.
- `invalid signature` or `bad_signature`: the signed text did not match the
  fields you sent, or the key does not control `from`.
- `transaction nonce … does not match account nonce …`: reload the nonce from
  `/api/account/…`.
- `transaction.from is not a valid address` (or the same for `to`): use the
  `fl…` form, not 0x.
- `unsupported transaction version`: send `"version": 1` as a number.

A transfer with a nonce above the account nonce can wait in the mempool until
the earlier nonces confirm.
