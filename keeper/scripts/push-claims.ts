// Pushes every unclaimed leaf of a distribution to its holder (publisher pays fees and any missing
// token-account rent). Holders can also self-claim with the same proof — whichever comes first;
// the bitmap prevents double payment. (hourly.ts does this automatically for hourly SOL.)
//
//   node scripts/push-claims.ts --file out/weekly-3.json [--concurrency 8]
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import type { DistributionFile } from "../src/merkle.ts";
import { connect, env, tokenProgramOf } from "../src/chain.ts";
import { pushClaims } from "../src/claims.ts";

const { values } = parseArgs({ options: { file: { type: "string" }, concurrency: { type: "string", default: "8" } } });
const dist: DistributionFile = JSON.parse(readFileSync(values.file!, "utf8"));
const ctx = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const r = await pushClaims(ctx, dist, mint, await tokenProgramOf(ctx.connection, mint), Number(values.concurrency));
if (r.missing) throw new Error("distribution not found on-chain (not published, revoked or closed)");
console.log(`${r.unclaimed}/${dist.leaves.length} leaves were unclaimed → ${r.paid} paid, ${r.failed} failed (re-run to retry)`);
