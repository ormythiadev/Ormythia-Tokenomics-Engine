// Shared on-chain helpers for the keeper scripts.
import dns from "node:dns";
import net from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AnchorProvider, BN, Program, Wallet } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { installPriorityFees, withRebateAddress } from "./fees.ts";
import { assertLocksAllowed, personalLocks } from "./locks.ts";

export { BN };

// Always connect over IPv4. Helius' "Allowed IPs" list holds the server's IPv4 address; servers
// that also have IPv6 (Hetzner does) would otherwise reach Helius over IPv6 at random and get 403.
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

const root = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
/** Program IDL: the fresh build in target/idl when present (dev), else the committed copy in idls/
 * (servers run from a plain git clone without building). `npm run sync-idl` refreshes idls/. */
const idlPath = (name: string) => (existsSync(root(`target/idl/${name}.json`)) ? root(`target/idl/${name}.json`) : root(`idls/${name}.json`));

export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`missing env var ${name}`);
  return v;
}

export function loadKeypair(path: string): Keypair {
  const p = path.replace(/^~/, process.env.HOME ?? "~");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
}

/** RPC_URL, KEYPAIR (signer for this script) */
export function connect(keypairEnv = "KEYPAIR") {
  const signer = loadKeypair(env(keypairEnv, "~/.config/solana/id.json"));
  // HELIUS_REBATES=on → backrun rebates paid to this bot's wallet (src/fees.ts)
  // every RPC request gets a timeout, so a hung provider can't stall a bot past its systemd limit
  const rpcTimeoutMs = Number(process.env.RPC_TIMEOUT_MS ?? "120000");
  const connection = new Connection(withRebateAddress(env("RPC_URL", "http://127.0.0.1:8899"), signer.publicKey.toBase58()), {
    commitment: "confirmed",
    fetch: (url: any, init?: any) => fetch(url, { ...init, signal: AbortSignal.timeout(rpcTimeoutMs) }),
  });
  const provider = new AnchorProvider(connection, new Wallet(signer), { commitment: "confirmed" });
  installPriorityFees(provider); // Helius estimate (or fixed), capped per tx — see src/fees.ts
  const tokenomics = new Program(JSON.parse(readFileSync(idlPath("buyback_splitter"), "utf8")), provider);
  const locks = new Program(JSON.parse(readFileSync(idlPath("token_locks"), "utf8")), provider);
  return { connection, signer, provider, tokenomics, locks };
}

/** Cluster time (unix s) of the newest block the RPC can describe. The very newest confirmed slot's
 * block is sometimes not available yet ("Block not available for slot"), so step back a few slots,
 * then fall back to the finalized slot. Never throws. */
export async function chainNow(connection: Connection): Promise<{ slot: number; time: number }> {
  try {
    const slot = await connection.getSlot("confirmed");
    for (let s = slot; s > slot - 8; s--) {
      try {
        const t = await connection.getBlockTime(s);
        if (t) return { slot: s, time: t };
      } catch { /* skipped or not yet available: try the previous slot */ }
    }
    const f = await connection.getSlot("finalized");
    const t = await connection.getBlockTime(f);
    if (t) return { slot: f, time: t };
  } catch { /* RPC trouble: fall through */ }
  return { slot: 0, time: Math.floor(Date.now() / 1000) };
}

export const SEEDS = {
  config: "config",
  revenue: "revenue",
  rewards: "rewards",
  nftReserve: "nft_reserve",
  buyback: "buyback",
  lp: "lp",
  airdrop: "airdrop",
  nftRegistry: "nft_registry",
  dev: "dev",
  dist: "dist",
  ops: "ops",
} as const;

export const KIND_WEEKLY = 0; // weekly game rewards — tokens, rewards vault
export const KIND_DAILY = 1; // daily connect airdrop — tokens, airdrop vault
export const KIND_HOURLY = 2; // hourly holder rewards — SOL, rewards vault
export const KIND_NAMES = ["weekly", "daily", "hourly"] as const;
/** The vault a distribution kind pays from. */
export const vaultOfKind = (P: { rewards: PublicKey; airdrop: PublicKey }, kind: number) => (kind === KIND_DAILY ? P.airdrop : P.rewards);

export const PUMP_PROGRAM_ID = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const PUMPSWAP_PROGRAM_ID = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");

export function pdas(programId: PublicKey) {
  const p = (...seeds: (string | Buffer | Uint8Array)[]) =>
    PublicKey.findProgramAddressSync(
      seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : Buffer.from(s))),
      programId,
    )[0];
  return {
    config: p(SEEDS.config),
    revenue: p(SEEDS.revenue),
    rewards: p(SEEDS.rewards),
    nftReserve: p(SEEDS.nftReserve),
    buyback: p(SEEDS.buyback),
    lp: p(SEEDS.lp),
    airdrop: p(SEEDS.airdrop),
    nftRegistry: p(SEEDS.nftRegistry),
    dev: p(SEEDS.dev),
    ops: p(SEEDS.ops),
    distribution: (kind: number, epoch: bigint) => {
      const e = Buffer.alloc(8);
      e.writeBigUInt64LE(epoch);
      return p(SEEDS.dist, Buffer.from([kind]), e);
    },
  };
}

export async function tokenProgramOf(connection: Connection, mint: PublicKey): Promise<PublicKey> {
  const info = await connection.getAccountInfo(mint);
  if (!info) throw new Error(`mint ${mint.toBase58()} not found`);
  return info.owner;
}

export function ata(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true, tokenProgram);
}

export function wsolAta(owner: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID);
}

/** Mirrors programs/buyback_splitter/src/pumpswap.rs */
export function canonicalPool(mint: PublicKey, tokenProgram: PublicKey) {
  const [poolAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("pool-authority"), mint.toBuffer()],
    PUMP_PROGRAM_ID,
  );
  const idx = Buffer.alloc(2); // index 0, u16 LE
  const [pool] = PublicKey.findProgramAddressSync(
    [Buffer.from("pool"), idx, poolAuthority.toBuffer(), mint.toBuffer(), NATIVE_MINT.toBuffer()],
    PUMPSWAP_PROGRAM_ID,
  );
  const [lpMint] = PublicKey.findProgramAddressSync(
    [Buffer.from("pool_lp_mint"), pool.toBuffer()],
    PUMPSWAP_PROGRAM_ID,
  );
  return {
    poolAuthority,
    pool,
    lpMint,
    baseVault: ata(pool, mint, tokenProgram),
    quoteVault: wsolAta(pool),
    globalConfig: PublicKey.findProgramAddressSync([Buffer.from("global_config")], PUMPSWAP_PROGRAM_ID)[0],
    eventAuthority: PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], PUMPSWAP_PROGRAM_ID)[0],
  };
}

export async function spendableLamports(connection: Connection, acc: PublicKey): Promise<bigint> {
  const bal = BigInt(await connection.getBalance(acc));
  const rent = BigInt(await connection.getMinimumBalanceForRentExemption(0));
  return bal > rent ? bal - rent : 0n;
}

/** Token account balance; 0 if the account doesn't exist. RPC errors are thrown (never read as 0). */
export async function tokenAmount(connection: Connection, acc: PublicKey): Promise<bigint> {
  const info = await connection.getAccountInfo(acc, "confirmed");
  if (!info) return 0n;
  if (info.data.length < 72) throw new Error(`${acc.toBase58()} is not a token account`);
  return info.data.readBigUInt64LE(64); // same base layout in SPL Token and Token-2022
}

export const toBN = (v: bigint | number) => new BN(v.toString());
export const hexToBytes = (h: string) => Array.from(Buffer.from(h, "hex"));

/** Wallets that must never earn rewards: our program vaults, the pool, the bonding curve, plus a
 * JSON list of addresses (exchanges, team, market makers) from `excludeFile`. */
export const TREASURY_LOCK = "Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa";

/** The publisher must exclude the multisig vault exactly like the watchdog expects (it alerts
 * otherwise): on a real cluster, refuse to score without SQUADS_VAULT. */
export function requireSquadsVault(connection: Connection): void {
  if (!process.env.SQUADS_VAULT && !/127\.0\.0\.1|localhost/.test(connection.rpcEndpoint))
    throw new Error("SQUADS_VAULT is not set — it must be the main multisig vault (same as the watchdog's EXPECTED_MULTISIG)");
}

/** A configured exclude file that is missing or malformed is an error, never "exclude nobody". */
function readExcludeFile(excludeFile?: string): string[] {
  if (!excludeFile) return [];
  if (!existsSync(excludeFile)) throw new Error(`EXCLUDE_FILE ${excludeFile} does not exist — create it (a JSON array of addresses, [] if none)`);
  const list = JSON.parse(readFileSync(excludeFile, "utf8"));
  if (!Array.isArray(list) || !list.every((a) => typeof a === "string")) throw new Error(`EXCLUDE_FILE ${excludeFile} must be a JSON array of addresses`);
  return list;
}

export function rewardExclusions(P: Record<string, unknown>, mint: PublicKey, tokenProgram: PublicKey, excludeFile?: string): string[] {
  const pool = canonicalPool(mint, tokenProgram);
  const [bondingCurve] = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM_ID);
  const excluded = [
    ...Object.values(P).filter((v): v is PublicKey => v instanceof PublicKey).map((k) => k.toBase58()),
    pool.pool.toBase58(),
    pool.poolAuthority.toBase58(),
    bondingCurve.toBase58(),
    TREASURY_LOCK, // the 5% treasury TimeLock
    "1nc1nerator11111111111111111111111111111111", // the burn address
    ...(process.env.SQUADS_VAULT ? [process.env.SQUADS_VAULT] : []), // the multisig vault (coin creator)
    ...readExcludeFile(excludeFile),
  ];
  // a listed personal lock counts for its wallet (src/locks.ts); its own address is never paid
  const locks = personalLocks();
  assertLocksAllowed(locks, excluded);
  return [...excluded, ...locks.map((l) => l.lock)];
}
