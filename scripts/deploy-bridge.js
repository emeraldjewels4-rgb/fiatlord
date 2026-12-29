/**
 * Deploy the Bridge contract on Polygon.
 *
 * Usage:
 *   CONFIRM_MAINNET=1 TOKEN_ADDRESS=0x... npx hardhat run scripts/deploy-bridge.js --network polygon
 */
import fs from "node:fs";
import path from "node:path";

import { network } from "hardhat";

const RECORD = path.join(import.meta.dirname, "..", "data", "bridge.deployment.json");

async function main() {
  const connection = await network.create();
  const { ethers } = connection;
  const networkName = connection.networkName;

  if (networkName === "polygon" && process.env.CONFIRM_MAINNET !== "1") {
    throw new Error("Set CONFIRM_MAINNET=1 for mainnet deploy");
  }

  const tokenAddress = process.env.TOKEN_ADDRESS;
  if (!tokenAddress) throw new Error("Set TOKEN_ADDRESS=0x... (the bridged token on Polygon)");

  const signers = await ethers.getSigners();
  if (!signers.length) throw new Error("No signer available");

  const Bridge = await ethers.getContractFactory("Bridge");
  const bridge = await Bridge.deploy(tokenAddress);
  await bridge.waitForDeployment();
  const addr = await bridge.getAddress();

  console.log("Bridge deployed:", addr);

  const record = { token: tokenAddress, bridge: addr, network: networkName, deployedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(RECORD), { recursive: true });
  fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  console.log("Record saved to", RECORD);
}

main().catch((e) => { console.error(e); process.exit(1); });