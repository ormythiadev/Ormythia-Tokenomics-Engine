// Watchdog: verifies, from chain state only, that creator fees are still pinned to the
// revenue PDA and that nothing it depends on has silently changed. Read-only; anyone can
// run it (holders included). Run every few minutes; exits 1 and alerts on any problem.
//
//   RPC_URL=... TOKEN_MINT=... node scripts/watchdog.ts [--state data/watchdog.json]
//   optional: ALERT_WEBHOOK_URL=<your Discord/Slack webhook> to post alerts
//             EXPECTED_MULTISIG=<Squads vault> (treasury-lock authority + token_locks upgrade authority)
//             MULTISIG=<multisig address> EXPECTED_VOTERS=<a,b,c> EXPECTED_THRESHOLD=2 EXPECTED_MIN_TIMELOCK=172800
//             MIN_KEEPER_SOL=0.5 MIN_PUBLISHER_SOL=0.1 MAX_ORACLE_AGE_SECS=600 REVENUE_STALL_SOL=1
//             MAX_LEAF_SHARE_BPS=2500 (flag any wallet taking >25% of one epoch), IPFS_GATEWAY=…
//             GUARDIAN_MULTISIG=<guardian multisig> EXPECTED_GUARDIAN=<its vault> (must have NO time lock)
//             CONNECTS_FEED_SIGNER / GAME_FEED_SIGNER (re-derive daily / weekly payouts from the signed feeds)
//
// What it can and cannot do: it cannot STOP Pump (or anyone) from changing Pump's programs
// or using Pump's admin overrides — nothing can. It makes any such change visible within
// minutes so the community and the team can react.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { Program } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import { readFileSync as rf } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalPool, chainNow, connect, env, pdas, tokenProgramOf } from "../src/chain.ts";
import { PUMP_AMM_PROGRAM, PUMP_FEES_PROGRAM, PUMP_PROGRAM, sharingConfigOf } from "../src/pumpfees.ts";

const { values } = parseArgs({ options: { state: { type: "string", default: "data/watchdog.json" } } });
const { connection, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const P = pdas(tokenomics.programId);
const idl = (n: string) => JSON.parse(rf(fileURLToPath(new URL(`../../idls/${n}.json`, import.meta.url)), "utf8"));
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const TREASURY_LOCK = "Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa";
const DEV_WALLET = "DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy";

const multisigVaultEarly = () => process.env.EXPECTED_MULTISIG;
const alerts: string[] = [];
let now6: { sol: string; tok: string } | undefined;
const ok: string[] = [];
const expect = (cond: boolean, good: string, bad: string) => (cond ? ok.push(good) : alerts.push(bad));

async function programInfo(program: PublicKey) {
  const pd = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];
  const d = (await connection.getAccountInfo(pd))?.data;
  if (!d) return { slot: "missing", authority: "missing" };
  const slot = d.readBigUInt64LE(4).toString();
  const authority = d[12] === 1 ? new PublicKey(d.subarray(13, 45)).toBase58() : "none (immutable)";
  return { slot, authority };
}

// ── 1. Pump's programs: upgrades / authority changes since the last run ──
const prev = existsSync(values.state!) ? JSON.parse(readFileSync(values.state!, "utf8")) : {};
const now: Record<string, { slot: string; authority: string }> = {};
for (const [name, id] of [["pump", PUMP_PROGRAM], ["pump_amm", PUMP_AMM_PROGRAM], ["pump_fees", PUMP_FEES_PROGRAM]] as const) {
  now[name] = await programInfo(id);
  const was = prev.programs?.[name];
  if (!was) ok.push(`${name}: baseline recorded (deployed slot ${now[name].slot}, authority ${now[name].authority})`);
  else {
    expect(was.slot === now[name].slot, `${name}: not upgraded`, `${name} WAS UPGRADED (slot ${was.slot} → ${now[name].slot}) — re-run fork tests against the new code`);
    expect(was.authority === now[name].authority, `${name}: upgrade authority unchanged`, `${name} upgrade authority changed ${was.authority} → ${now[name].authority}`);
  }
}

// ── 2. Fee routing: sharing config pinned to the revenue PDA and locked ──
const fees: any = new Program(idl("pump_fees"), provider);
const sharing = sharingConfigOf(mint);
const sc: any = await fees.account.sharingConfig.fetchNullable(sharing);
if (!sc) alerts.push(`no fee-sharing config for ${mint.toBase58()} — creator fees are NOT routed to the revenue PDA`);
else {
  const sh = sc.shareholders.map((s: any) => `${s.address.toBase58()}:${s.shareBps}`);
  expect(sh.length === 1 && sh[0] === `${P.revenue.toBase58()}:10000`, "fee sharing: 100% → revenue PDA", `FEE SHAREHOLDERS CHANGED: ${sh.join(", ")}`);
  expect(sc.adminRevoked === true, "fee sharing: admin revoked (locked)", `fee sharing NOT locked (admin ${sc.admin.toBase58()} can change shares)`);
  expect(JSON.stringify(sc.status) === JSON.stringify({ active: {} }), "fee sharing: active", `fee sharing status ${JSON.stringify(sc.status)}`);
}
const pump: any = new Program(idl("pump"), provider);
const bc: any = await pump.account.bondingCurve.fetchNullable(PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM)[0]);
if (bc) expect(bc.creator.equals(sharing), "bonding curve creator = sharing config", `BONDING CURVE CREATOR CHANGED → ${bc.creator.toBase58()}`);
const tp = await tokenProgramOf(connection, mint);
const pool = canonicalPool(mint, tp);
const amm: any = new Program(idl("pump_amm"), provider);
const ps: any = await amm.account.pool.fetchNullable(pool.pool);
if (ps) expect(ps.coinCreator.equals(sharing), "PumpSwap pool coin_creator = sharing config", `POOL COIN CREATOR CHANGED → ${ps.coinCreator.toBase58()}`);

// ── 3. Our side ──
const c: any = await (tokenomics.account as any).config.fetch(P.config);
expect(c.treasury.toBase58() === TREASURY_LOCK, "treasury = canonical lock Ed77…", `treasury changed → ${c.treasury.toBase58()}`);
expect(c.devBeneficiary.toBase58() === DEV_WALLET, "dev wallet unchanged", `dev wallet now ${c.devBeneficiary.toBase58()} (only the dev can rotate it)`);
const ours = await programInfo(tokenomics.programId);
const locks = await programInfo(new PublicKey("3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE"));
if (ours.authority === "none (immutable)") ok.push("buyback_splitter: immutable");
// during the bake-in the upgrade authority is the multisig vault (48h time lock); anything else is an alert
else expect(!!multisigVaultEarly() && ours.authority === multisigVaultEarly(), `buyback_splitter: upgradeable only by the multisig vault until finalize (${ours.authority})`, `buyback_splitter upgrade authority is ${ours.authority}${multisigVaultEarly() ? `, expected the multisig vault ${multisigVaultEarly()} (or frozen)` : " — hand it to the multisig vault (launch.ts program-authority) or finalize"}`);
// token_locks stays upgradeable by the multisig vault (to add governance later). Any other
// authority, or ANY upgrade, is an alert: an upgrade could change the treasury rules.
const multisigVault = process.env.EXPECTED_MULTISIG;
expect(
  locks.authority !== "none (immutable)" && (!multisigVault || locks.authority === multisigVault),
  `token_locks: upgradeable only by the multisig vault (${locks.authority})`,
  `token_locks upgrade authority is ${locks.authority}${multisigVault ? `, expected the multisig vault ${multisigVault}` : ""}`,
);
now.token_locks = locks;
{
  const was = prev.programs?.token_locks;
  if (was) expect(was.slot === locks.slot, "token_locks: not upgraded", `token_locks WAS UPGRADED (slot ${was.slot} → ${locks.slot}) — check the treasury rules and the multisig proposal that did it`);
}
// Treasury lock: unlocks exactly 2028-01-01; authority = the multisig vault (or whoever it was
// handed to through a 7-day nomination). Read raw so layout changes don't break the check.
const lockInfo = await connection.getAccountInfo(new PublicKey(TREASURY_LOCK));
if (!lockInfo) alerts.push("treasury lock account missing");
else {
  const d = lockInfo.data;
  const unlock = Number(d.readBigInt64LE(120));
  expect(unlock === 1_830_297_600, "treasury lock: unlocks 2028-01-01 00:00 UTC", `treasury lock unlocks ${new Date(unlock * 1000).toISOString()} (expected 2028-01-01)`);
  const authority = new PublicKey(d.subarray(40, 72));
  const pending = new PublicKey(d.subarray(72, 104));
  const since = d.length >= 169 ? Number(d.readBigInt64LE(161)) : 0;
  if (!pending.equals(PublicKey.default))
    alerts.push(`treasury lock: hand-over NOMINATED → ${pending.toBase58()} (acceptable from ${new Date((since + 7 * 86_400) * 1000).toISOString()}) — verify this was intended`);
  const expected = process.env.EXPECTED_TREASURY_AUTHORITY ?? multisigVault;
  expect(!expected || authority.toBase58() === expected, `treasury lock authority: ${authority.toBase58()}`, `treasury lock authority is ${authority.toBase58()}, expected ${expected}`);
}

// ── 4. Squads multisig: configuration + any pending proposal (MULTISIG=<multisig address>) ──
if (process.env.MULTISIG) {
  const { inspect } = await import("../src/squads.ts");
  const i = await inspect(connection, new PublicKey(process.env.MULTISIG));
  const voters = i.members.filter((m) => m.vote).map((m) => m.key);
  const want = (process.env.EXPECTED_VOTERS ?? "").split(",").filter(Boolean);
  if (want.length) expect(voters.length === want.length && want.every((v) => voters.includes(v)), `multisig voters: ${voters.join(", ")}`, `MULTISIG VOTERS CHANGED: ${voters.join(", ")}`);
  const wantThreshold = Number(process.env.EXPECTED_THRESHOLD ?? 0);
  if (wantThreshold) expect(i.threshold === wantThreshold, `multisig threshold ${i.threshold}`, `MULTISIG THRESHOLD CHANGED: ${i.threshold} (expected ${wantThreshold})`);
  const minLock = Number(process.env.EXPECTED_MIN_TIMELOCK ?? "0");
  expect(i.timeLock >= minLock, `multisig: threshold ${i.threshold}, time lock ${i.timeLock}s`, `multisig time lock is ${i.timeLock}s (expected ≥ ${minLock}s)`);
  for (const p of i.pending) alerts.push(`multisig proposal #${p.index} is ${p.status} — review it in app.squads.so before its time lock expires`);
}

// ── 4b. Guardian: the no-time-lock multisig that can veto roots / switch off bot keys in time ──
{
  const cg: any = await (tokenomics.account as any).config.fetch(P.config);
  const wantG = process.env.EXPECTED_GUARDIAN;
  if (wantG) expect(cg.guardian.toBase58() === wantG, `guardian = ${wantG}`, `GUARDIAN CHANGED → ${cg.guardian.toBase58()} (expected ${wantG})`);
  if (process.env.GUARDIAN_MULTISIG) {
    const { inspect } = await import("../src/squads.ts");
    const g = await inspect(connection, new PublicKey(process.env.GUARDIAN_MULTISIG));
    const voters = g.members.filter((m) => m.vote).map((m) => m.key);
    const want = (process.env.EXPECTED_VOTERS ?? "").split(",").filter(Boolean);
    if (want.length) expect(voters.length === want.length && want.every((v) => voters.includes(v)), `guardian voters: ${voters.join(", ")}`, `GUARDIAN VOTERS CHANGED: ${voters.join(", ")}`);
    const wantThreshold = Number(process.env.EXPECTED_THRESHOLD ?? 0);
    if (wantThreshold) expect(g.threshold === wantThreshold, `guardian threshold ${g.threshold}`, `GUARDIAN THRESHOLD CHANGED: ${g.threshold}`);
    expect(g.timeLock === 0, "guardian: no time lock (can act inside a veto window)", `guardian has a ${g.timeLock}s time lock — it can no longer veto roots in time`);
    for (const p of g.pending) alerts.push(`guardian proposal #${p.index} is ${p.status} — guardian actions are immediate: confirm it was intended`);
  }
  for (const [role, key] of [["keeper", cg.keeper], ["publisher", cg.publisher]] as const)
    if (key.equals(PublicKey.default)) alerts.push(`${role} key is DISABLED (guardian/admin) — rotate in a new key with set_roles once the cause is fixed`);
}

// ── 5. Every open reward root: re-derive it from its public data file ──
{
  const { verifyDistribution, gatewayUrl } = await import("../src/verify-root.ts");
  const nowTs = Math.floor(Date.now() / 1000);
  const dists: any[] = await (tokenomics.account as any).distribution.all();
  const { KIND_NAMES, KIND_HOURLY } = await import("../src/chain.ts");
  const cfgW: any = await (tokenomics.account as any).config.fetch(P.config);
  for (const { publicKey, account: d } of dists) {
    if (Number(d.claimDeadline) < nowTs) continue;
    const label = `${KIND_NAMES[d.kind] ?? `kind ${d.kind}`} epoch ${d.epoch}`;
    const inWindow = nowTs < Number(d.claimsOpenAt);
    // hourly roots are only worth re-checking while they can still be vetoed (keeps IPFS traffic low)
    if (d.kind === KIND_HOURLY && !inWindow) continue;
    const deadline = new Date(Number(d.claimsOpenAt) * 1000).toISOString();
    const uri = Buffer.from(d.dataUri).toString("utf8").replace(/\0+$/, "");
    let issues: string[];
    try {
      const file = await (await fetch(gatewayUrl(uri), { signal: AbortSignal.timeout(20_000) })).json();
      issues = verifyDistribution(
        {
          kind: d.kind, epoch: BigInt(d.epoch.toString()), root: Buffer.from(d.merkleRoot).toString("hex"),
          numLeaves: d.numLeaves, totalSol: BigInt(d.totalSol.toString()), totalTokens: BigInt(d.totalTokens.toString()),
        },
        file,
        {
          maxLeafShareBps: Number(process.env.MAX_LEAF_SHARE_BPS ?? "2500"),
          // hourly roots may top up the keeper / publisher gas wallets, capped
          capped: d.kind === KIND_HOURLY ? new Map([cfgW.keeper, cfgW.publisher].map((k: PublicKey) => [k.toBase58(), BigInt(Math.round(Number(process.env.BOT_TOPUP_MAX_SOL ?? "0.05") * 1e9))])) : undefined,
        },
      );
      const { recomputeDaily, recomputeWeekly, checkCarryChain } = await import("../src/recompute.ts");
      const { KIND_DAILY, KIND_WEEKLY } = await import("../src/chain.ts");
      // daily / weekly: the payouts must follow exactly from the signed feed embedded in the file
      if (d.kind === KIND_DAILY && process.env.CONNECTS_FEED_SIGNER) issues.push(...recomputeDaily(file, process.env.CONNECTS_FEED_SIGNER));
      if (d.kind === KIND_WEEKLY && process.env.GAME_FEED_SIGNER) issues.push(...recomputeWeekly(file, process.env.GAME_FEED_SIGNER));
      // hourly SOL is for holders: carried-over amounts must chain from the previous root, and the
      // 10 largest claimants must really hold a meaningful part of the balance they were paid for
      if (d.kind === KIND_HOURLY) {
        const from = file.params?.carriedFromEpoch;
        let previous: any = null;
        if (from != null) {
          const pd: any = await (tokenomics.account as any).distribution.fetchNullable(P.distribution(KIND_HOURLY, BigInt(from)), "confirmed");
          if (pd) previous = await (await fetch(gatewayUrl(Buffer.from(pd.dataUri).toString("utf8").replace(/\0+$/, "")), { signal: AbortSignal.timeout(20_000) })).json();
        }
        issues.push(...checkCarryChain(file, previous));
        const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
        const tp = (await connection.getAccountInfo(mint))!.owner;
        const carried: Record<string, string> = file.params?.carriedIn ?? {};
        const twab = new Map<string, bigint>((file.params?.scores ?? []).map((x: any) => [x.wallet, BigInt(x.twab)]));
        const top = [...file.leaves].sort((a: any, b: any) => Number(BigInt(b.sol) - BigInt(a.sol))).slice(0, 10);
        const botKeys = new Set([cfgW.keeper.toBase58(), cfgW.publisher.toBase58()]);
        let thin = 0;
        for (const l of top) {
          if (botKeys.has(l.claimant) || BigInt(l.sol) <= BigInt(carried[l.claimant] ?? "0")) continue;
          if (!twab.has(l.claimant)) {
            issues.push(`top claimant ${l.claimant} was paid for this hour but has no score in the file`);
            continue;
          }
          const bal = await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, new PublicKey(l.claimant), true, tp)).catch(() => null);
          const held = bal ? BigInt(bal.value.amount) : 0n;
          // honest holders may sell after the hour, so one or two thin wallets are fine; a payout
          // spread across fake wallets shows up as several holding (almost) nothing
          if (held * 100n < twab.get(l.claimant)!) thin++;
        }
        if (thin >= 3) issues.push(`${thin} of the 10 largest claimants hold <1% of the balance they were paid for`);
      }
    } catch (e) {
      issues = [`could not fetch/parse data file ${uri}: ${(e as Error).message}`];
    }
    if (issues.length === 0) ok.push(`${label}: root verified against ${uri}${inWindow ? ` (claims open ${deadline})` : ""}`);
    else
      alerts.push(
        `${label} (${publicKey.toBase58()}) FAILED verification: ${issues.slice(0, 5).join("; ")}` +
          (inWindow ? ` — REVOKE via the GUARDIAN multisig before ${deadline} (launch.ts guardian-revoke), and disable the publisher` : " — claims already open; disable the publisher via the guardian"),
      );
  }
}

// ── 6. Buyback execution quality since the last run (catches a misbehaving keeper) ──
{
  const c6: any = await (tokenomics.account as any).config.fetch(P.config);
  const sol = BigInt(c6.totalSolSwapped.toString());
  const tok = BigInt(c6.totalTokensBought.toString());
  const last = prev.buybacks as { sol: string; tok: string } | undefined;
  now6 = { sol: sol.toString(), tok: tok.toString() };
  if (last && c6.graduated) {
    const dSol = sol - BigInt(last.sol);
    const dTok = tok - BigInt(last.tok);
    if (dSol > 0n && dTok > 0n) {
      try {
        const { tokenPrice } = await import("../src/price.ts");
        const ref = await tokenPrice(provider, tokenomics, mint); // lamports per raw token (30-min median)
        const paid = Number(dSol) / Number(dTok);
        const worseBps = Math.round(((paid - ref.lamportsPerRaw) / ref.lamportsPerRaw) * 10_000);
        const maxWorse = Number(process.env.MAX_BUYBACK_OVERPAY_BPS ?? "600"); // fees ~1.2% + impact ~2% + slack
        expect(
          worseBps <= maxWorse,
          `buybacks since last run: ${Number(dSol) / 1e9} SOL at ${worseBps} bps vs oracle median`,
          `BUYBACKS PAYING ${(worseBps / 100).toFixed(2)}% ABOVE the oracle median (${Number(dSol) / 1e9} SOL since last run) — possible keeper compromise: switch the keeper off via the guardian (launch.ts guardian-disable --role keeper)`,
        );
      } catch (e) {
        ok.push(`buyback quality not checked: ${(e as Error).message}`);
      }
    }
  }
}

// ── 7. Bot health (all from chain state, so the watchdog can run on a different machine) ──
let revenueNow: string | undefined;
{
  const c7: any = await (tokenomics.account as any).config.fetch(P.config);
  const minKeeper = Number(process.env.MIN_KEEPER_SOL ?? "0.5");
  const minPublisher = Number(process.env.MIN_PUBLISHER_SOL ?? "0.1");
  const kb = c7.keeper.equals(PublicKey.default) ? Infinity : (await connection.getBalance(c7.keeper)) / 1e9;
  const pb = c7.publisher.equals(PublicKey.default) ? Infinity : (await connection.getBalance(c7.publisher)) / 1e9;
  expect(kb >= minKeeper, `keeper wallet ${kb.toFixed(3)} SOL`, `KEEPER WALLET LOW: ${kb.toFixed(4)} SOL (< ${minKeeper}) — top up ${c7.keeper.toBase58()} or the every-minute pipeline stops`);
  expect(pb >= minPublisher, `publisher wallet ${pb.toFixed(3)} SOL`, `publisher wallet low: ${pb.toFixed(4)} SOL (< ${minPublisher}) — top up ${c7.publisher.toBase58()}`);
  if (c7.graduated) {
    // the pipeline records an oracle sample every minute after graduation
    const [oraclePda] = PublicKey.findProgramAddressSync([Buffer.from("oracle")], tokenomics.programId);
    const o: any = await (tokenomics.account as any).priceOracle.fetchNullable(oraclePda);
    const last = o ? Math.max(0, ...o.obs.slice(0, o.count).map((x: any) => Number(x.ts))) : 0;
    const age = (await chainNow(connection)).time - last;
    const maxAge = Number(process.env.MAX_ORACLE_AGE_SECS ?? "600");
    expect(age <= maxAge, `keeper pipeline alive: last oracle sample ${age}s ago`, `KEEPER PIPELINE STALLED: last oracle sample ${last ? `${Math.round(age / 60)} min` : "never"} ago (> ${maxAge / 60} min) — check the keeper server (systemctl status tokenomics-pipeline.timer)`);
  }
  // hourly holder SOL: once started, a root should land every hour
  const lastHourly = Number(c7.lastPublishedAt[2]);
  if (lastHourly > 0) {
    const ago = Math.floor(Date.now() / 1000) - lastHourly;
    const maxGap = Number(process.env.MAX_HOURLY_GAP_SECS ?? String(3 * 3600));
    expect(ago <= maxGap, `hourly SOL rewards: last root ${Math.round(ago / 60)} min ago`, `HOURLY REWARDS STALLED: last root ${Math.round(ago / 3600)}h ago — check the publisher server (systemctl status tokenomics-hourly.timer)`);
  }
  // creator fees should be split within minutes; unsplit revenue that keeps growing = crank stalled
  const rev = BigInt(await connection.getBalance(P.revenue));
  revenueNow = rev.toString();
  const stall = BigInt(Math.round(Number(process.env.REVENUE_STALL_SOL ?? "1") * 1e9));
  const prevRev = prev.revenue ? BigInt(prev.revenue) : undefined;
  if (c7.treasury.toBase58() !== "11111111111111111111111111111111")
    expect(!(rev > stall && prevRev !== undefined && rev >= prevRev), "revenue PDA being split", `revenue PDA holds ${Number(rev) / 1e9} SOL and is not being split — check the keeper crank`);
}

// ── 8. Bought tokens must not sit in the buyback vault (routing runs every minute) ──
let buybackTokNow: string | undefined;
{
  const { ata, tokenAmount } = await import("../src/chain.ts");
  const tpb = await tokenProgramOf(connection, mint);
  const bal = await tokenAmount(connection, ata(P.buyback, mint, tpb));
  buybackTokNow = bal.toString();
  const was = prev.buybackTokens ? BigInt(prev.buybackTokens) : 0n;
  expect(!(bal > 0n && was > 0n), "buyback vault: no unrouted tokens", `${bal} project tokens have sat in the buyback vault since the last check — route_bought_tokens is failing (check the keeper crank)`);
}

// ── report ──
mkdirSync(dirname(values.state!), { recursive: true });
writeFileSync(values.state!, JSON.stringify({ programs: now, buybacks: now6, revenue: revenueNow, buybackTokens: buybackTokNow, checkedAt: new Date().toISOString() }, null, 2));
for (const o of ok) console.log(`OK     ${o}`);
for (const a of alerts) console.log(`ALERT  ${a}`);
if (alerts.length && process.env.ALERT_WEBHOOK_URL) {
  await fetch(process.env.ALERT_WEBHOOK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: `🚨 tokenomics watchdog:\n${alerts.map((a) => `• ${a}`).join("\n")}` }),
  })
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    })
    .catch((e) => console.error(`ALERT WEBHOOK FAILED: ${(e as Error).message} — alerts above were NOT delivered`));
}
process.exit(alerts.length ? 1 : 0);
