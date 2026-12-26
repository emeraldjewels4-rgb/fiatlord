import test from "node:test";
import assert from "node:assert/strict";
import { EXPLORER_HELPERS, renderExplorer } from "../src/explorer.ts";
import { addressFromPublicKey } from "../src/crypto.ts";
import { ethAddressOfChainAddress } from "../src/evm-address.ts";

type HelperExports = {
  flToEthAddress: (value: unknown) => string | null;
  resolveRecipient: (value: unknown) => string;
  parseAmountToWei: (value: unknown) => bigint;
  toHexQuantity: (value: bigint) => string;
  formatWei: (value: bigint) => string;
  evmRpcUrlFor: (
    rpcBase: string,
    location: { protocol: string; hostname: string; origin: string },
  ) => string;
};

function loadHelpers(): HelperExports {
  return new Function(
    `${EXPLORER_HELPERS}
    return { flToEthAddress, resolveRecipient, parseAmountToWei, toHexQuantity, formatWei, evmRpcUrlFor };`,
  )() as HelperExports;
}

const helpers = loadHelpers();
const FORK_HEIGHT = 345_600;
const page = renderExplorer({ chainId: "loveriver-entangle-1", version: "0.1.0", evmForkHeight: FORK_HEIGHT });

test("explorer renders the wallet connect and send controls", () => {
  assert.match(page, /id="connect"/);
  assert.match(page, /id="rpcinput"/);
  assert.match(page, /id="wallet-panel"/);
  assert.match(page, /id="add-network"/);
  assert.match(page, /id="send-form"/);
  assert.match(page, /id="send-to"/);
  assert.match(page, /id="send-amount"/);
  assert.match(page, /id="send-status"/);
  assert.match(page, /Connect Wallet/);
  assert.match(page, /Add \/ Switch Network/);
});

test("explorer script wires MetaMask network and send methods", () => {
  assert.match(page, /wallet_addEthereumChain/);
  assert.match(page, /wallet_switchEthereumChain/);
  assert.match(page, /eth_sendTransaction/);
  assert.match(page, /eth_getTransactionReceipt/);
  assert.match(page, /chainId: "0x1e20"/);
  assert.match(page, /chainName: "Lover River Entangle"/);
  assert.match(page, /symbol: "NIGHT", decimals: 18/);
  assert.doesNotMatch(page, /symbol: "NIGHTOWL"/);
  assert.match(page, /eth_requestAccounts/);
  assert.match(page, /accountsChanged/);
  assert.ok(page.includes("location.origin + \"/evm-rpc\""), "remote hosts use the /evm-rpc proxy");
});

test("explorer reconnects after adding a network and explains the fork gate", () => {
  assert.match(page, /wallet_revokePermissions/);
  assert.match(page, /reconnectAfterAdd = true/);
  assert.match(page, /errorCode\(error\) !== 4100/);
  assert.match(page, /reconnectWallet\(\)/);
  assert.match(page, /EVM transfers start at block/);
  assert.match(page, /Send rejected:/);
  assert.match(page, /Current chain height:/);
  assert.match(page, /EVM_FORK_HEIGHT = 345600/);
  assert.match(page, /Sends are accepted from block 345600/);
  assert.match(page, /lastKnownHeight/);
  assert.match(page, /return lastKnownHeight/);
});

test("explorer takes the EVM fork height from its options", () => {
  const custom = renderExplorer({ chainId: "loveriver-entangle-1", version: "0.1.0", evmForkHeight: 123_456 });
  assert.match(custom, /EVM_FORK_HEIGHT = 123456/);
  assert.match(custom, /Sends are accepted from block 123456/);
  assert.doesNotMatch(custom, /345600/);
});

test("explorer keeps ?rpc query and localStorage behavior", () => {
  assert.match(page, /params.get\("rpc"\)/);
  assert.match(page, /localStorage\.getItem\("loveriver\.rpc"\)/);
  assert.match(page, /localStorage\.setItem\("loveriver\.rpc"/);
  assert.match(page, /localStorage\.removeItem\("loveriver\.rpc"\)/);
});

test("EVM RPC URL defaults to direct port on loopback and /evm-rpc elsewhere", () => {
  assert.equal(
    helpers.evmRpcUrlFor("", { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:8545" }),
    "http://127.0.0.1:8546",
  );
  assert.equal(
    helpers.evmRpcUrlFor("", { protocol: "http:", hostname: "localhost", origin: "http://localhost:8545" }),
    "http://localhost:8546",
  );
  assert.equal(
    helpers.evmRpcUrlFor("", { protocol: "http:", hostname: "93.127.143.110", origin: "http://93.127.143.110" }),
    "http://93.127.143.110/evm-rpc",
  );
  assert.equal(
    helpers.evmRpcUrlFor("", { protocol: "https:", hostname: "node.example.com", origin: "https://node.example.com" }),
    "https://node.example.com/evm-rpc",
  );
  assert.equal(
    helpers.evmRpcUrlFor("https://custom.example/rpc/", { protocol: "http:", hostname: "x", origin: "http://x" }),
    "https://custom.example/rpc/",
  );
});

test("fl… addresses convert to their EVM 0x form and reject bad checksums", () => {
  const chainAddress = addressFromPublicKey("11".repeat(32));
  const expected = ethAddressOfChainAddress(chainAddress);
  assert.equal(helpers.flToEthAddress(chainAddress), expected);
  assert.equal(helpers.resolveRecipient(chainAddress), expected);

  const evmAddress = "0x" + "ab".repeat(20);
  assert.equal(helpers.resolveRecipient(evmAddress), evmAddress);
  assert.throws(() => helpers.resolveRecipient("not-an-address"));
  assert.equal(helpers.flToEthAddress(chainAddress), ethAddressOfChainAddress(chainAddress));

  // Flip one base58 character: the checksum must reject it.
  const last = chainAddress.slice(-1);
  const replacement = last === "2" ? "3" : "2";
  const broken = chainAddress.slice(0, -1) + replacement;
  assert.equal(helpers.flToEthAddress(broken), null);
});

test("NIGHTOWL amounts convert to 18-decimal wei and hex", () => {
  assert.equal(helpers.parseAmountToWei("1"), 1_000_000_000_000_000_000n);
  assert.equal(helpers.parseAmountToWei("0.5"), 500_000_000_000_000_000n);
  assert.equal(helpers.parseAmountToWei("0.000000000000000001"), 1n);
  assert.equal(helpers.toHexQuantity(1_000_000_000_000_000_000n), "0xde0b6b3a7640000");
  assert.equal(helpers.formatWei(1_500_000_000_000_000_000n), "1.5");
  assert.equal(helpers.formatWei(1_000_000_000_000_000_000n), "1");
  assert.throws(() => helpers.parseAmountToWei("0"));
  assert.throws(() => helpers.parseAmountToWei("-1"));
  assert.throws(() => helpers.parseAmountToWei("1e3"));
  assert.throws(() => helpers.parseAmountToWei("1.1234567890123456789"));
});

test("chainId text is HTML-escaped", () => {
  const unsafe = renderExplorer({ chainId: "<script>alert(1)</script>", version: "1", evmForkHeight: FORK_HEIGHT });
  assert.ok(!unsafe.includes("<script>alert(1)</script>"));
  assert.ok(unsafe.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
});


test("explorer fetches relative API paths and relative links", () => {
  for (const path of [
    "api/block/",
    "api/tx/",
    "api/account/",
    "api/status",
    "api/blocks?limit=10",
    "api/transactions?limit=10",
    "api/coins",
  ]) {
    assert.ok(page.includes(`getJson("${path}`), `expected relative API path ${path}`);
  }
  assert.doesNotMatch(page, /getJson\("\/api\//);
  assert.ok(page.includes('"?block=" + block.height'));
  assert.ok(page.includes('"?block=" + block.hash'));
  assert.ok(page.includes('"?tx=" + entry.hash'));
  assert.ok(page.includes('"?address=" + entry.tx.from'));
  assert.ok(page.includes('"?address=" + entry.tx.to'));
  assert.doesNotMatch(page, /"\/\?block=|"\/\?tx=|"\/\?address=/);
});
