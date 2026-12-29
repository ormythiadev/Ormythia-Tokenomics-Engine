// Egg shop helpers for the website (and the CLI in scripts/eggs.ts).
//
//   import { buyEggsInstruction, eggsOwned, shopState } from "./eggs.ts";
//   const ix = await buyEggsInstruction(connection, wallet.publicKey, 2);   // frontend: wallet signs
//   const n  = await eggsOwned(connection, walletAddress);                  // backend: 0…4
//
// The on-chain `Buyer` account of a wallet is the source of truth for how many eggs it bought.
// The website credits a player's inventory with (eggsOwned − eggs already credited), so crediting
// is idempotent and a page reload, a missed webhook or a double click can never double-credit.
import { readFileSync } from "node:fs";
import { AnchorProvider, BN, Program, Wallet } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { eggPrice, u64 } from "./egg-price.ts";
import { PYTH_SOL_USD_ACCOUNT } from "./price.ts";

export const EGG_SHOP_ID = new PublicKey("2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB");
export const BUYBACK_VAULT = new PublicKey("CDzo1Gfv2aikonCfnESWEQwnoH3ji3MdHWpyvjBhA4Bs");
export const MAX_EGGS_PER_WALLET = 4;
export const shopPda = () => PublicKey.findProgramAddressSync([Buffer.from("shop")], EGG_SHOP_ID)[0];
export const buyerPda = (wallet: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("buyer"), wallet.toBuffer()], EGG_SHOP_ID)[0];

const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PUMPSWAP = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
const CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
/** The keeper's record of the last hour's prices. It exists once the shop charges $5. */
export const feedPda = () => PublicKey.findProgramAddressSync([Buffer.from("price_feed")], EGG_SHOP_ID)[0];
/** Where the live ORM/SOL price is read: the Pump curve, and the PumpSwap pool after graduation. */
export function priceAccounts(mint: PublicKey, tokenProgram: PublicKey) {
  const pda = (seeds: Buffer[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];
  const pool = pda([Buffer.from("pool"), Buffer.alloc(2), pda([Buffer.from("pool-authority"), mint.toBuffer()], PUMP).toBuffer(), mint.toBuffer(), NATIVE_MINT.toBuffer()], PUMPSWAP);
  return {
    curve: pda([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP),
    pool,
    poolBase: getAssociatedTokenAddressSync(mint, pool, true, tokenProgram),
    poolQuote: getAssociatedTokenAddressSync(NATIVE_MINT, pool, true, TOKEN_PROGRAM_ID),
  };
}

const idl = () => JSON.parse(readFileSync(new URL("../../idls/egg_shop.json", import.meta.url), "utf8"));
/** Read-only program client (no signer needed to read accounts or build instructions). */
export function eggProgram(connection: Connection): any {
  return new Program(idl(), new AnchorProvider(connection, new Wallet(Keypair.generate()), { commitment: "confirmed" }));
}

export interface ShopState {
  inDollars: boolean; // $5 per egg at the live price
  price: bigint; // raw units per egg; 0 while the live price can't be read safely
  decimals: number;
  pricePerEgg: number; // whole ORM per egg
  paused: boolean;
  totalSold: bigint;
  mint: PublicKey;
  tokenProgram: PublicKey;
  admin: PublicKey;
}

export async function shopState(connection: Connection): Promise<ShopState> {
  const s: any = await eggProgram(connection).account.shop.fetch(shopPda(), "confirmed");
  const A = priceAccounts(s.mint, s.tokenProgram);
  const [mintInfo, clock, feed, solUsd, curve, pool, poolBase, poolQuote] = await connection.getMultipleAccountsInfo(
    [s.mint, CLOCK, feedPda(), PYTH_SOL_USD_ACCOUNT, A.curve, A.pool, A.poolBase, A.poolQuote], "confirmed");
  const decimals = mintInfo!.data[44];
  // The live program charges $5 from the feed. The shop account still stores the old fixed
  // amount until the first $5 sale, and that stored amount is not the price.
  const price = feed
    ? eggPrice({ feed: feed.data, solUsd: solUsd?.data, curve: curve?.data, pool: pool?.data, poolBase: poolBase?.data, poolQuote: poolQuote?.data }, u64(clock!.data, 32)) ?? 0n
    : 0n;
  return {
    inDollars: true,
    price,
    decimals,
    pricePerEgg: Number(price) / 10 ** decimals,
    paused: s.paused,
    totalSold: BigInt(s.totalSold.toString()),
    mint: s.mint,
    tokenProgram: s.tokenProgram,
    admin: s.admin,
  };
}

/** Eggs a wallet has bought from the shop (0 if it never bought). */
export async function eggsOwned(connection: Connection, wallet: PublicKey | string): Promise<number> {
  const w = typeof wallet === "string" ? new PublicKey(wallet) : wallet;
  const b: any = await eggProgram(connection).account.buyer.fetchNullable(buyerPda(w), "confirmed");
  return b ? Number(b.eggs) : 0;
}

/**
 * The instruction to buy `quantity` eggs at $5 each, paying at most 3% more ORM than the price is
 * now (above that it fails on-chain and nothing is charged). Pays from the buyer's associated ORM
 * account; checks the limit and the balance first for a clear error.
 */
export async function buyEggsInstruction(connection: Connection, buyer: PublicKey, quantity: number): Promise<TransactionInstruction> {
  const shop = await shopState(connection);
  if (shop.paused) throw new Error("egg sales are paused");
  if (!shop.inDollars || !shop.price) throw new Error("the live ORM price can't be read safely right now, try again in a few minutes");
  const owned = await eggsOwned(connection, buyer);
  if (!Number.isInteger(quantity) || quantity < 1 || owned + quantity > MAX_EGGS_PER_WALLET)
    throw new Error(`this wallet owns ${owned} egg(s); at most ${MAX_EGGS_PER_WALLET - owned} more can be bought`);
  const buyerToken = getAssociatedTokenAddressSync(shop.mint, buyer, false, shop.tokenProgram);
  const bal = await connection.getTokenAccountBalance(buyerToken, "confirmed").catch(() => null);
  const cost = shop.price * BigInt(quantity);
  if (!bal || BigInt(bal.value.amount) < cost) throw new Error(`not enough ORM: ${quantity} egg(s) cost ${(Number(cost) / 10 ** shop.decimals).toLocaleString()} ORM`);
  return eggProgram(connection)
    .methods.buyEggs(quantity, new BN(((shop.price * 103n) / 100n).toString()))
    .accountsPartial({
      buyer,
      mint: shop.mint,
      buyerToken,
      buybackVault: BUYBACK_VAULT,
      buybackToken: getAssociatedTokenAddressSync(shop.mint, BUYBACK_VAULT, true, shop.tokenProgram),
      tokenProgram: shop.tokenProgram,
      ...priceAccounts(shop.mint, shop.tokenProgram),
    })
    .instruction();
}
