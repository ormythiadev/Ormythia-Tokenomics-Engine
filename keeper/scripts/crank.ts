// Permissionless housekeeping — runs every minute from the pipeline (each part throttles itself):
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
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { ata, canonicalPool, connect, env, pdas, spendableLamports, wsolAta } from "../src/chain.ts";
import { atomicWrite } from "../src/files.ts";
import { pumpAmm } from "../src/pumpswap.ts";

const { connection, signer, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const P = pdas(tokenomics.programId);
const minSplit = BigInt(env("MIN_SPLIT_LAMPORTS", "50000000")); // 0.05 SOL
// RPC budget (the pipeline runs this every minute): fee collection at most every CRANK_FEES_EVERY_MIN
// and only once the pool holds ≥ CRANK_MIN_FEES_LAMPORTS of creator fees; expired-distribution closing
// every CRANK_CLOSE_EVERY_MIN, from a per-kind cursor (no getProgramAccounts) with one full check a day.
const feesEvery = Number(env("CRANK_FEES_EVERY_MIN", "10")) * 60_000;
const minFees = BigInt(env("CRANK_MIN_FEES_LAMPORTS", "10000000")); // 0.01 SOL
const closeEvery = Number(env("CRANK_CLOSE_EVERY_MIN", "60")) * 60_000;
const dataDir = process.env.DATA_DIR ?? "data";
mkdirSync(dataDir, { recursive: true });
const stateFile = `${dataDir}/crank-state.json`;
type CrankState = { feesAt: number; closeAt: number; fullCloseAt: number; cursor: number[] | null };
const state: CrankState = { feesAt: 0, closeAt: 0, fullCloseAt: 0, cursor: null, ...(existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {}) };
const save = () => atomicWrite(stateFile, JSON.stringify(state));
const nowMs = Date.now();

async function attempt(label: string, fn: () => Promise<string>): Promise<boolean> {
  try {
    console.log(`✔ ${label}: ${await fn()}`);
    return true;
  } catch (e) {
    console.log(`✘ ${label}: ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
}

// One batched read for everything this run decides on (was ~8 separate calls).
const sharingConfig = sharingConfigOf(mint);
const [cfgInfo, mintInfo, sharingInfo, revenueInfo] = await connection.getMultipleAccountsInfo([P.config, mint, sharingConfig, P.revenue], "confirmed");
if (!cfgInfo || !mintInfo) throw new Error("config or mint not found");
const config: any = tokenomics.coder.accounts.decode("config", cfgInfo.data);
const tokenProgram = mintInfo.owner;
const poolKey: PublicKey = config.graduated ? config.pool : canonicalPool(mint, tokenProgram).pool;
const [buybackInfo, poolInfo] = await connection.getMultipleAccountsInfo([ata(P.buyback, mint, tokenProgram), poolKey], "confirmed");

// Pull Pump creator fees into the revenue PDA first (only if the sharing config exists).
if (sharingInfo && nowMs - state.feesAt >= feesEvery) {
  // after graduation the fees accrue in the PumpSwap pool account (Pool.creator_fees): skip the
  // transaction entirely while there's too little to be worth it
  const accrued = config.graduated && poolInfo ? BigInt(pumpAmm(provider).coder.accounts.decode("pool", poolInfo.data).creatorFees.toString()) : minFees;
  if (accrued >= minFees) {
    const ixs = config.graduated
      ? await buildPostGradCollect(provider, signer.publicKey, mint, config.pool, canonicalPool(mint, tokenProgram).globalConfig, config.poolQuoteVault, [P.revenue])
      : await buildSweepAndDistribute(provider, signer.publicKey, mint, [P.revenue]);
    await attempt(`pump creator fees → revenue PDA (${config.graduated ? "PumpSwap" : "bonding curve"})`, async () =>
      provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...ixs)),
    );
  } else console.log(`· creator fees ${Number(accrued) / 1e9} SOL < ${Number(minFees) / 1e9} SOL: collect later`);
  state.feesAt = nowMs;
  save();
}

// the rent-exempt minimum only matters once the revenue PDA could reach the split threshold
if ((revenueInfo?.lamports ?? 0) >= Number(minSplit) && (await spendableLamports(connection, P.revenue)) >= minSplit) {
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

if (buybackInfo && buybackInfo.data.length >= 72 && buybackInfo.data.readBigUInt64LE(64) > 0n) {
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

if (!config.graduated && poolInfo) {
  await attempt("register_graduation", () => tokenomics.methods.registerGraduation().accountsPartial({ pool: poolKey }).rpc());
}

// Close expired distributions (returns rent, releases committed funds).
if (nowMs - state.closeAt >= closeEvery) {
  const now = Math.floor(nowMs / 1000);
  const last = [0, 1, 2].map((k) => Number(config.lastEpoch[k].toString()));
  let dists: { publicKey: PublicKey; account: any }[];
  const full = !state.cursor || nowMs - state.fullCloseAt >= 24 * 3_600_000;
  if (full) {
    dists = await (tokenomics.account as any).distribution.all(); // once a day: nothing can be missed
  } else {
    // only the epochs from each kind's cursor (lowest that may still be open) up to its latest
    const want: { kind: number; epoch: number; pda: PublicKey }[] = [];
    for (let k = 0; k < 3; k++) for (let e = state.cursor![k]; e <= last[k]; e++) want.push({ kind: k, epoch: e, pda: P.distribution(k, BigInt(e)) });
    dists = [];
    for (let i = 0; i < want.length; i += 100) {
      const chunk = want.slice(i, i + 100);
      const infos = await connection.getMultipleAccountsInfo(chunk.map((w) => w.pda), "confirmed");
      infos.forEach((info, j) => info && dists.push({ publicKey: chunk[j].pda, account: tokenomics.coder.accounts.decode("distribution", info.data) }));
    }
  }
  const stillOpen = [last[0] + 1, last[1] + 1, last[2] + 1];
  for (const d of dists) {
    const kind = Number(d.account.kind);
    const epoch = Number(d.account.epoch.toString());
    let open = true;
    if (Number(d.account.claimDeadline) < now)
      open = !(await attempt(`close dist kind=${kind} epoch=${epoch}`, () =>
        tokenomics.methods.closeDistribution().accountsPartial({ distribution: d.publicKey, rentPayer: d.account.rentPayer }).rpc(),
      ));
    if (open && kind < 3) stillOpen[kind] = Math.min(stillOpen[kind], epoch);
  }
  state.cursor = stillOpen;
  state.closeAt = nowMs;
  if (full) state.fullCloseAt = nowMs;
  save();
}
