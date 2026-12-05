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
let verifiedNow: Record<string, string> | undefined;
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
  // data files come from a publisher-chosen URI: only ipfs:// / ar:// / https://, and never more
  // than MAX_DATA_FILE_BYTES (a huge file must not be able to crash the watchdog before it alerts)
  const MAX_FILE = Number(process.env.MAX_DATA_FILE_BYTES ?? String(64 * 1024 * 1024));
  const fetchData = async (u: string): Promise<any> => {
    // plain http only for a local test server
    const localOk = /127\.0\.0\.1|localhost/.test(connection.rpcEndpoint) && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u);
    if (!localOk && !/^(ipfs:\/\/|ar:\/\/|https:\/\/)/.test(u)) throw new Error(`data URI scheme not allowed: ${u.slice(0, 40)}`);
    const r = await fetch(gatewayUrl(u), { signal: AbortSignal.timeout(20_000) });
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
    if (Number(r.headers.get("content-length") ?? 0) > MAX_FILE) throw new Error("data file too large");
    const chunks: Uint8Array[] = [];
    let n = 0;
    for await (const c of r.body as any) {
      n += c.length;
      if (n > MAX_FILE) throw new Error("data file too large");
      chunks.push(c);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
  // pins the watchdog owns (never read from the publisher's file)
  const { rewardExclusions, tokenProgramOf: tpo } = await import("../src/chain.ts");
  const tpW = await tpo(connection, mint);
  if (!process.env.SQUADS_VAULT && process.env.EXPECTED_MULTISIG) process.env.SQUADS_VAULT = process.env.EXPECTED_MULTISIG;
  const requiredExcluded = rewardExclusions(P, mint, tpW, undefined);
  const decimals = (await connection.getTokenSupply(mint, "confirmed")).value.decimals;
  const minHoldingRaw = BigInt(Math.round(Number(process.env.DAILY_MIN_HOLDING_TOKENS || "1000") * 10 ** decimals));
  const minSolPayout = BigInt(Math.round(Number(process.env.HOURLY_MIN_SOL || "0.001") * 1e9));
  let maxPerWalletRaw: bigint | undefined;
  if (process.env.DAILY_MAX_PER_WALLET_USD) {
    try {
      const { tokenUsd } = await import("../src/price.ts");
      maxPerWalletRaw = (await tokenUsd(provider, tokenomics, mint)).usdToRaw(Number(process.env.DAILY_MAX_PER_WALLET_USD));
    } catch {
      maxPerWalletRaw = undefined; // no price right now: that one pin is skipped this run
    }
  }
  const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
  // all of an owner's token accounts for the mint (the snapshot aggregates them the same way);
  // undefined = couldn't check (RPC error) — never counted as "holds nothing"
  const heldNow = async (w: string): Promise<bigint | undefined> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await connection.getTokenAccountsByOwner(new PublicKey(w), { mint }, "confirmed");
        return r.value.reduce((a: bigint, x: any) => a + x.account.data.readBigUInt64LE(64), 0n);
      } catch {
        await new Promise((res) => setTimeout(res, 1500));
      }
    }
    return undefined;
  };
  void getAssociatedTokenAddressSync;
  const verified: Record<string, string> = { ...(prev.verified ?? {}) }; // root account → verified root hash
  verifiedNow = verified;
  for (const { publicKey, account: d } of dists) {
    if (Number(d.claimDeadline) < nowTs) continue;
    const label = `${KIND_NAMES[d.kind] ?? `kind ${d.kind}`} epoch ${d.epoch}`;
    const inWindow = nowTs < Number(d.claimsOpenAt);
    // hourly roots are only worth re-checking while they can still be vetoed (keeps IPFS traffic low)
    if (d.kind === KIND_HOURLY && !inWindow) continue;
    // a root verified once doesn't change: outside its veto window, don't re-fetch it every run
    const rootHex = Buffer.from(d.merkleRoot).toString("hex");
    if (!inWindow && verified[publicKey.toBase58()] === rootHex) continue;
    const deadline = new Date(Number(d.claimsOpenAt) * 1000).toISOString();
    const uri = Buffer.from(d.dataUri).toString("utf8").replace(/\0+$/, "");
    let issues: string[];
    try {
      const file = await fetchData(uri);
      issues = verifyDistribution(
        {
          kind: d.kind, epoch: BigInt(d.epoch.toString()), root: Buffer.from(d.merkleRoot).toString("hex"),
          numLeaves: d.numLeaves, totalSol: BigInt(d.totalSol.toString()), totalTokens: BigInt(d.totalTokens.toString()),
        },
        file,
        {
          // every kind is now recomputed exactly from its inputs (scores / signed feeds) and the
          // payees' on-chain balances are checked, so a big honest share isn't an alarm by itself
          maxLeafShareBps: Number(process.env.MAX_LEAF_SHARE_BPS ?? "10000"),
          // hourly roots may top up the keeper / publisher gas wallets, capped
          capped: d.kind === KIND_HOURLY ? new Map([cfgW.keeper, cfgW.publisher].map((k: PublicKey) => [k.toBase58(), BigInt(Math.round(Number(process.env.BOT_TOPUP_MAX_SOL ?? "0.05") * 1e9))])) : undefined,
        },
      );
      const { recomputeDaily, recomputeWeekly, recomputeHourly, checkCarryChain } = await import("../src/recompute.ts");
      const { KIND_DAILY, KIND_WEEKLY } = await import("../src/chain.ts");
      const pins = { minHoldingRaw, requiredExcluded, maxPerWalletRaw };
      const total = file.leaves.reduce((a: bigint, l: any) => a + BigInt(d.kind === KIND_HOURLY ? l.sol : l.tokens), 0n);
      // A payee who now holds almost none of the balance it was paid for: honest holders may sell
      // afterwards, so one or two are fine; a payout aimed at fake wallets shows up as several, or as
      // one big one.
      const thinCheck = async (claimed: Map<string, bigint>, leaves: any[], amountOf: (l: any) => bigint) => {
        const top = [...leaves].sort((a, b) => (amountOf(b) > amountOf(a) ? 1 : -1)).slice(0, 10);
        let thin = 0;
        let unchecked = 0;
        for (const l of top) {
          const c = claimed.get(l.claimant);
          if (c === undefined || c <= 0n) {
            issues.push(`payee ${l.claimant} has no recorded balance in the file`);
            continue;
          }
          const held = await heldNow(l.claimant);
          if (held === undefined) {
            unchecked++;
            continue;
          }
          if (held * 10n < c) {
            thin++;
            if (total > 0n && amountOf(l) * 10n >= total) issues.push(`payee ${l.claimant} takes ≥10% of this root but holds <10% of the balance it was paid for`);
          }
        }
        if (thin >= 3) issues.push(`${thin} of the 10 largest payees hold <10% of the balance they were paid for`);
        if (unchecked) ok.push(`${unchecked} payee balance(s) couldn't be read (RPC) — rechecked next run`);
      };
      if (d.kind === KIND_WEEKLY) {
        // weekly game tokens: only with the game's feed configured; recomputed exactly from it
        if (!process.env.GAME_FEED_SIGNER) issues.push("a weekly root was published but GAME_FEED_SIGNER isn't set — the game's weekly payouts aren't live, so no weekly root is expected");
        else issues.push(...recomputeWeekly(file, process.env.GAME_FEED_SIGNER, pins));
      }
      if (d.kind === KIND_DAILY) {
        if (!process.env.CONNECTS_FEED_SIGNER) issues.push("a daily root was published but CONNECTS_FEED_SIGNER isn't set on the watchdog — it can't verify the airdrop");
        else {
          issues.push(...recomputeDaily(file, process.env.CONNECTS_FEED_SIGNER, pins));
          const h: Record<string, any> = file.params?.holdings ?? {};
          await thinCheck(new Map(Object.entries(h).map(([w, v]) => [w, BigInt(v.holding ?? "0")])), file.leaves, (l) => BigInt(l.tokens));
        }
      }
      if (d.kind === KIND_HOURLY) {
        // carry-over must chain from the previous root (epoch − 1)
        const epoch = BigInt(d.epoch.toString());
        let previous: any = null;
        if (epoch > 1n) {
          const pd: any = await (tokenomics.account as any).distribution.fetchNullable(P.distribution(KIND_HOURLY, epoch - 1n), "confirmed");
          if (pd) previous = await fetchData(Buffer.from(pd.dataUri).toString("utf8").replace(/\0+$/, ""));
        }
        issues.push(...checkCarryChain(file, previous, { epoch, minSolPayout }));
        // the holder payouts must follow exactly from the scores (then the scores are checked on-chain)
        issues.push(...recomputeHourly(file, { minSolPayout, botTopUpMax: BigInt(Math.round(Number(process.env.BOT_TOPUP_MAX_SOL ?? "0.05") * 1e9)), botKeys: [cfgW.keeper.toBase58(), cfgW.publisher.toBase58()] }));
        // the scores' balances must match the chain: a top payee's end-of-hour balance can't be far
        // above what it holds now, and its hour-average can't exceed twice its balance (a wallet
        // can't average more than it ever held; small slack for buys/sells right at the edges)
        {
          const sc: any[] = file.params?.scores ?? [];
          const bySol = [...file.leaves].filter((l: any) => sc.some((x) => x.wallet === l.claimant)).sort((a: any, b: any) => (BigInt(b.sol) > BigInt(a.sol) ? 1 : -1)).slice(0, 10);
          let inflated = 0;
          for (const l of bySol) {
            const x = sc.find((y) => y.wallet === l.claimant);
            const held = await heldNow(l.claimant);
            if (held === undefined) continue;
            const end = BigInt(x.endBalance);
            const top = end > held ? end : held;
            if (BigInt(x.twab) > top * 2n || end > held * 10n + 1n) inflated++;
          }
          if (inflated >= 2) issues.push(`${inflated} of the top payees have scored balances that don't match what they hold on-chain`);
        }
        const botKeys = new Set([cfgW.keeper.toBase58(), cfgW.publisher.toBase58()]);
        const carried: Record<string, string> = file.params?.carriedIn ?? {};
        // the SOL paid for THIS hour (beyond verified carry-over) must go to wallets that hold
        const fresh = file.leaves.filter((l: any) => !botKeys.has(l.claimant) && BigInt(l.sol) > BigInt(carried[l.claimant] ?? "0"));
        await thinCheck(new Map((file.params?.scores ?? []).map((x: any) => [x.wallet, BigInt(x.twab)])), fresh, (l) => BigInt(l.sol));
        // a sudden switch to different wallets: most of this hour's SOL to wallets that earned
        // nothing in the previous hour (the scored set barely changes hour to hour)
        if (previous) {
          const prevScored = new Set<string>((previous.params?.scores ?? []).map((x: any) => x.wallet));
          // honest holders silently left out: the scored set can't collapse from one hour to the next
          const nowScored = (file.params?.scores ?? []).length;
          if (prevScored.size >= 10 && nowScored * 2 < prevScored.size) issues.push(`only ${nowScored} wallets scored this hour vs ${prevScored.size} the previous hour — holders may have been left out`);
          if (prevScored.size >= 30) {
            const freshSol = fresh.reduce((a: bigint, l: any) => a + BigInt(l.sol), 0n);
            const newSol = fresh.filter((l: any) => !prevScored.has(l.claimant)).reduce((a: bigint, l: any) => a + BigInt(l.sol), 0n);
            if (freshSol > 0n && newSol * 2n > freshSol) issues.push(`${(Number((newSol * 1000n) / freshSol) / 10).toFixed(1)}% of this hour's SOL goes to wallets that were not scored the previous hour`);
          }
        }
      }
    } catch (e) {
      issues = [`could not fetch/parse data file ${uri.slice(0, 120)}: ${String((e as Error).message).slice(0, 120)}`];
    }
    if (issues.length === 0) {
      ok.push(`${label}: root verified against ${uri}${inWindow ? ` (claims open ${deadline})` : ""}`);
      if (!inWindow) verified[publicKey.toBase58()] = rootHex;
    }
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
for (const o of ok) console.log(`OK     ${o}`);
for (const a of alerts) console.log(`ALERT  ${a}`);
let delivered = alerts.length === 0 || !process.env.ALERT_WEBHOOK_URL;
// Daily heartbeat: one "all checks ran" message a day, so a silent watchdog (dead server, broken
// timer) is itself noticed — no message for a day means something is wrong.
let heartbeatSent = false;
if (!alerts.length && process.env.ALERT_WEBHOOK_URL && Date.now() - Number(prev.heartbeatAt ?? 0) > 24 * 3600_000) {
  heartbeatSent = await fetch(process.env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: `💚 tokenomics watchdog heartbeat: ${ok.length} checks OK. (One of these a day; if it stops, check the watchdog server.)` }), signal: AbortSignal.timeout(15_000) })
    .then((r) => r.ok, () => false);
}
if (alerts.length && process.env.ALERT_WEBHOOK_URL) {
  // Discord messages are capped at 2000 characters: send in chunks
  const lines = alerts.map((a) => `• ${a.slice(0, 1800)}`);
  const chunks: string[] = [];
  for (const l of lines) {
    if (!chunks.length || chunks[chunks.length - 1].length + l.length > 1900) chunks.push("🚨 tokenomics watchdog:");
    chunks[chunks.length - 1] += `\n${l}`;
  }
  delivered = true;
  for (const content of chunks) {
    await fetch(process.env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content }), signal: AbortSignal.timeout(15_000) })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
      })
      .catch((e) => {
        delivered = false;
        console.error(`ALERT WEBHOOK FAILED: ${(e as Error).message} — alerts above were NOT delivered`);
      });
  }
}
// External dead-man's switch (e.g. a free healthchecks.io check): pinged every run, with /fail
// when there are alerts. If pings stop — server down, timer broken — that service alerts you.
if (process.env.HEARTBEAT_URL)
  await fetch(`${process.env.HEARTBEAT_URL.replace(/\/$/, "")}${alerts.length ? "/fail" : ""}`, { signal: AbortSignal.timeout(10_000) }).catch(() => {});
// Advance the baseline (program slots/authorities, buyback totals) only once the alerts reached
// someone; otherwise the next run sees the same change and alerts again.
if (delivered) {
  mkdirSync(dirname(values.state!), { recursive: true });
  writeFileSync(values.state!, JSON.stringify({ programs: now, buybacks: now6, revenue: revenueNow, buybackTokens: buybackTokNow, verified: verifiedNow ?? prev.verified, heartbeatAt: heartbeatSent ? Date.now() : prev.heartbeatAt, checkedAt: new Date().toISOString() }, null, 2));
}
process.exit(alerts.length ? 1 : 0);
