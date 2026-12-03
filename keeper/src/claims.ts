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
  const queue = dist.leaves.filter((l) => !claimed(l.index));
  const unclaimed = queue.length;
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
          failed++;
          log(`leaf ${leaf.index} (${leaf.claimant}): ${(e as Error).message.split("\n")[0]}`);
        }
      }
    }),
  );
  return { paid, failed, unclaimed };
}
