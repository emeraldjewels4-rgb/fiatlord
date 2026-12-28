import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const ROBINHOOD_EVM_GATEWAY = "https://robinhood-mainnet.gateway.tatum.io";

function read(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

test("fee-burn EVM RPC defaults use the EVM gateway", () => {
  for (const path of [
    "chain/deploy/loveriver-entangle.env.example",
    "chain/deploy/bootstrap-vps.sh",
  ]) {
    const text = read(path);
    assert.match(
      text,
      new RegExp(`^CHAIN_FEE_BURN_EVM_RPC=${ROBINHOOD_EVM_GATEWAY.replaceAll(".", "\\.")}$`, "m"),
      `${path} must default the fee-burn EVM RPC to the Robinhood EVM gateway`,
    );
    assert.doesNotMatch(
      text,
      /^CHAIN_FEE_BURN_EVM_RPC=.*bitcoin-mainnet/m,
      `${path} must not use the Bitcoin JSON-RPC gateway for EVM calls`,
    );
  }

  const installer = read("chain/deploy/windows/install-service.ps1");
  assert.match(
    installer,
    /\[string\]\$FeeBurnEvmRpc\s*=\s*"https:\/\/robinhood-mainnet\.gateway\.tatum\.io"/,
  );
  assert.doesNotMatch(installer, /\$FeeBurnEvmRpc\s*=\s*"https:\/\/bitcoin-mainnet/);
});

test("BTC watcher docs use the Electrs gateway as the Electrum default", () => {
  const readme = read("chain/README.md");
  assert.match(
    readme,
    /`BITCOIN_RPC_URL` points the watcher at another Electrum endpoint \(default\n`https:\/\/bitcoin-mainnet-electrs\.gateway\.tatum\.io`\)/,
  );

  const bitcoinSection = readme.slice(
    readme.indexOf("## Bitcoin (read-only)"),
    readme.indexOf("## Unified data hub"),
  );
  assert.match(
    bitcoinSection,
    /\| Mainnet \(default\) \| `https:\/\/bitcoin-mainnet\.gateway\.tatum\.io` \|/,
  );
});
