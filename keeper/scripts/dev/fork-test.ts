// MAINNET-FORK test of the parts devnet can't cover, against a REAL graduated coin's
// PumpSwap pool cloned from mainnet: permissionless graduation detection, buyback swap
// CPI (PumpSwap as router) with price guard, token routing, and LP deposit + 100% burn.
//
//   RPC_URL=http://127.0.0.1:18899 TOKEN_MINT=<graduated pump mint> node scripts/dev/fork-test.ts
// (start the fork with the accounts printed by scripts/dev/fork-accounts.ts)
import { execFileSync } from "node:child_process";
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { getMint, NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ata, canonicalPool, connect, env, pdas, spendableLamports, tokenAmount, tokenProgramOf, toBN, wsolAta, PUMPSWAP_PROGRAM_ID } from "../../src/chain.ts";
import { buildBuybackViaPumpSwap, buildPumpSwapBuy } from "../../src/pumpswap.ts";

const { connection, signer, provider, tokenomics } = connect();
if (!/127\.0\.0\.1|localhost/.test(connection.rpcEndpoint)) throw new Error("fork (localhost) only");
const T: any = tokenomics;
const mint = new PublicKey(env("TOKEN_MINT"));
const tp = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const pool = canonicalPool(mint, tp);
let failures = 0;
const check = (name: string, ok: boolean, detail: string) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(36)} ${detail}`);
};
const run = (args: string[]) =>
  execFileSync("node", args, { env: process.env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

console.log(`coin ${mint.toBase58()} (${tp.equals(TOKEN_PROGRAM_ID) ? "SPL Token" : "Token-2022"}), pool ${pool.pool.toBase58()}`);

// ── setup exactly as on launch day ──
console.log(run(["scripts/setup.ts", "init"]).split("\n").filter((l) => /initialized/.test(l)).join("\n"));
{
  const { createRealmIxs } = await import("../../src/realm.ts");
  const r = await createRealmIxs(connection, `Fork DAO ${Date.now()}`, mint, signer.publicKey, signer.publicKey, "1");
  await provider.sendAndConfirm(new Transaction().add(...r.ixs));
  console.log(run(["scripts/setup.ts", "treasury", "--realm", r.realm.toBase58()]).split("\n").filter((l) => /flows into/.test(l)).join("\n"));
}

// ── permissionless graduation detection ──
await T.methods.registerGraduation().accountsPartial({ pool: pool.pool }).rpc();
const c1 = await T.account.config.fetch(P.config, "confirmed");
check("register_graduation (canonical pool)", c1.graduated && c1.pool.equals(pool.pool) && c1.lpMint.equals(pool.lpMint), `lp_mint ${c1.lpMint.toBase58()}`);

// ── oracle: 10 samples, one per minute (the program refuses swaps/LP without them) ──
// the test validator's clock can lag wall time, so wait on the CHAIN clock between samples
const chainNow = async () => (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? 0;
for (let i = 0; i < 10; i++) {
  await T.methods.recordPrice().accountsPartial({ payer: signer.publicKey, pool: pool.pool, poolBaseVault: pool.baseVault, poolQuoteVault: pool.quoteVault }).rpc();
  if (i < 9) {
    const t0 = await chainNow();
    while ((await chainNow()) < t0 + 61) await new Promise((r) => setTimeout(r, 5_000));
  }
}
{
  const { tokenPrice } = await import("../../src/price.ts");
  const tp = await tokenPrice(provider, tokenomics, mint);
  check("oracle: 10 samples, spot ≈ median", tp.observations === 10 && (tp.deviationBps ?? 999) < 50, `median ${tp.lamportsPerRaw} lamports/raw, deviation ${tp.deviationBps} bps`);
}

// ── 10 SOL of creator fees arrive → split ──
await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: P.revenue, lamports: 10e9 })));
await T.methods.splitRevenue().accountsPartial({ treasury: c1.treasury }).rpc();
const swapSol = await spendableLamports(connection, P.buyback);
check("split → buyback vault (2/3 of 40%)", swapSol === 2_666_666_667n, `${swapSol} lamports`);

// ── buyback: real PumpSwap buy via our program's router CPI ──
// Price guard runs at the default 300 bps: it quotes from PumpSwap's effective reserves.
const { maxSwapForPool } = await import("../../src/pumpswap.ts");
const amountIn = await maxSwapForPool(provider, mint, tp); // largest swap the program allows (1% of effective SOL)
const baseRes = await tokenAmount(connection, pool.baseVault);
const quoteRes = await tokenAmount(connection, pool.quoteVault);
const expected = (baseRes * amountIn) / (quoteRes + amountIn); // raw CP, for reference only
const tokBefore = await tokenAmount(connection, ata(P.buyback, mint, tp));
let buyErr = "";
let minOut = 0n;
let simOut = 0n;
try {
  const b = await buildBuybackViaPumpSwap(provider, tokenomics, signer.publicKey, mint, tp, amountIn, 100); // 1% slippage
  minOut = b.minOut;
  simOut = b.expectedOut;
  await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), b.ix));
} catch (e: any) {
  buyErr = (e.logs ?? [e.message]).slice(-6).join(" | ");
}
const bought = (await tokenAmount(connection, ata(P.buyback, mint, tp))) - tokBefore;
check("execute_buyback via PumpSwap CPI", minOut > 0n && bought >= minOut, buyErr || `${bought} tokens for ${Number(amountIn) / 1e9} SOL (simulated ${simOut}, min ${minOut})`);

// cooldown: a second buyback right away must be refused (15-minute rate limit)
let cooldownErr = "";
try {
  const again = await buildBuybackViaPumpSwap(provider, tokenomics, signer.publicKey, mint, tp, 100_000_000n, 100);
  await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), again.ix));
} catch (e: any) {
  cooldownErr = String(e.message ?? e);
}
check("second buyback within 15 min refused", /Cooldown/.test(cooldownErr), cooldownErr.match(/Cooldown[^.]*/)?.[0] ?? `NOT refused (${cooldownErr.slice(0, 120)})`);
{
  const { tokenPrice } = await import("../../src/price.ts");
  const tp2 = await tokenPrice(provider, tokenomics, mint);
  check("our 1% buyback keeps price inside the 5% oracle band", (tp2.deviationBps ?? 9999) < 500, `${tp2.deviationBps} bps from median after buying`);
}

// ── route bought tokens: LP value-matched to LP SOL at the pool ratio, rest 50/50 ──
const lpSolBefore = (await spendableLamports(connection, P.lp)) + (await tokenAmount(connection, wsolAta(P.lp)));
const lpTokBefore = await tokenAmount(connection, ata(P.lp, mint, tp));
const B0 = await tokenAmount(connection, pool.baseVault);
const Q0 = await tokenAmount(connection, pool.quoteVault);
await T.methods
  .routeBoughtTokens()
  .accountsPartial({ tokenMint: mint, payer: signer.publicKey, tokenProgram: tp, lpWsol: wsolAta(P.lp), poolBaseVault: pool.baseVault, poolQuoteVault: pool.quoteVault })
  .rpc();
const lpTok = (await tokenAmount(connection, ata(P.lp, mint, tp))) - lpTokBefore;
const neededRaw = (lpSolBefore * B0 + Q0 - 1n) / Q0;
const neededTok = neededRaw < bought ? neededRaw : bought; // capped at what was bought
const ad = await tokenAmount(connection, ata(P.airdrop, mint, tp));
const rw = await tokenAmount(connection, ata(P.rewards, mint, tp));
check("route → LP tokens match LP SOL", lpTok === neededTok, `${lpTok} tokens for ${lpSolBefore} lamports (${((Number(lpTok) / Number(bought)) * 100).toFixed(1)}% of bought)`);
check("route → remainder 50/50 airdrop/rewards", ad + rw + lpTok === bought && (ad > rw ? ad - rw : rw - ad) <= 1n, `airdrop ${ad}, rewards ${rw}`);

// ── LP deposit into the real pool + burn 100% of LP tokens ──
const lpProgram = await tokenProgramOf(connection, pool.lpMint);
const supplyBefore = (await getMint(connection, pool.lpMint, "confirmed", lpProgram)).supply;
const lpTokIn = await tokenAmount(connection, ata(P.lp, mint, tp));
const out = run(["scripts/lp.ts", "--slippage-bps", "50"]);
const supplyAfter = (await getMint(connection, pool.lpMint, "confirmed", lpProgram)).supply;
const c2 = await T.account.config.fetch(P.config, "confirmed");
const lpLeft = await tokenAmount(connection, ata(P.lp, pool.lpMint, lpProgram));
check("deposit_lp_and_burn into PumpSwap", BigInt(c2.totalLpBurned.toString()) > 0n, out.split("\n").filter(Boolean).pop() ?? "");
check("LP tokens burned (supply unchanged)", supplyAfter === supplyBefore && lpLeft === 0n, `LP supply ${supplyBefore} → ${supplyAfter}, vault LP ${lpLeft}, burned ${c2.totalLpBurned}`);
const solLeft = (await spendableLamports(connection, P.lp)) + (await tokenAmount(connection, wsolAta(P.lp)));
const tokLeft = await tokenAmount(connection, ata(P.lp, mint, tp));
check("LP deposit used the token side fully (≤ 2% left)", tokLeft * 50n <= lpTokIn, `${tokLeft} of ${lpTokIn} tokens (${((Number(tokLeft) / Number(lpTokIn)) * 100).toFixed(2)}%) left`);
console.log(`      LP SOL carried to the next round: ${solLeft} of ${lpSolBefore} lamports — small pools pair it over several 1%-sized rebalances`);

console.log(`\n${failures === 0 ? "ALL FORK CHECKS PASSED" : `${failures} FORK CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
