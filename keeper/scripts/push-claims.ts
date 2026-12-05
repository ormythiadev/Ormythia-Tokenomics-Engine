// Pushes every unclaimed leaf of a distribution to its holder (publisher pays fees and any missing
// token-account rent). Holders can also self-claim with the same proof — whichever comes first;
// the bitmap prevents double payment. (hourly.ts does this automatically for hourly SOL.)
//
//   node scripts/push-claims.ts --file data/weekly/weekly-3.json [--concurrency 8]
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import type { DistributionFile } from "../src/merkle.ts";
import { connect, env, pdas, tokenProgramOf } from "../src/chain.ts";
import { acquireLock } from "../src/files.ts";
import { pushClaims } from "../src/claims.ts";

const { values } = parseArgs({ options: { file: { type: "string" }, concurrency: { type: "string", default: "8" }, dir: { type: "string", default: process.env.DATA_DIR ?? "data" } } });
const dist: DistributionFile = JSON.parse(readFileSync(values.file!, "utf8"));
if (!(await acquireLock(values.dir!, "publisher.lock", 10 * 60))) throw new Error("another publisher job is running — try again in a few minutes");
const ctx = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
{
  // never push proofs from a local file that doesn't match what is on-chain
  const P = pdas(ctx.tokenomics.programId);
  const a: any = await (ctx.tokenomics.account as any).distribution.fetchNullable(P.distribution(dist.kind, BigInt(dist.epoch)), "confirmed");
  if (a && Buffer.from(a.merkleRoot).toString("hex") !== dist.root) throw new Error(`${values.file} does not match the on-chain root of ${dist.kind}/${dist.epoch}`);
}
const r = await pushClaims(ctx, dist, mint, await tokenProgramOf(ctx.connection, mint), Number(values.concurrency));
if (r.missing) throw new Error("distribution not found on-chain (not published, revoked or closed)");
console.log(`${r.unclaimed}/${dist.leaves.length} leaves were unclaimed → ${r.paid} paid, ${r.failed} failed (re-run to retry)`);
