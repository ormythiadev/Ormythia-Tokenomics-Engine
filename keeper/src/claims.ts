// Pushes every unclaimed leaf of a published distribution to its holder (the publisher pays the
// fees and any missing token-account rent). Holders can also self-claim with the same proof —
// whichever comes first; the on-chain bitmap prevents double payment.
import { ComputeBudgetProgram, PublicKey } from "@solana/web3.js";
import type { DistributionFile } from "./merkle.ts";
import { ata, hexToBytes, pdas, toBN, vaultOfKind } from "./chain.ts";

/** 8-byte discriminator + Distribution::INIT_SPACE (asserted in math.rs tests). */
export const BITMAP_OFFSET = 242;

export async function pushClaims(
  ctx: { connection: any; signer: { publicKey: PublicKey }; tokenomics: any },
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
  let paid = 0;
  let failed = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let leaf = queue.shift(); leaf; leaf = queue.shift()) {
        const claimant = new PublicKey(leaf.claimant);
        try {
          await ctx.tokenomics.methods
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
            .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 })])
            .rpc();
          paid++;
        } catch (e) {
          // the holder claimed it themselves in the meantime: done, not a failure
          if (/AlreadyClaimed/.test(String((e as Error).message) + JSON.stringify((e as any)?.logs ?? ""))) continue;
          failed++;
          log(`leaf ${leaf.index} (${leaf.claimant}): ${(e as Error).message.split("\n")[0]}`);
        }
      }
    }),
  );
  return { paid, failed, unclaimed };
}
