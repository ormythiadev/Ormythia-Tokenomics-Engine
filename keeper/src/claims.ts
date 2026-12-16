// Pushes every unclaimed leaf of a published distribution to its holder (the publisher pays the
// fees and any missing token-account rent). Holders can also self-claim with the same proof —
// whichever comes first; the on-chain bitmap prevents double payment.
import { ComputeBudgetProgram, PublicKey, type Signer, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { priorityPrice } from "./fees.ts";
import type { DistributionFile } from "./merkle.ts";
import { ata, hexToBytes, pdas, toBN, vaultOfKind } from "./chain.ts";

/** 8-byte discriminator + Distribution::INIT_SPACE (asserted in math.rs tests). */
export const BITMAP_OFFSET = 242;

type ClaimCtx = { connection: any; signer: Signer; tokenomics: any };

/** Legacy transaction size limit (bytes on the wire). */
export const TX_MAX_BYTES = 1232;
const CLAIM_CU = 120_000;
const MAX_PER_TX = 6;

/** Wire size of a transaction with these instructions, signed by `payer` alone. */
export function txSize(payer: PublicKey, ixs: TransactionInstruction[]): number {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: PublicKey.default.toBase58() }).add(...ixs);
  return 1 + 64 + tx.serializeMessage().length;
}

/** Greedy packing: consecutive claims share a transaction while it still fits. */
export function packClaims<T>(payer: PublicKey, items: { item: T; ix: TransactionInstruction }[], extra: (n: number) => TransactionInstruction[]): T[][] {
  const out: T[][] = [];
  let cur: typeof items = [];
  for (const it of items) {
    const next = [...cur, it];
    if (cur.length && (next.length > MAX_PER_TX || txSize(payer, [...extra(next.length), ...next.map((x) => x.ix)]) > TX_MAX_BYTES)) {
      out.push(cur.map((x) => x.item));
      cur = [it];
    } else cur = next;
  }
  if (cur.length) out.push(cur.map((x) => x.item));
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends claims without waiting on each one: ONE priority-fee estimate and ONE blockhash for the whole
 * batch (refreshed only when it ages), then confirms everything together with getSignatureStatuses
 * (256 signatures per call). Per claim that is ~1 RPC call instead of ~6 (estimate, blockhash, send,
 * and the per-transaction confirmation polling). Returns the leaves to retry (failed or expired).
 */
async function sendClaims<L extends { index: number }>(
  ctx: ClaimCtx,
  leaves: L[],
  claimIx: (l: L) => Promise<TransactionInstruction>,
  packed: boolean,
  concurrency: number,
  log: (s: string) => void,
): Promise<{ paid: number; retry: L[] }> {
  const conn = ctx.connection;
  const payer = ctx.signer.publicKey;
  const ixs = await Promise.all(leaves.map(async (l) => ({ item: l, ix: await claimIx(l) })));
  const cu = (n: number) => [ComputeBudgetProgram.setComputeUnitLimit({ units: CLAIM_CU * n })];
  const groups = packed ? packClaims(payer, ixs, (n) => [...cu(n), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0 })]) : leaves.map((l) => [l]);
  const ixOf = new Map(ixs.map((x) => [x.item, x.ix]));
  const price = process.env.PRIORITY_FEES === "off" ? null : await priorityPrice(conn, [...cu(1), ixs[0].ix]);
  let bh = await conn.getLatestBlockhash("confirmed");
  let bhAt = Date.now();
  const sent: { sig: string; group: L[]; lastValid: number }[] = [];
  const retry: L[] = [];
  let paid = 0;
  const queue = [...groups];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let group = queue.shift(); group; group = queue.shift()) {
        if (Date.now() - bhAt > 30_000) {
          bhAt = Date.now();
          bh = await conn.getLatestBlockhash("confirmed");
        }
        const myBh = bh;
        const tx = new Transaction({ feePayer: payer, recentBlockhash: myBh.blockhash });
        tx.add(...cu(group.length));
        if (price !== null) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Math.floor(price / group.length) }));
        tx.add(...group.map((l) => ixOf.get(l)!));
        tx.sign(ctx.signer);
        try {
          const sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed", maxRetries: 3 });
          sent.push({ sig, group, lastValid: myBh.lastValidBlockHeight });
        } catch (e) {
          const m = String((e as Error).message) + JSON.stringify((e as any)?.logs ?? "");
          // the holder claimed it themselves in the meantime: done, not a failure
          if (/AlreadyClaimed/.test(m) && group.length === 1) continue;
          if (!packed) log(`leaf ${group[0].index}: ${(e as Error).message.split("\n")[0]}`);
          retry.push(...group);
        }
      }
    }),
  );
  // confirm everything together
  let open = sent;
  const started = Date.now();
  while (open.length) {
    await sleep(2_000);
    const still: typeof open = [];
    for (let i = 0; i < open.length; i += 256) {
      const chunk = open.slice(i, i + 256);
      const st = (await conn.getSignatureStatuses(chunk.map((s) => s.sig))).value;
      chunk.forEach((s, k) => {
        const v = st[k];
        if (!v) still.push(s);
        else if (v.err) {
          if (!packed) log(`leaf ${s.group[0].index}: ${JSON.stringify(v.err)}`);
          retry.push(...s.group);
        } else if (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized") paid += s.group.length;
        else still.push(s);
      });
    }
    open = still;
    // only once things take long: ask the block height, and treat expired blockhashes as not landed
    if (open.length && Date.now() - started > 20_000) {
      const height = await conn.getBlockHeight("confirmed");
      const expired = open.filter((s) => height > s.lastValid);
      if (expired.length) {
        // one last status read: it may have landed right before expiring
        const st = (await conn.getSignatureStatuses(expired.map((s) => s.sig), { searchTransactionHistory: true })).value;
        expired.forEach((s, k) => (st[k] && !st[k]!.err ? (paid += s.group.length) : retry.push(...s.group)));
        open = open.filter((s) => height <= s.lastValid);
      }
    }
  }
  return { paid, retry };
}

export async function pushClaims(
  ctx: ClaimCtx,
  dist: DistributionFile,
  mint: PublicKey,
  tokenProgram: PublicKey,
  concurrency = 8,
  log: (s: string) => void = console.log,
): Promise<{ paid: number; failed: number; unclaimed: number; missing?: boolean }> {
  const P = pdas(ctx.tokenomics.programId);
  const kind = dist.kind;
  const epoch = BigInt(dist.epoch);
  const distribution = P.distribution(kind, epoch);
  const vault = vaultOfKind(P, kind);
  const info = await ctx.connection.getAccountInfo(distribution, "confirmed");
  if (!info) return { paid: 0, failed: 0, unclaimed: 0, missing: true }; // revoked or closed
  const bitmap: Uint8Array = info.data.subarray(BITMAP_OFFSET);
  const claimed = (i: number) => (bitmap[i >> 3] & (1 << (i & 7))) !== 0;
  const pending = dist.leaves.filter((l) => !claimed(l.index));
  const unclaimed = pending.length;
  // Skip pushes that can't succeed or cost more than they pay (holders can still self-claim):
  //  * SOL below the rent-exempt minimum to a wallet with 0 SOL always fails the runtime rent check
  //  * a SOL-only leaf to a wallet without a token account makes the publisher pay ~0.002 SOL rent
  const rentMin = BigInt(await ctx.connection.getMinimumBalanceForRentExemption(0));
  const ataRent = BigInt(await ctx.connection.getMinimumBalanceForRentExemption(165));
  const queue: typeof pending = [];
  let skipped = 0;
  for (let i = 0; i < pending.length; i += 100) {
    const chunk = pending.slice(i, i + 100);
    const owners = await ctx.connection.getMultipleAccountsInfo(chunk.map((l) => new PublicKey(l.claimant)), "confirmed");
    const atas = await ctx.connection.getMultipleAccountsInfo(chunk.map((l) => ata(new PublicKey(l.claimant), mint, tokenProgram)), "confirmed");
    chunk.forEach((l, k) => {
      const sol = BigInt(l.sol);
      const tokens = BigInt(l.tokens);
      if (sol > 0n && !owners[k] && sol < rentMin) skipped++;
      else if (tokens === 0n && !atas[k] && sol < ataRent * 5n) skipped++;
      else queue.push(l);
    });
  }
  if (skipped) log(`${skipped} leaf(s) not pushed (amount below the rent a push would cost or need) — they can self-claim`);
  const claimIx = (leaf: (typeof queue)[number]) => {
    const claimant = new PublicKey(leaf.claimant);
    return ctx.tokenomics.methods
      .claim(kind, toBN(epoch), leaf.index, toBN(BigInt(leaf.sol)), toBN(BigInt(leaf.tokens)), leaf.proof.map(hexToBytes))
      .accountsPartial({
        distribution,
        vault,
        vaultToken: ata(vault, mint, tokenProgram),
        claimant,
        claimantToken: ata(claimant, mint, tokenProgram),
        payer: ctx.signer.publicKey,
        tokenMint: mint,
        tokenProgram,
      })
      .instruction() as Promise<TransactionInstruction>;
  };
  // Pass 1 packs as many claims as fit in one transaction; anything that fails or expires is retried
  // one claim per transaction (pass 2), so one leaf the holder already claimed can't block the others.
  let paid = 0;
  let failed = 0;
  let todo = queue;
  for (const packed of [true, false]) {
    if (!todo.length) break;
    const r = await sendClaims(ctx, todo, claimIx, packed, concurrency, log);
    paid += r.paid;
    todo = r.retry;
    if (!packed) failed += r.retry.length;
  }
  return { paid, failed, unclaimed };
}
