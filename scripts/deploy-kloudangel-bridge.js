/**
 * Deploy the 8-decimal KLDA token on Polygon and a new lock/unlock Bridge.
 *
 * The token supply equals the current Lover River KLDA supply and is minted
 * to the new Bridge, so the bridge can pay reverse unlocks without buying or
 * borrowing tokens (no airdrop funds are touched). The old AIR bridge is left
 * untouched as an abandoned deployment.
 *
 * Usage:
 *   CONFIRM_MAINNET=1 node scripts/deploy-kloudangel-bridge.js
 *
 * Optional env:
 *   POLYGON_RPC_URL, LOVERIVER_RPC_URL, KLDA_SUPPLY
 *   SIMPLE_TOKEN_ARTIFACT, BRIDGE_ARTIFACT
 */
import fs from "node:fs";
import path from "node:path";

import { ethers } from "ethers";

const ROOT = path.join(import.meta.dirname, "..");
const RECORD = path.join(ROOT, "data", "bridge.deployment.json");
const OLD_RECORD = path.join(ROOT, "data", "bridge-air.deployment.json");
const SIMPLE_TOKEN_ARTIFACT =
  process.env.SIMPLE_TOKEN_ARTIFACT ||
  path.join(ROOT, "artifacts", "contracts", "SimpleToken.sol", "SimpleToken.json");
const BRIDGE_ARTIFACT =
  process.env.BRIDGE_ARTIFACT ||
  path.join(ROOT, "artifacts", "contracts", "Bridge.sol", "Bridge.json");
const POLYGON_RPC = process.env.POLYGON_RPC_URL || "https://polygon-bor-rpc.publicnode.com";
const LOVERIVER_RPC = process.env.LOVERIVER_RPC_URL || "http://127.0.0.1:8545";

function loadArtifact(file) {
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(doc.abi) || typeof doc.bytecode !== "string" || doc.bytecode.length <= 2) {
    throw new Error(`invalid contract artifact ${file}`);
  }
  return { abi: doc.abi, bytecode: doc.bytecode };
}

function operatorKey() {
  const fromEnv = (process.env.OPERATOR_PRIVATE_KEY || "").trim();
  if (fromEnv) return fromEnv.startsWith("0x") ? fromEnv : `0x${fromEnv}`;
  const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, ".secrets", "operator.json"), "utf8"));
  if (!parsed.privateKey) throw new Error("operator.json has no privateKey");
  return parsed.privateKey;
}

async function loveriverSupply() {
  if (process.env.KLDA_SUPPLY) return BigInt(process.env.KLDA_SUPPLY);
  const res = await fetch(`${LOVERIVER_RPC}/api/status`);
  if (!res.ok) throw new Error(`Lover River status fetch failed: ${res.status}`);
  const status = await res.json();
  const coin = (status.coins || []).find((c) => c.symbol === "KLDA");
  if (!coin) throw new Error("KLDA coin not found on Lover River");
  return BigInt(coin.supply);
}

async function main() {
  if (process.env.CONFIRM_MAINNET !== "1") {
    throw new Error("Set CONFIRM_MAINNET=1 for mainnet deploy");
  }

  const provider = new ethers.JsonRpcProvider(POLYGON_RPC);
  const wallet = new ethers.Wallet(operatorKey(), provider);
  const network = await provider.getNetwork();
  if (network.chainId !== 137n) throw new Error(`expected Polygon chainId 137, got ${network.chainId}`);

  const supply = await loveriverSupply();
  if (supply <= 0n) throw new Error("KLDA supply must be positive");
  const polBefore = await provider.getBalance(wallet.address);
  console.log("Operator:", wallet.address, "POL:", polBefore.toString());
  console.log("KLDA initial supply (8 decimals):", supply.toString());

  const tokenArtifact = loadArtifact(SIMPLE_TOKEN_ARTIFACT);
  const bridgeArtifact = loadArtifact(BRIDGE_ARTIFACT);

  const tokenFactory = new ethers.ContractFactory(tokenArtifact.abi, tokenArtifact.bytecode, wallet);
  const token = await tokenFactory.deploy("Kloud Angel", "KLDA", 8, supply, wallet.address);
  const tokenDeploy = token.deploymentTransaction();
  await token.waitForDeployment();
  const tokenAddress = await token.getAddress();
  console.log("KLDA token deployed:", tokenAddress, "tx:", tokenDeploy?.hash);

  const bridgeFactory = new ethers.ContractFactory(bridgeArtifact.abi, bridgeArtifact.bytecode, wallet);
  const bridge = await bridgeFactory.deploy(tokenAddress);
  const bridgeDeploy = bridge.deploymentTransaction();
  await bridge.waitForDeployment();
  const bridgeAddress = await bridge.getAddress();
  console.log("Bridge deployed:", bridgeAddress, "tx:", bridgeDeploy?.hash);

  const tokenContract = new ethers.Contract(
    tokenAddress,
    [
      "function name() view returns (string)",
      "function symbol() view returns (string)",
      "function decimals() view returns (uint8)",
      "function totalSupply() view returns (uint256)",
      "function balanceOf(address) view returns (uint256)",
      "function transfer(address,uint256) returns (bool)",
    ],
    wallet,
  );
  const bridgeContract = new ethers.Contract(
    bridgeAddress,
    [
      "function owner() view returns (address)",
      "function token() view returns (address)",
      "function nonce() view returns (uint256)",
    ],
    provider,
  );

  const seedTx = await tokenContract.transfer(bridgeAddress, supply);
  const seedReceipt = await seedTx.wait();
  console.log("Seed bridge tx:", seedTx.hash, "status:", seedReceipt.status, "gas:", seedReceipt.gasUsed.toString());

  const name = await tokenContract.name();
  const symbol = await tokenContract.symbol();
  const decimals = Number(await tokenContract.decimals());
  const totalSupply = await tokenContract.totalSupply();
  const bridgeBalance = await tokenContract.balanceOf(bridgeAddress);
  const operatorBalance = await tokenContract.balanceOf(wallet.address);
  const owner = await bridgeContract.owner();
  const bridgeToken = await bridgeContract.token();

  if (name !== "Kloud Angel" || symbol !== "KLDA" || decimals !== 8) {
    throw new Error(`token metadata mismatch: ${name} ${symbol} ${decimals}`);
  }
  if (totalSupply !== supply || bridgeBalance !== supply || operatorBalance !== 0n) {
    throw new Error(
      `supply check failed: total=${totalSupply} bridge=${bridgeBalance} operator=${operatorBalance} expected=${supply}`,
    );
  }
  if (owner.toLowerCase() !== wallet.address.toLowerCase()) throw new Error(`bridge owner mismatch: ${owner}`);
  if (bridgeToken.toLowerCase() !== tokenAddress.toLowerCase()) throw new Error(`bridge token mismatch: ${bridgeToken}`);

  if (fs.existsSync(RECORD) && !fs.existsSync(OLD_RECORD)) fs.copyFileSync(RECORD, OLD_RECORD);
  const record = {
    network: "polygon",
    chainId: 137,
    active: true,
    token: tokenAddress,
    tokenName: name,
    tokenSymbol: symbol,
    tokenDecimals: decimals,
    totalSupply: supply.toString(),
    bridge: bridgeAddress,
    owner: wallet.address,
    seed: {
      holder: bridgeAddress,
      amount: bridgeBalance.toString(),
      txHash: seedTx.hash,
    },
    deployTxs: {
      token: tokenDeploy?.hash ?? null,
      bridge: bridgeDeploy?.hash ?? null,
    },
    deployedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(RECORD), { recursive: true });
  fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  console.log("Record saved to", RECORD);
  console.log("Token:", name, symbol, "decimals", decimals, "supply", supply.toString());
  console.log("Bridge balance:", bridgeBalance.toString(), "operator balance:", operatorBalance.toString());
  console.log("POL after:", (await provider.getBalance(wallet.address)).toString());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
