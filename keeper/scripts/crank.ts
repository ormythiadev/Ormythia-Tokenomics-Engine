// Permissionless housekeeping — run every ~10 minutes from cron / a scheduler:
//   * pump creator fees      sweep + distribute_creator_fees_v2 → revenue PDA (fee-sharing coins)
//   * split_revenue          when the revenue vault holds ≥ MIN_SPLIT_LAMPORTS (50/40/5/5)
//   * release_dev_sol        dev's 5% SOL from completed months, from the 1st onward
//   * route_bought_tokens    when the buyback token ATA holds bought tokens
//   * register_graduation    once the canonical PumpSwap pool exists
//   * close_distribution     for expired weekly/daily distributions (returns rent)
//
//   RPC_URL=... KEYPAIR=keeper.json TOKEN_MINT=... node scripts/crank.ts
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { buildPostGradCollect, buildSweepAndDistribute, sharingConfigOf } from "../src/pumpfees.ts";
import { ata, canonicalPool, connect, env, pdas, spendableLamports, tokenAmount, tokenProgramOf, wsolAta } from "../src/chain.ts";

const { connection, signer, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const minSplit = BigInt(env("MIN_SPLIT_LAMPORTS", "50000000")); // 0.05 SOL

async function attempt(label: string, fn: () => Promise<string>) {
  try {
    console.log(`✔ ${label}: ${await fn()}`);
  } catch (e) {
    console.log(`✘ ${label}: ${(e as Error).message.split("\n")[0]}`);
  }
}

const config: any = await (tokenomics.account as any).config.fetch(P.config);

// Pull Pump creator fees into the revenue PDA first (only if the sharing config exists).
if (await connection.getAccountInfo(sharingConfigOf(mint))) {
  const ixs = config.graduated
    ? await buildPostGradCollect(provider, signer.publicKey, mint, config.pool, canonicalPool(mint, tokenProgram).globalConfig, config.poolQuoteVault, [P.revenue])
    : await buildSweepAndDistribute(provider, signer.publicKey, mint, [P.revenue]);
  await attempt(`pump creator fees → revenue PDA (${config.graduated ? "PumpSwap" : "bonding curve"})`, async () =>
    provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...ixs)),
  );
}

if ((await spendableLamports(connection, P.revenue)) >= minSplit) {
  await attempt("split_revenue", () => tokenomics.methods.splitRevenue().accountsPartial({ treasury: config.treasury }).rpc());
}

// Dev SOL: releasable once a new UTC calendar month has started.
const d = new Date();
const curMonth = d.getUTCFullYear() * 12 + d.getUTCMonth();
if (BigInt(config.devUnlocked.toString()) > 0n || (curMonth > Number(config.devMonthIdx) && BigInt(config.devPending.toString()) > 0n)) {
  await attempt("release_dev_sol", () =>
    tokenomics.methods.releaseDevSol().accountsPartial({ devBeneficiary: config.devBeneficiary }).rpc(),
  );
}

if ((await tokenAmount(connection, ata(P.buyback, mint, tokenProgram))) > 0n) {
  await attempt("route_bought_tokens", () =>
    tokenomics.methods
      .routeBoughtTokens()
      .accountsPartial({
        tokenMint: mint,
        payer: signer.publicKey,
        tokenProgram,
        // after graduation, LP tokens are value-matched to LP SOL at the pool ratio
        lpWsol: wsolAta(P.lp), // always required (created if missing)
        poolBaseVault: config.graduated ? config.poolBaseVault : null,
        poolQuoteVault: config.graduated ? config.poolQuoteVault : null,
        // after graduation routing obeys the oracle band (on-chain check)
        oracle: config.graduated ? PublicKey.findProgramAddressSync([Buffer.from("oracle")], tokenomics.programId)[0] : null,
        pool: config.graduated ? config.pool : null,
      } as any)
      .rpc(),
  );
}

if (!config.graduated) {
  const { pool } = canonicalPool(mint, tokenProgram);
  const info = await connection.getAccountInfo(pool);
  if (info) await attempt("register_graduation", () => tokenomics.methods.registerGraduation().accountsPartial({ pool }).rpc());
}

const now = Math.floor(Date.now() / 1000);
const dists: any[] = await (tokenomics.account as any).distribution.all();
for (const d of dists) {
  if (Number(d.account.claimDeadline) < now) {
    await attempt(`close dist kind=${d.account.kind} epoch=${d.account.epoch}`, () =>
      tokenomics.methods.closeDistribution().accountsPartial({ distribution: d.publicKey, rentPayer: d.account.rentPayer }).rpc(),
    );
  }
}
