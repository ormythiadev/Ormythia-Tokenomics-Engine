// Reads a wallet's eggs from the live egg shop program and derives each egg's seed.
// Egg #k's seed uses the blockhash of the block its purchase landed in — fixed forever, unknowable
// when the buyer signed, so no one can pick a result.
import { Connection, PublicKey } from "@solana/web3.js";
import { eggSeed, sha256 } from "./roll.ts";

export const EGG_SHOP_ID = new PublicKey("2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB");
export const buyerAddress = (wallet: PublicKey) =>
  PublicKey.findProgramAddressSync([new TextEncoder().encode("buyer"), wallet.toBytes()], EGG_SHOP_ID)[0];

const BUYER_DISC = [212, 193, 28, 181, 26, 219, 85, 174];

export interface OwnedEgg {
  number: number; // 1…4, in purchase order
  seed: Uint8Array;
  signature: string;
  slot: number;
  blockhash: string;
  boughtAt: number | null; // unix seconds
}

let eventDisc: Uint8Array | null = null;
async function eggsPurchasedDisc() {
  eventDisc ??= (await sha256(new TextEncoder().encode("event:EggsPurchased"))).slice(0, 8);
  return eventDisc;
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const same = (a: Uint8Array, b: ArrayLike<number>, off = 0) => Array.from(b).every((x, i) => a[off + i] === x);

/** How many eggs the shop has recorded for this wallet (0…4). */
export async function eggCount(connection: Connection, wallet: PublicKey): Promise<number> {
  const acc = await connection.getAccountInfo(buyerAddress(wallet), "confirmed");
  if (!acc || !same(acc.data, BUYER_DISC)) return 0;
  return acc.data[40];
}

/** Every egg this wallet bought, with its seed. */
export async function ownedEggs(connection: Connection, wallet: PublicKey): Promise<OwnedEgg[]> {
  const count = await eggCount(connection, wallet);
  if (count === 0) return [];
  const disc = await eggsPurchasedDisc();
  const sigs = (await connection.getSignaturesForAddress(buyerAddress(wallet), { limit: 100 }, "confirmed")).filter((s) => !s.err).reverse();
  const eggs: OwnedEgg[] = [];
  const blockhashes = new Map<number, string>();
  for (const s of sigs) {
    const tx = await connection.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    for (const line of tx?.meta?.logMessages ?? []) {
      if (!line.startsWith("Program data: ")) continue;
      const d = b64(line.slice(14));
      if (d.length < 42 || !same(d, disc) || !same(d, wallet.toBytes(), 8)) continue;
      const quantity = d[40], walletTotal = d[41];
      if (!blockhashes.has(s.slot)) {
        const block = await connection.getBlock(s.slot, { transactionDetails: "none", rewards: false, maxSupportedTransactionVersion: 0 });
        if (!block) throw new Error(`block ${s.slot} unavailable from this RPC`);
        blockhashes.set(s.slot, block.blockhash);
      }
      const bh = blockhashes.get(s.slot)!;
      for (let n = walletTotal - quantity + 1; n <= walletTotal; n++) {
        if (eggs.some((e) => e.number === n)) continue;
        eggs.push({ number: n, seed: await eggSeed(wallet.toBytes(), n, new PublicKey(bh).toBytes()), signature: s.signature, slot: s.slot, blockhash: bh, boughtAt: s.blockTime ?? null });
      }
    }
  }
  return eggs.sort((a, b) => a.number - b.number).slice(0, count);
}
