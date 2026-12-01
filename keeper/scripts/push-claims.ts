// Pushes every unclaimed leaf of a distribution to its holder (keeper pays fees and
// any missing token-account rent). Holders can also self-claim from the website
// with the same proof — whichever comes first; the bitmap prevents double payment.
//
//   node scripts/push-claims.ts --file out/weekly-3.json [--concurrency 8]
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ComputeBudgetProgram, PublicKey } from "@solana/web3.js";
import type { DistributionFile } from "../src/merkle.ts";
import { ata, connect, env, hexToBytes, KIND_WEEKLY, pdas, tokenProgramOf, toBN } from "../src/chain.ts";

/** 8-byte discriminator + Distribution::INIT_SPACE (asserted in math.rs tests). */
export const BITMAP_OFFSET = 242;

const { values } = parseArgs({
  options: { file: { type: "string" }, concurrency: { type: "string", default: "8" } },
});
const dist: DistributionFile = JSON.parse(readFileSync(values.file!, "utf8"));
const { connection, signer, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const kind = dist.kind;
const epoch = BigInt(dist.epoch);
const distribution = P.distribution(kind, epoch);
const vault = kind === KIND_WEEKLY ? P.rewards : P.airdrop;

const info = await connection.getAccountInfo(distribution);
if (!info) throw new Error("distribution not found on-chain (not published, revoked or closed)");
const bitmap = info.data.subarray(BITMAP_OFFSET);
const claimed = (i: number) => (bitmap[i >> 3] & (1 << (i & 7))) !== 0;

const todo = dist.leaves.filter((l) => !claimed(l.index));
console.log(`${todo.length}/${dist.leaves.length} leaves unclaimed`);

let ok = 0;
let failed = 0;
const queue = [...todo];
await Promise.all(
  Array.from({ length: Number(values.concurrency) }, async () => {
    for (let leaf = queue.shift(); leaf; leaf = queue.shift()) {
      const claimant = new PublicKey(leaf.claimant);
      try {
        await tokenomics.methods
          .claim(kind, toBN(epoch), leaf.index, toBN(BigInt(leaf.sol)), toBN(BigInt(leaf.tokens)), leaf.proof.map(hexToBytes))
          .accountsPartial({
            distribution,
            vault,
            vaultToken: ata(vault, mint, tokenProgram),
            claimant,
            claimantToken: ata(claimant, mint, tokenProgram),
            payer: signer.publicKey,
            tokenMint: mint,
            tokenProgram,
          })
          .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 })])
          .rpc();
        ok++;
      } catch (e) {
        failed++;
        console.log(`leaf ${leaf.index} (${leaf.claimant}): ${(e as Error).message.split("\n")[0]}`);
      }
    }
  }),
);
console.log(`done: ${ok} paid, ${failed} failed (re-run to retry)`);
