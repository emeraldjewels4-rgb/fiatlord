/**
 * Ordiscan local registry and internal wallet/shard ledger.
 *
 * This module is read-only for external chains and never signs or sends
 * transfers. The catalog describes uncommon goods as metadata only: minerals,
 * shards and the Ordiscan coin, with rarity colours and movement settings.
 * Wallet records hold internal currency units and shard particles. Shard
 * particles add internal trade liquidity and trade value in catalog units.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isValidAddress } from "./crypto.ts";
import { ChainError } from "./errors.ts";

export const ORDISCAN_LEDGER_FILE = "ordiscan-ledger.json";
export const ORDISCAN_UNIT_MAX = 999_999_999_999_999_999n;
export const ORDISCAN_UNIT_MAX_STRING = ORDISCAN_UNIT_MAX.toString();
export const ORDISCAN_WALLET_SUMMARY_LIMIT = 100;

export const ORDISCAN_RARITIES = ["uncommon", "rare", "epic", "legendary"] as const;
export type OrdiscanRarity = (typeof ORDISCAN_RARITIES)[number];
export type OrdiscanKind = "coin" | "mineral" | "shard";
export type OrdiscanMovementPattern = "orbit" | "drift" | "pulse" | "shard-spin";

export const ORDISCAN_RARITY_COLORS: Record<OrdiscanRarity, string> = {
  uncommon: "#58d68d",
  rare: "#5dade2",
  epic: "#af7ac5",
  legendary: "#f4d03f",
};

export interface OrdiscanMovement {
  pattern: OrdiscanMovementPattern;
  speed: number;
  amplitude: number;
  phase: number;
  color: string;
}

export interface OrdiscanGood {
  id: string;
  name: string;
  kind: OrdiscanKind;
  rarity: OrdiscanRarity;
  color: string;
  wrapped: boolean;
  tradeValueUnits: string;
  liquidityPerParticle: string;
  movement: OrdiscanMovement;
}

function good(
  id: string,
  name: string,
  kind: OrdiscanKind,
  rarity: OrdiscanRarity,
  tradeValueUnits: string,
  liquidityPerParticle: string,
  pattern: OrdiscanMovementPattern,
  speed: number,
  amplitude: number,
  phase: number,
): OrdiscanGood {
  const color = ORDISCAN_RARITY_COLORS[rarity];
  return {
    id,
    name,
    kind,
    rarity,
    color,
    wrapped: kind === "coin",
    tradeValueUnits,
    liquidityPerParticle,
    movement: { pattern, speed, amplitude, phase, color },
  };
}

export const ORDISCAN_CATALOG: readonly OrdiscanGood[] = [
  good("ordiscan-coin", "Ordiscan Coin", "coin", "legendary", "100000000", "100", "pulse", 12, 6, 0),
  good("mineral-quartz", "Quartz", "mineral", "uncommon", "2500", "0", "orbit", 4, 12, 0.25),
  good("mineral-iolite", "Iolite", "mineral", "rare", "8000", "0", "orbit", 6, 9, 0.5),
  good("mineral-onyx", "Onyx", "mineral", "epic", "21000", "0", "drift", 3, 5, 0.75),
  good("shard-amber", "Amber Shard", "shard", "uncommon", "120", "3", "shard-spin", 8, 4, 0.2),
  good("shard-cobalt", "Cobalt Shard", "shard", "rare", "420", "7", "shard-spin", 11, 6, 0.4),
  good("shard-void", "Void Shard", "shard", "epic", "900", "12", "shard-spin", 14, 8, 0.6),
  good("shard-sun", "Sun Shard", "shard", "legendary", "2400", "20", "shard-spin", 18, 10, 0.8),
];

export const ORDISCAN_SHARDS: readonly OrdiscanGood[] = ORDISCAN_CATALOG.filter(
  (entry) => entry.kind === "shard",
);

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Render a public SVG picture of Ordiscan mineral and shard movement metadata. */
export function renderOrdiscanMovementSvg(): string {
  const items = ORDISCAN_CATALOG.filter((entry) => entry.kind === "mineral" || entry.kind === "shard");
  const cards = items.map((item, index) => {
    const column = index % 4;
    const row = Math.floor(index / 4);
    const rowItems = row === 0 ? Math.min(4, items.length) : items.length - 4;
    const rowOffset = ((4 - rowItems) * 230) / 2;
    const x = 30 + rowOffset + column * 230;
    const y = 96 + row * 254;
    const centerX = x + 105;
    const centerY = y + 68;
    const amplitude = Math.min(18, 4 + item.movement.amplitude);
    const duration = (18 / Math.max(1, item.movement.speed)).toFixed(2);
    const color = escapeXml(item.color);
    const shape = item.kind === "mineral"
      ? `<polygon points="0,-25 20,-8 12,21 -12,21 -20,-8" fill="${color}" fill-opacity="0.9" stroke="#f8fafc" stroke-opacity="0.65" stroke-width="1.5"/>`
      : `<polygon points="0,-27 17,0 0,27 -17,0" fill="${color}" fill-opacity="0.9" stroke="#f8fafc" stroke-opacity="0.65" stroke-width="1.5"/>`;
    let motion: string;
    if (item.movement.pattern === "orbit") {
      motion = `<g transform="translate(${centerX} ${centerY})">
          <circle r="${amplitude + 20}" fill="none" stroke="${color}" stroke-opacity="0.3" stroke-width="1.5" stroke-dasharray="4 4"/>
          <g>
            <animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="${duration}s" repeatCount="indefinite"/>
            <g transform="translate(${amplitude} 0)">${shape}</g>
          </g>
        </g>`;
    } else if (item.movement.pattern === "drift") {
      motion = `<g transform="translate(${centerX} ${centerY})">
          <g>
            <animateTransform attributeName="transform" type="translate" values="0 0; ${amplitude} ${-amplitude * 0.5}; 0 0; ${-amplitude} ${amplitude * 0.5}; 0 0" dur="${duration}s" repeatCount="indefinite"/>
            ${shape}
          </g>
        </g>`;
    } else if (item.movement.pattern === "pulse") {
      motion = `<g transform="translate(${centerX} ${centerY})">
          <circle r="${amplitude + 14}" fill="none" stroke="${color}" stroke-opacity="0.5" stroke-width="1.5">
            <animate attributeName="r" values="${amplitude + 8};${amplitude + 22};${amplitude + 8}" dur="${duration}s" repeatCount="indefinite"/>
            <animate attributeName="opacity" values="0.7;0.15;0.7" dur="${duration}s" repeatCount="indefinite"/>
          </circle>
          ${shape}
        </g>`;
    } else {
      motion = `<g transform="translate(${centerX} ${centerY})">
          <g>
            <animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="${duration}s" repeatCount="indefinite"/>
            ${shape}
          </g>
        </g>`;
    }
    return `<g data-id="${escapeXml(item.id)}" data-kind="${item.kind}" data-rarity="${item.rarity}" data-pattern="${item.movement.pattern}">
        <rect x="${x}" y="${y}" width="210" height="232" rx="16" fill="#111827" stroke="${color}" stroke-width="2"/>
        <rect x="${x + 12}" y="${y + 12}" width="186" height="112" rx="10" fill="#0b1220" stroke="${color}" stroke-opacity="0.25"/>
        ${motion}
        <text x="${x + 16}" y="${y + 146}" fill="${color}" font-size="15" font-weight="700">${escapeXml(item.name)}</text>
        <text x="${x + 16}" y="${y + 164}" fill="#94a3b8" font-size="10">${escapeXml(item.id)} | ${item.kind} | ${item.rarity}</text>
        <text x="${x + 16}" y="${y + 181}" fill="#e2e8f0" font-size="11">pattern: ${item.movement.pattern}</text>
        <text x="${x + 16}" y="${y + 197}" fill="#94a3b8" font-size="10">speed ${item.movement.speed} | amplitude ${item.movement.amplitude} | phase ${item.movement.phase}</text>
        <text x="${x + 16}" y="${y + 214}" fill="#94a3b8" font-size="10">value ${escapeXml(item.tradeValueUnits)} | liquidity ${escapeXml(item.liquidityPerParticle)}</text>
      </g>`;
  }).join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 620" width="960" height="620" style="background:#070b14" role="img" aria-labelledby="ordiscan-preview-title ordiscan-preview-desc">
  <title id="ordiscan-preview-title">Ordiscan mineral and shard movement preview</title>
  <desc id="ordiscan-preview-desc">Rarity colours and movement metadata for the Ordiscan minerals and shards. Internal accounting only.</desc>
  <style>
    text { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  </style>
  <rect width="960" height="620" fill="#070b14"/>
  <text x="30" y="42" fill="#f8fafc" font-size="24" font-weight="700">Ordiscan Movement Preview</text>
  <text x="30" y="67" fill="#94a3b8" font-size="12">Mineral and shard catalog metadata. Movement is a visual preview; internal accounting only.</text>
  ${cards}
</svg>
`;
}

export interface OrdiscanWalletState {
  address: string;
  currencies: Record<string, string>;
  particles: Record<string, string>;
}

export interface OrdiscanLedgerState {
  version: 1;
  wallets: OrdiscanWalletState[];
}

export interface OrdiscanShardHolding {
  shardId: string;
  name: string;
  rarity: OrdiscanRarity;
  color: string;
  particles: string;
  liquidityUnits: string;
  tradeValueUnits: string;
  movement: OrdiscanMovement;
}

export interface OrdiscanWalletSummary {
  address: string;
  currencies: Record<string, string>;
  shardParticles: OrdiscanShardHolding[];
  rarityParticles: Record<OrdiscanRarity, string>;
  tradeValueUnits: string;
  liquidityUnits: string;
}

export interface OrdiscanSummary {
  catalog: readonly OrdiscanGood[];
  rarityColors: Record<OrdiscanRarity, string>;
  unitMax: string;
  wallets: OrdiscanWalletSummary[];
  walletLimit: number;
  walletsTruncated: boolean;
  totals: {
    wallets: number;
    currencies: Record<string, string>;
    shardParticles: string;
    rarityParticles: Record<OrdiscanRarity, string>;
    liquidityUnits: string;
    tradeValueUnits: string;
  };
  rules: {
    internalAccountingOnly: true;
    externalTransfers: false;
    maxUnitValue: string;
    currencyPlacement: "internal-ledger";
    fiatBacking: "none";
    movement: "metadata-only";
  };
}

type Persist = (state: OrdiscanLedgerState) => Promise<void>;

function emptyState(): OrdiscanLedgerState {
  return { version: 1, wallets: [] };
}

function copyWallet(wallet: OrdiscanWalletState): OrdiscanWalletState {
  return {
    address: wallet.address,
    currencies: { ...wallet.currencies },
    particles: { ...wallet.particles },
  };
}

function emptyRarityTotals(): Record<OrdiscanRarity, string> {
  return { uncommon: "0", rare: "0", epic: "0", legendary: "0" };
}

export function parseOrdiscanUnits(value: unknown, label = "amount"): bigint {
  let parsed: bigint;
  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new ChainError(`${label} must be an integer from 0 to ${ORDISCAN_UNIT_MAX_STRING}`, "bad_request");
    }
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw new ChainError(`${label} must be an integer from 0 to ${ORDISCAN_UNIT_MAX_STRING}`, "bad_request");
  }
  if (parsed < 0n || parsed > ORDISCAN_UNIT_MAX) {
    throw new ChainError(`${label} must be an integer from 0 to ${ORDISCAN_UNIT_MAX_STRING}`, "bad_request");
  }
  return parsed;
}

function parsePositiveUnits(value: unknown, label: string): bigint {
  const parsed = parseOrdiscanUnits(value, label);
  if (parsed <= 0n) {
    throw new ChainError(`${label} must be positive`, "bad_request");
  }
  return parsed;
}

export function parseOrdiscanAddress(value: unknown): string {
  const address = typeof value === "string" ? value.trim() : "";
  if (!isValidAddress(address)) {
    throw new ChainError("invalid address", "bad_address");
  }
  return address;
}

function parseCurrency(value: unknown): string {
  const currency = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!/^[A-Z0-9]{1,16}$/.test(currency)) {
    throw new ChainError("currency must be a 1 to 16 character asset code", "bad_request");
  }
  return currency;
}

function parseShardId(value: unknown): OrdiscanGood {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  const shard = ORDISCAN_SHARDS.find((entry) => entry.id === id);
  if (!shard) {
    throw new ChainError("shardId must name a catalog shard", "bad_request");
  }
  return shard;
}

function starterParticles(address: string): Record<string, string> {
  const digest = createHash("sha256").update(`ordiscan-wallet:${address}`).digest();
  const particles: Record<string, string> = {};
  ORDISCAN_SHARDS.forEach((shard, index) => {
    const byte = digest[index % digest.length]!;
    particles[shard.id] = String(1 + (byte % 3));
  });
  return particles;
}

function parseStoredUnits(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new ChainError(`Ordiscan state ${label} is invalid`, "bad_ordiscan_state");
  }
  const amount = BigInt(value);
  if (amount < 0n || amount > ORDISCAN_UNIT_MAX) {
    throw new ChainError(`Ordiscan state ${label} is invalid`, "bad_ordiscan_state");
  }
  return amount.toString();
}

function parseState(value: unknown): OrdiscanLedgerState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ChainError("Ordiscan state is not an object", "bad_ordiscan_state");
  }
  const state = value as Record<string, unknown>;
  if (state.version !== 1) {
    throw new ChainError("Ordiscan state version must be 1", "bad_ordiscan_state");
  }
  if (!Array.isArray(state.wallets)) {
    throw new ChainError("Ordiscan state wallets is invalid", "bad_ordiscan_state");
  }
  const seen = new Set<string>();
  const wallets: OrdiscanWalletState[] = [];
  for (const rawWallet of state.wallets) {
    if (typeof rawWallet !== "object" || rawWallet === null || Array.isArray(rawWallet)) {
      throw new ChainError("Ordiscan state wallet is invalid", "bad_ordiscan_state");
    }
    const wallet = rawWallet as Record<string, unknown>;
    if (typeof wallet.address !== "string" || !isValidAddress(wallet.address)) {
      throw new ChainError("Ordiscan state wallet address is invalid", "bad_ordiscan_state");
    }
    if (seen.has(wallet.address)) {
      throw new ChainError("Ordiscan state has a duplicate wallet address", "bad_ordiscan_state");
    }
    seen.add(wallet.address);
    if (
      typeof wallet.currencies !== "object" ||
      wallet.currencies === null ||
      Array.isArray(wallet.currencies)
    ) {
      throw new ChainError("Ordiscan state wallet currencies is invalid", "bad_ordiscan_state");
    }
    if (
      typeof wallet.particles !== "object" ||
      wallet.particles === null ||
      Array.isArray(wallet.particles)
    ) {
      throw new ChainError("Ordiscan state wallet particles is invalid", "bad_ordiscan_state");
    }
    const currencies: Record<string, string> = {};
    for (const [symbol, amount] of Object.entries(wallet.currencies as Record<string, unknown>)) {
      if (!/^[A-Z0-9]{1,16}$/.test(symbol)) {
        throw new ChainError("Ordiscan state currency code is invalid", "bad_ordiscan_state");
      }
      currencies[symbol] = parseStoredUnits(amount, `currency ${symbol}`);
    }
    const particles: Record<string, string> = {};
    for (const [shardId, count] of Object.entries(wallet.particles as Record<string, unknown>)) {
      if (!ORDISCAN_SHARDS.some((shard) => shard.id === shardId)) {
        throw new ChainError("Ordiscan state shard id is invalid", "bad_ordiscan_state");
      }
      particles[shardId] = parseStoredUnits(count, `shard ${shardId}`);
    }
    wallets.push({ address: wallet.address, currencies, particles });
  }
  return { version: 1, wallets };
}

function walletSummary(wallet: OrdiscanWalletState): OrdiscanWalletSummary {
  const rarityParticles = emptyRarityTotals();
  const shardParticles: OrdiscanShardHolding[] = [];
  let totalLiquidity = 0n;
  let totalTradeValue = 0n;

  for (const shard of ORDISCAN_SHARDS) {
    const particles = BigInt(wallet.particles[shard.id] ?? "0");
    const liquidityUnits = particles * BigInt(shard.liquidityPerParticle);
    const tradeValueUnits = particles * BigInt(shard.tradeValueUnits);
    rarityParticles[shard.rarity] = (BigInt(rarityParticles[shard.rarity]) + particles).toString();
    totalLiquidity += liquidityUnits;
    totalTradeValue += tradeValueUnits;
    shardParticles.push({
      shardId: shard.id,
      name: shard.name,
      rarity: shard.rarity,
      color: shard.color,
      particles: particles.toString(),
      liquidityUnits: liquidityUnits.toString(),
      tradeValueUnits: tradeValueUnits.toString(),
      movement: { ...shard.movement },
    });
  }

  return {
    address: wallet.address,
    currencies: { ...wallet.currencies },
    shardParticles,
    rarityParticles,
    tradeValueUnits: totalTradeValue.toString(),
    liquidityUnits: totalLiquidity.toString(),
  };
}

export class OrdiscanLedger {
  private wallets: OrdiscanWalletState[];
  private readonly persist?: Persist;
  private queue: Promise<void> = Promise.resolve();

  constructor(initial: OrdiscanLedgerState = emptyState(), persist?: Persist) {
    const state = parseState(initial);
    this.wallets = state.wallets.map(copyWallet);
    this.persist = persist;
  }

  get state(): OrdiscanLedgerState {
    return { version: 1, wallets: this.wallets.map(copyWallet) };
  }

  summary(walletLimit: number = ORDISCAN_WALLET_SUMMARY_LIMIT): OrdiscanSummary {
    const limit = Number.isInteger(walletLimit) && walletLimit > 0
      ? Math.min(walletLimit, ORDISCAN_WALLET_SUMMARY_LIMIT)
      : ORDISCAN_WALLET_SUMMARY_LIMIT;
    const allWallets = this.wallets.map(walletSummary);
    const wallets = allWallets.slice(-limit).reverse();
    const currencies: Record<string, string> = {};
    const rarityParticles = emptyRarityTotals();
    let shardParticles = 0n;
    let liquidityUnits = 0n;
    let tradeValueUnits = 0n;

    for (const wallet of allWallets) {
      for (const [symbol, amount] of Object.entries(wallet.currencies)) {
        currencies[symbol] = (BigInt(currencies[symbol] ?? "0") + BigInt(amount)).toString();
      }
      for (const rarity of ORDISCAN_RARITIES) {
        rarityParticles[rarity] = (
          BigInt(rarityParticles[rarity]) + BigInt(wallet.rarityParticles[rarity])
        ).toString();
      }
      for (const holding of wallet.shardParticles) {
        shardParticles += BigInt(holding.particles);
      }
      liquidityUnits += BigInt(wallet.liquidityUnits);
      tradeValueUnits += BigInt(wallet.tradeValueUnits);
    }

    return {
      catalog: ORDISCAN_CATALOG,
      rarityColors: ORDISCAN_RARITY_COLORS,
      unitMax: ORDISCAN_UNIT_MAX_STRING,
      wallets,
      walletLimit: limit,
      walletsTruncated: allWallets.length > limit,
      totals: {
        wallets: allWallets.length,
        currencies,
        shardParticles: shardParticles.toString(),
        rarityParticles,
        liquidityUnits: liquidityUnits.toString(),
        tradeValueUnits: tradeValueUnits.toString(),
      },
      rules: {
        internalAccountingOnly: true,
        externalTransfers: false,
        maxUnitValue: ORDISCAN_UNIT_MAX_STRING,
        currencyPlacement: "internal-ledger",
        fiatBacking: "none",
        movement: "metadata-only",
      },
    };
  }

  /** Look up one wallet across the full ledger, not only the capped summary. */
  wallet(addressInput: unknown): OrdiscanWalletSummary | null {
    const address = typeof addressInput === "string" ? addressInput.trim() : "";
    const wallet = this.wallets.find((entry) => entry.address === address);
    return wallet ? walletSummary(wallet) : null;
  }

  private run<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action, action);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async registerWallet(addressInput: unknown): Promise<{
    wallet: OrdiscanWalletSummary;
    created: boolean;
    summary: OrdiscanSummary;
  }> {
    const address = parseOrdiscanAddress(addressInput);
    return this.run(async () => {
      const existing = this.wallets.find((wallet) => wallet.address === address);
      if (existing) {
        return { wallet: walletSummary(existing), created: false, summary: this.summary() };
      }
      const wallet: OrdiscanWalletState = {
        address,
        currencies: {},
        particles: starterParticles(address),
      };
      const nextWallets = [...this.wallets.map(copyWallet), copyWallet(wallet)];
      await this.persist?.({ version: 1, wallets: nextWallets.map(copyWallet) });
      this.wallets = nextWallets;
      return { wallet: walletSummary(wallet), created: true, summary: this.summary() };
    });
  }

  async placeCurrency(
    addressInput: unknown,
    currencyInput: unknown,
    amountInput: unknown,
  ): Promise<{
    placement: { currency: string; amount: string; balance: string };
    wallet: OrdiscanWalletSummary;
    summary: OrdiscanSummary;
  }> {
    const address = parseOrdiscanAddress(addressInput);
    const currency = parseCurrency(currencyInput);
    const amount = parsePositiveUnits(amountInput, "amount");
    return this.run(async () => {
      const nextWallets = this.wallets.map(copyWallet);
      let wallet = nextWallets.find((entry) => entry.address === address);
      if (!wallet) {
        wallet = { address, currencies: {}, particles: starterParticles(address) };
        nextWallets.push(wallet);
      }
      const balance = BigInt(wallet.currencies[currency] ?? "0") + amount;
      if (balance > ORDISCAN_UNIT_MAX) {
        throw new ChainError(
          `currency balance must not exceed ${ORDISCAN_UNIT_MAX_STRING}`,
          "bad_request",
        );
      }
      wallet.currencies[currency] = balance.toString();
      await this.persist?.({ version: 1, wallets: nextWallets.map(copyWallet) });
      this.wallets = nextWallets;
      return {
        placement: { currency, amount: amount.toString(), balance: balance.toString() },
        wallet: walletSummary(wallet),
        summary: this.summary(),
      };
    });
  }

  async placeShards(
    addressInput: unknown,
    shardIdInput: unknown,
    particlesInput: unknown,
  ): Promise<{
    placement: {
      shardId: string;
      rarity: OrdiscanRarity;
      color: string;
      particles: string;
      balance: string;
    };
    wallet: OrdiscanWalletSummary;
    summary: OrdiscanSummary;
  }> {
    const address = parseOrdiscanAddress(addressInput);
    const shard = parseShardId(shardIdInput);
    const particles = parsePositiveUnits(particlesInput, "particles");
    return this.run(async () => {
      const nextWallets = this.wallets.map(copyWallet);
      let wallet = nextWallets.find((entry) => entry.address === address);
      if (!wallet) {
        wallet = { address, currencies: {}, particles: starterParticles(address) };
        nextWallets.push(wallet);
      }
      const balance = BigInt(wallet.particles[shard.id] ?? "0") + particles;
      if (balance > ORDISCAN_UNIT_MAX) {
        throw new ChainError(
          `shard particle balance must not exceed ${ORDISCAN_UNIT_MAX_STRING}`,
          "bad_request",
        );
      }
      wallet.particles[shard.id] = balance.toString();
      await this.persist?.({ version: 1, wallets: nextWallets.map(copyWallet) });
      this.wallets = nextWallets;
      return {
        placement: {
          shardId: shard.id,
          rarity: shard.rarity,
          color: shard.color,
          particles: particles.toString(),
          balance: balance.toString(),
        },
        wallet: walletSummary(wallet),
        summary: this.summary(),
      };
    });
  }
}

/** Open the internal Ordiscan wallet ledger in a node data directory. */
export async function openOrdiscanLedger(dataDir: string): Promise<OrdiscanLedger> {
  const path = join(dataDir, ORDISCAN_LEDGER_FILE);
  let state: OrdiscanLedgerState = emptyState();
  try {
    const text = await readFile(path, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ChainError("Ordiscan state is not valid JSON", "bad_ordiscan_state");
    }
    state = parseState(parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (error instanceof ChainError) throw error;
      throw new ChainError("Ordiscan state is unreadable", "bad_ordiscan_state");
    }
  }

  const persist: Persist = async (next) => {
    let temporary: string | null = null;
    try {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      temporary = join(dataDir, `.ordiscan-${randomUUID()}.tmp`);
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, path);
    } catch {
      if (temporary !== null) await rm(temporary, { force: true });
      throw new ChainError("could not save Ordiscan state", "ordiscan_store_failed");
    }
  };
  return new OrdiscanLedger(state, persist);
}
