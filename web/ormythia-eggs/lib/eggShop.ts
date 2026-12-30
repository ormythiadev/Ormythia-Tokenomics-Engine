// Ormythia egg shop — browser-safe client (no Anchor needed).
// Program 2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB on Solana mainnet.
//
// The on-chain `Buyer` record of a wallet IS its egg inventory (0…4). Reading it needs no backend.
import { Connection, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { eggPrice } from "./eggPrice";

export const EGG_SHOP_ID = new PublicKey("2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB");
export const BUYBACK_VAULT = new PublicKey("CDzo1Gfv2aikonCfnESWEQwnoH3ji3MdHWpyvjBhA4Bs");
export const ORM_MINT = new PublicKey("KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN");
export const MAX_EGGS_PER_WALLET = 4;

const SHOP_DISC = Uint8Array.from([57, 31, 123, 216, 254, 72, 11, 77]);
const BUYER_DISC = Uint8Array.from([212, 193, 28, 181, 26, 219, 85, 174]);
const BUY_EGGS_DISC = Uint8Array.from([194, 119, 28, 40, 255, 8, 228, 178]);

const enc = (s: string) => new TextEncoder().encode(s);
export const shopAddress = () => PublicKey.findProgramAddressSync([enc("shop")], EGG_SHOP_ID)[0];
export const buyerAddress = (wallet: PublicKey) => PublicKey.findProgramAddressSync([enc("buyer"), wallet.toBytes()], EGG_SHOP_ID)[0];
export const feedAddress = () => PublicKey.findProgramAddressSync([enc("price_feed")], EGG_SHOP_ID)[0];
const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PUMPSWAP = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
const PYTH_SOL_USD = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const NATIVE_MINT = new PublicKey("So11111111111111111111111111111111111111112");

function priceAccounts(mint: PublicKey, tokenProgram: PublicKey) {
  const pda = (seeds: Uint8Array[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];
  const pool = pda([enc("pool"), new Uint8Array(2), pda([enc("pool-authority"), mint.toBytes()], PUMP).toBytes(), mint.toBytes(), NATIVE_MINT.toBytes()], PUMPSWAP);
  return {
    curve: pda([enc("bonding-curve"), mint.toBytes()], PUMP),
    pool,
    poolBase: getAssociatedTokenAddressSync(mint, pool, true, tokenProgram),
    poolQuote: getAssociatedTokenAddressSync(NATIVE_MINT, pool, true, TOKEN_PROGRAM_ID),
  };
}

const same = (a: Uint8Array, b: Uint8Array) => a.length >= b.length && b.every((x, i) => a[i] === x);
const u64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset + o, 8).getBigUint64(0, true);

export interface Shop {
  mint: PublicKey;
  tokenProgram: PublicKey;
  price: bigint; // raw units per egg
  decimals: number;
  pricePerEgg: number; // whole ORM per egg
  paused: boolean;
  totalSold: bigint;
  inDollars: boolean; // the live program charges $5 at the recorded ORM price
}

export async function getShop(connection: Connection): Promise<Shop> {
  const acc = await connection.getAccountInfo(shopAddress(), "confirmed");
  if (!acc || !same(acc.data, SHOP_DISC)) throw new Error("egg shop not found");
  const d = acc.data;
  // layout: disc 8 | admin 32 | pending_admin 32 | mint 32 | token_program 32 | price u64 | paused u8 | total_sold u64 | total_paid u64 | bump
  const mint = new PublicKey(d.subarray(72, 104));
  const tokenProgram = new PublicKey(d.subarray(104, 136));
  const mintAcc = await connection.getAccountInfo(mint, "confirmed");
  const decimals = mintAcc!.data[44];
  const feed = await connection.getAccountInfo(feedAddress(), "confirmed");
  // The upgraded program prices every sale from the feed. A missing or short feed means
  // sales are closed, not a return to the old fixed `price` stored on the shop account.
  let price = 0n;
  if (feed) {
    const A = priceAccounts(mint, tokenProgram);
    const [clock, solUsd, curve, pool, poolBase, poolQuote] = await connection.getMultipleAccountsInfo(
      [CLOCK, PYTH_SOL_USD, A.curve, A.pool, A.poolBase, A.poolQuote],
      "confirmed",
    );
    const now = clock ? u64(clock.data, 32) : BigInt(Math.floor(Date.now() / 1000));
    price = eggPrice({ feed: feed.data, solUsd: solUsd?.data, curve: curve?.data, pool: pool?.data, poolBase: poolBase?.data, poolQuote: poolQuote?.data }, now) ?? 0n;
  }
  return { mint, tokenProgram, price, decimals, pricePerEgg: Number(price) / 10 ** decimals, paused: d[144] === 1, totalSold: u64(d, 145), inDollars: true };
}

/** Eggs this wallet owns from the shop (0 if it never bought). */
export async function getEggsOwned(connection: Connection, wallet: PublicKey): Promise<number> {
  const acc = await connection.getAccountInfo(buyerAddress(wallet), "confirmed");
  if (!acc || !same(acc.data, BUYER_DISC)) return 0;
  return acc.data[40]; // disc 8 | wallet 32 | eggs u8 | bump
}

/** The wallet's ORM balance (whole tokens). */
export async function getOrmBalance(connection: Connection, wallet: PublicKey, shop: Shop): Promise<number> {
  const ata = getAssociatedTokenAddressSync(shop.mint, wallet, false, shop.tokenProgram);
  const bal = await connection.getTokenAccountBalance(ata, "confirmed").catch(() => null);
  return bal ? Number(bal.value.amount) / 10 ** shop.decimals : 0;
}

/**
 * Instruction to buy `quantity` eggs at the shop's current price. The program refuses it if the
 * price changes before it lands (so the player is never charged more than shown), if the wallet
 * would own more than 4 eggs, or if the sale is paused.
 */
export function buyEggsInstruction(buyer: PublicKey, quantity: number, shop: Shop): TransactionInstruction {
  if (shop.price === 0n) throw new Error("The live $ORM price can't be read safely right now — try again in a few minutes.");
  const maxPrice = (shop.price * 103n) / 100n;
  const data = new Uint8Array(8 + 1 + 8);
  data.set(BUY_EGGS_DISC, 0);
  data[8] = quantity;
  new DataView(data.buffer).setBigUint64(9, maxPrice, true);
  const k = (pubkey: PublicKey, isWritable: boolean, isSigner = false) => ({ pubkey, isWritable, isSigner });
  const keys = [
    k(buyer, true, true),
    k(shopAddress(), true),
    k(buyerAddress(buyer), true),
    k(shop.mint, false),
    k(getAssociatedTokenAddressSync(shop.mint, buyer, false, shop.tokenProgram), true),
    k(BUYBACK_VAULT, false),
    k(getAssociatedTokenAddressSync(shop.mint, BUYBACK_VAULT, true, shop.tokenProgram), true),
    k(shop.tokenProgram, false),
    k(ASSOCIATED_TOKEN_PROGRAM_ID, false),
    k(SystemProgram.programId, false),
  ];
  const A = priceAccounts(shop.mint, shop.tokenProgram);
  keys.push(k(feedAddress(), false), k(PYTH_SOL_USD, false), k(A.curve, false), k(A.pool, false), k(A.poolBase, false), k(A.poolQuote, false));
  return new TransactionInstruction({ programId: EGG_SHOP_ID, keys, data: Buffer.from(data) });
}

/** Human-readable reason for a failed purchase (program errors are numbered from 6000). */
export function explainError(e: unknown): string {
  const s = String((e as any)?.message ?? e);
  const codes: Record<string, string> = {
    "0x1774": "That would take this wallet over the limit of 4 eggs.",
    "0x1775": "The egg price just changed — refresh and try again.",
    "0x1776": "Egg sales are paused right now.",
    "0x1773": "Choose at least 1 egg.",
  };
  for (const [c, m] of Object.entries(codes)) if (s.includes(c)) return m;
  if (/insufficient funds|0x1\b/i.test(s)) return "Not enough ORM (or SOL for the network fee) in this wallet.";
  if (/User rejected|rejected the request/i.test(s)) return "Purchase cancelled in the wallet.";
  return s.slice(0, 160);
}
