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
import { canonicalPool, chainNow, connect, env, pdas, spendableLamports, tokenProgramOf } from "../src/chain.ts";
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
// Egg shop (if deployed): upgradeable only by the multisig vault (or frozen), shop admin = vault
{
  const EGG = new PublicKey("2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB");
  if (await connection.getAccountInfo(EGG)) {
    const eggs = await programInfo(EGG);
    expect(eggs.authority === "none (immutable)" || (!!multisigVault && eggs.authority === multisigVault), `egg_shop: upgradeable only by the multisig vault (${eggs.authority})`, `egg_shop upgrade authority is ${eggs.authority}${multisigVault ? `, expected the multisig vault ${multisigVault}` : ""}`);
    const shop = await connection.getAccountInfo(PublicKey.findProgramAddressSync([Buffer.from("shop")], EGG)[0]);
    if (shop && multisigVault) {
      const admin = new PublicKey(shop.data.subarray(8, 40)).toBase58();
      expect(admin === multisigVault, "egg shop admin = multisig vault", `EGG SHOP ADMIN is ${admin}, expected the multisig vault`);
    }
    // $5 eggs need the keeper's price records; without them the shop refuses to sell
    const feed = await connection.getAccountInfo(PublicKey.findProgramAddressSync([Buffer.from("price_feed")], EGG)[0]);
    if (feed) {
      const last = Math.max(...Array.from({ length: 16 }, (_, i) => Number(feed.data.readBigInt64LE(8 + i * 24))));
      const mins = Math.round((Date.now() / 1000 - last) / 60);
      expect(mins <= 30, `egg shop price recorded ${mins} min ago`, `egg shop: no price recorded for ${mins} min, so eggs can't be sold (is the keeper running?)`);
      const now = Math.floor(Date.now() / 1000);
      let recent = 0;
      for (let i = 0; i < feed.data[8 + 16 * 24 + 1]; i++) {
        const ts = Number(feed.data.readBigInt64LE(8 + i * 24));
        if (ts <= now && now - ts <= 3600) recent++;
      }
      expect(recent >= 6, `egg shop has ${recent} prices in the last hour`, `egg shop: only ${recent} prices in the last hour, so eggs can't be sold until the keeper records 6`);
    } else {
      expect(false, "egg shop price feed present", "egg shop: price feed GUTwFCPvLF7wvhH4Aqy8hy8qHAwX9ANLzn6ohwjzSSHY is missing, so eggs can't be sold");
    }
    const was = prev.programs?.egg_shop;
    if (was) expect(was.slot === eggs.slot, "egg_shop: not upgraded", `egg_shop WAS UPGRADED (slot ${was.slot} → ${eggs.slot})`);
    now.egg_shop = eggs;
  }
}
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

try {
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

} catch (e) {
  alerts.push(`multisig / guardian checks could not run: ${String((e as Error).message).slice(0, 200)}`);
}

// ── 5. Every open reward root: re-derive it from its public data file ──
try {
  const { verifyDistribution, gatewayUrl } = await import("../src/verify-root.ts");
  const { recomputeDaily, recomputeWeekly, recomputeHourly, checkCarryChain } = await import("../src/recompute.ts");
  const { KIND_NAMES, KIND_HOURLY, KIND_DAILY, KIND_WEEKLY, rewardExclusions, tokenProgramOf: tpo } = await import("../src/chain.ts");
  const nowTs = Math.floor(Date.now() / 1000);
  const cfgW: any = await (tokenomics.account as any).config.fetch(P.config);
  // Look up recent roots directly by address (no "list all accounts" call, which many RPC
  // providers' free tiers refuse): the last epochs of each kind that can still be open.
  const RECENT = [14, 35, 4]; // weekly (90-day window ≈ 13 roots), daily (30-day window), hourly (veto window only)
  const want: { kind: number; epoch: bigint; pda: PublicKey }[] = [];
  for (let k = 0; k < 3; k++) {
    const last = BigInt(cfgW.lastEpoch[k].toString());
    for (let e = last; e >= 1n && e > last - BigInt(RECENT[k]); e--) want.push({ kind: k, epoch: e, pda: P.distribution(k, e) });
  }
  const dists: any[] = [];
  for (let i = 0; i < want.length; i += 100) {
    const chunk = want.slice(i, i + 100);
    const infos = await connection.getMultipleAccountsInfo(chunk.map((w) => w.pda), "confirmed");
    infos.forEach((info, j) => {
      if (info) dists.push({ publicKey: chunk[j].pda, account: (tokenomics.coder.accounts as any).decode("distribution", info.data) });
    });
  }
  const challenge = (k: number) => Number(cfgW.params.challengePeriod[k]);
  // data files come from a publisher-chosen URI: only ipfs:// / ar:// / https:// (plain http only for
  // a local test chain), no redirects, at most MAX_DATA_FILE_BYTES, retried on transient errors
  const MAX_FILE = Number(process.env.MAX_DATA_FILE_BYTES ?? String(64 * 1024 * 1024));
  const fetchOnce = async (u: string): Promise<any> => {
    const localOk = /127\.0\.0\.1|localhost/.test(connection.rpcEndpoint) && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u);
    if (!localOk && !/^(ipfs:\/\/|ar:\/\/|https:\/\/)/.test(u)) throw new Error(`data URI scheme not allowed: ${u.slice(0, 40)}`);
    const r = await fetch(gatewayUrl(u), { signal: AbortSignal.timeout(20_000), redirect: "error" });
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
    if (Number(r.headers.get("content-length") ?? 0) > MAX_FILE) throw new Error("data file too large");
    const chunks: Uint8Array[] = [];
    let n = 0;
    for await (const c of r.body as any) {
      n += c.length;
      if (n > MAX_FILE) throw new Error("data file too large");
      chunks.push(c);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("data file is not valid JSON");
    }
  };
  const fetchData = async (u: string): Promise<any> => {
    for (let i = 0; ; i++) {
      try {
        return await fetchOnce(u);
      } catch (e) {
        if (i >= 2 || /not allowed|too large|not valid JSON/.test(String((e as Error).message))) throw e;
        await new Promise((res) => setTimeout(res, 3000));
      }
    }
  };
  const uriOf = (acct: any) => Buffer.from(acct.dataUri).toString("utf8").replace(/\0+$/, "");
  // pins the watchdog owns (never read from the publisher's file)
  const tpW = await tpo(connection, mint);
  if (!process.env.SQUADS_VAULT && process.env.EXPECTED_MULTISIG) process.env.SQUADS_VAULT = process.env.EXPECTED_MULTISIG;
  const { personalLocks, unknownLocks } = await import("../src/locks.ts");
  const locks = personalLocks();
  const requiredExcluded = [...rewardExclusions(P, mint, tpW, undefined), ...(process.env.REQUIRED_EXCLUDED ?? "").split(",").map((x) => x.trim()).filter(Boolean)];
  // read supply/decimals from the mint account itself (getTokenSupply is an "indexed" call some
  // free RPCs refuse); same layout in SPL Token and Token-2022: supply u64 @36, decimals u8 @44
  const mintData = (await connection.getAccountInfo(mint, "confirmed"))!.data;
  const supplyInfo = { amount: mintData.readBigUInt64LE(36).toString(), decimals: mintData[44] };
  const supply = BigInt(supplyInfo.amount);
  const minHoldingRaw = BigInt(Math.round(Number(process.env.DAILY_MIN_HOLDING_TOKENS || "1000") * 10 ** supplyInfo.decimals));
  const minSolPayout = BigInt(Math.round(Number(process.env.HOURLY_MIN_SOL || "0.001") * 1e9));
  const hourlyMaxShare = Number(process.env.HOURLY_MAX_SHARE_BPS || "10000");
  const launchTs = process.env.LAUNCH_TS ? Number(process.env.LAUNCH_TS) : undefined;
  const botTopUpMax = BigInt(Math.round(Number(process.env.BOT_TOPUP_MAX_SOL ?? "0.05") * 1e9));
  const botKeys = [cfgW.keeper.toBase58(), cfgW.publisher.toBase58()];
  let maxPerWalletRaw: bigint | undefined;
  if (process.env.DAILY_MAX_PER_WALLET_USD) {
    try {
      const { tokenUsd } = await import("../src/price.ts");
      maxPerWalletRaw = (await tokenUsd(provider, tokenomics, mint)).usdToRaw(Number(process.env.DAILY_MAX_PER_WALLET_USD));
    } catch {
      maxPerWalletRaw = undefined; // no price right now: that one pin is skipped this run
    }
  }
  // all of an owner's token accounts for the mint (the snapshot aggregates them the same way),
  // cached for this run; undefined = couldn't check (RPC error) — never counted as "holds nothing"
  const heldCache = new Map<string, bigint | undefined>();
  const heldNow = async (w: string): Promise<bigint | undefined> => {
    if (heldCache.has(w)) return heldCache.get(w);
    let v: bigint | undefined;
    for (let attempt = 0; attempt < 3 && v === undefined; attempt++) {
      try {
        const r = await connection.getTokenAccountsByOwner(new PublicKey(w), { mint }, "confirmed");
        let sum: bigint = r.value.reduce((a: bigint, x: any) => a + x.account.data.readBigUInt64LE(64), 0n);
        // plus what it holds in its listed personal locks, exactly as the publisher counts it
        for (const k of locks.filter((k) => k.wallet === w)) {
          const a = await connection.getAccountInfo(new PublicKey(k.account), "confirmed");
          const inLock = a && new PublicKey(a.data.subarray(32, 64)).toBase58() === k.lock && new PublicKey(a.data.subarray(0, 32)).equals(mint) ? a.data.readBigUInt64LE(64) : 0n;
          sum += inLock < BigInt(k.amount) ? inLock : BigInt(k.amount);
        }
        v = sum;
      } catch {
        await new Promise((res) => setTimeout(res, 1500));
      }
    }
    heldCache.set(w, v);
    return v;
  };
  // Daily airdrops do not credit personal locks, so compare the file with the wallet's own accounts only.
  const walletCache = new Map<string, bigint | undefined>();
  const heldWallet = async (w: string): Promise<bigint | undefined> => {
    if (walletCache.has(w)) return walletCache.get(w);
    let v: bigint | undefined;
    for (let attempt = 0; attempt < 3 && v === undefined; attempt++) {
      try {
        const r = await connection.getTokenAccountsByOwner(new PublicKey(w), { mint }, "confirmed");
        v = r.value.reduce((a: bigint, x: any) => a + x.account.data.readBigUInt64LE(64), 0n);
      } catch {
        await new Promise((res) => setTimeout(res, 1500));
      }
    }
    walletCache.set(w, v);
    return v;
  };
  const verified: Record<string, string> = { ...(prev.verified ?? {}) }; // root account → verified root hash
  verifiedNow = verified;
  const byKindEpoch = new Map<string, any>(dists.map(({ account: x }: any) => [`${x.kind}:${x.epoch}`, x]));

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
    const uri = uriOf(d);
    const epoch = BigInt(d.epoch.toString());
    let issues: string[] = [];
    try {
      const file = await fetchData(uri);
      issues = verifyDistribution(
        { kind: d.kind, epoch, root: rootHex, numLeaves: d.numLeaves, totalSol: BigInt(d.totalSol.toString()), totalTokens: BigInt(d.totalTokens.toString()) },
        file,
        {
          // every kind is recomputed exactly from its inputs and payees are checked on-chain, so a
          // big honest share isn't an alarm by itself
          maxLeafShareBps: Number(process.env.MAX_LEAF_SHARE_BPS ?? "10000"),
          capped: d.kind === KIND_HOURLY ? new Map(botKeys.map((k) => [k, botTopUpMax])) : undefined,
        },
      );
      const pins = { minHoldingRaw, requiredExcluded, maxPerWalletRaw };
      const amountOf = (l: any) => BigInt(d.kind === KIND_HOURLY ? l.sol : l.tokens);
      const total = file.leaves.reduce((a: bigint, l: any) => a + amountOf(l), 0n);
      const prevFile = async (): Promise<any> => {
        const pd = epoch > 1n ? byKindEpoch.get(`${d.kind}:${epoch - 1n}`) : undefined;
        return pd ? fetchData(uriOf(pd)) : null;
      };
      // A payee holding (now) almost none of the balance it was paid for. Honest holders may sell
      // afterwards: one is fine unless it takes ≥25% of the root; three or more among the top 10
      // is an alarm. Only meaningful during the veto window (later balances say nothing).
      const thinCheck = async (claimed: Map<string, bigint>, leaves: any[]) => {
        const top = [...leaves].sort((a, b) => { const x = amountOf(a), y = amountOf(b); return x === y ? 0 : y > x ? 1 : -1; }).slice(0, 10);
        let thin = 0;
        for (const l of top) {
          const c = claimed.get(l.claimant);
          if (c === undefined || c <= 0n) {
            issues.push(`payee ${l.claimant} has no recorded balance in the file`);
            continue;
          }
          const held = await heldNow(l.claimant);
          if (held === undefined) continue;
          if (held * 10n < c) {
            thin++;
            if (total > 0n && amountOf(l) * 4n >= total) issues.push(`payee ${l.claimant} takes ≥25% of this root but holds <10% of the balance it was paid for`);
          }
        }
        if (thin >= 3) issues.push(`${thin} of the 10 largest payees hold <10% of the balance they were paid for`);
      };

      if (d.kind === KIND_WEEKLY || d.kind === KIND_DAILY) {
        const isWeekly = d.kind === KIND_WEEKLY;
        const signer = isWeekly ? process.env.GAME_FEED_SIGNER : process.env.CONNECTS_FEED_SIGNER;
        if (!signer) issues.push(isWeekly ? "a weekly root was published but GAME_FEED_SIGNER isn't set — the game's weekly payouts aren't live, so no weekly root is expected" : "a daily root was published but CONNECTS_FEED_SIGNER isn't set on the watchdog — it can't verify the airdrop");
        else {
          issues.push(...(isWeekly ? recomputeWeekly(file, signer, pins) : recomputeDaily(file, signer, pins)));
          // the feed must be newer than the one the previous root used (no replay of an old feed)
          const feedEnd = (f: any) => Number(isWeekly ? f?.params?.feeds?.game?.envelope?.epochEnd : f?.params?.connectsFeed?.epochEnd);
          const pf = await prevFile().catch(() => null);
          if (pf && !(feedEnd(file) > feedEnd(pf))) issues.push(`this root re-uses a feed that is not newer than root #${epoch - 1n}'s`);
          if (!isWeekly) {
            const env = file.params?.connectsFeed?.envelope;
            const wallets: string[] = Array.isArray(env?.records) ? env.records.map((r: any) => r.wallet) : file.leaves.map((l: any) => l.claimant);
            const independent: Record<string, bigint> = {};
            for (const w of wallets) {
              const held = await heldWallet(w);
              if (held !== undefined) independent[w] = held;
            }
            issues.push(...recomputeDaily(file, signer, { ...pins, independentHoldings: independent }));
            for (const l of file.leaves) {
              const held = independent[l.claimant] ?? (await heldWallet(l.claimant));
              const claimed = BigInt(file.params?.holdings?.[l.claimant]?.holding ?? "0");
              if (held === undefined) issues.push(`could not read the live balance of payee ${l.claimant}`);
              else if (held < claimed) issues.push(`payee ${l.claimant} holds ${held}, less than the ${claimed} the file paid for`);
              else if (pins.minHoldingRaw !== undefined && held < pins.minHoldingRaw) issues.push(`payee ${l.claimant} holds less than the daily minimum`);
            }
          }
        }
      }

      if (d.kind === KIND_HOURLY) {
        const previous = await prevFile();
        const pd = epoch > 1n ? byKindEpoch.get(`${KIND_HOURLY}:${epoch - 1n}`) : undefined;
        const publishedAt = Number(d.claimsOpenAt) - challenge(KIND_HOURLY);
        const prevPublishedAt = pd ? Number(pd.claimsOpenAt) - challenge(KIND_HOURLY) : undefined;
        // empty hours that can really lie between the two roots, from chain times (+1 slack)
        const maxEmptyHours = prevPublishedAt !== undefined ? Math.max(0, Math.round((publishedAt - prevPublishedAt) / 3600)) : launchTs ? Math.ceil((publishedAt - launchTs) / 3600) : 24 * 30;
        issues.push(...checkCarryChain(file, previous, { epoch, minSolPayout, maxEmptyHours }));
        issues.push(...unknownLocks(file.params?.locks, locks));
        issues.push(...recomputeHourly(file, { minSolPayout, botTopUpMax, botKeys, maxShareBps: hourlyMaxShare, requiredExcluded, publishedAt, launchTs, supply }));
        if (inWindow) {
          const sc: any[] = file.params?.scores ?? [];
          const scoreOf = new Map<string, any>(sc.map((x) => [x.wallet, x]));
          const carried: Record<string, string> = file.params?.carriedIn ?? {};
          const botSet = new Set(botKeys);
          // the SOL paid for THIS hour (beyond verified carry-over) must go to wallets that hold
          const fresh = file.leaves.filter((l: any) => !botSet.has(l.claimant) && BigInt(l.sol) > BigInt(carried[l.claimant] ?? "0"));
          await thinCheck(new Map(sc.map((x) => [x.wallet, BigInt(x.twab)])), fresh);
          // scored balances must match the chain: an hour-average can't exceed twice the larger of the
          // end-of-hour balance and the balance now; checked for every payee taking ≥1% (max 30)
          const big = fresh.filter((l: any) => total > 0n && BigInt(l.sol) * 100n >= total).sort((a: any, b: any) => (BigInt(b.sol) === BigInt(a.sol) ? 0 : BigInt(b.sol) > BigInt(a.sol) ? 1 : -1)).slice(0, 30);
          let inflated = 0;
          for (const l of big) {
            const x = scoreOf.get(l.claimant);
            const held = await heldNow(l.claimant);
            if (!x || held === undefined) continue;
            const end = BigInt(x.endBalance);
            const hi = end > held ? end : held;
            if (BigInt(x.twab) > hi * 2n || end > held * 10n + 1n) {
              inflated++;
              if (BigInt(l.sol) * 5n >= total) issues.push(`payee ${l.claimant} takes ≥20% of this hour but its scored balance doesn't match what it holds on-chain`);
            }
          }
          if (inflated >= 2) issues.push(`${inflated} payees have scored balances that don't match what they hold on-chain`);
          // carry-only payees must still hold the token (carry is only earned by holders)
          let carryEmpty = 0;
          for (const l of file.leaves.filter((l: any) => !botSet.has(l.claimant) && !fresh.includes(l)).slice(0, 20)) if ((await heldNow(l.claimant)) === 0n) carryEmpty++;
          if (carryEmpty >= 3) issues.push(`${carryEmpty} carry-over payees hold no tokens at all`);
          if (previous) {
            const prevScored = new Set<string>((previous.params?.scores ?? []).map((x: any) => x.wallet));
            // honest holders silently left out: the scored set can't collapse from one hour to the next
            // (unless the USD floor jumped with a price crash)
            const floorJump = BigInt(file.params?.minTwab ?? "0") * 2n > BigInt(previous.params?.minTwab ?? "0") * 3n;
            if (prevScored.size >= 10 && sc.length * 2 < prevScored.size && !floorJump) issues.push(`only ${sc.length} wallets scored this hour vs ${prevScored.size} the previous hour — holders may have been left out`);
            // a sudden switch: most of this hour's SOL to a FEW wallets that weren't scored before
            // (organic growth brings many new wallets, an attack a handful)
            if (prevScored.size >= 30) {
              const freshSol = fresh.reduce((a: bigint, l: any) => a + BigInt(l.sol), 0n);
              const newcomers = fresh.filter((l: any) => !prevScored.has(l.claimant));
              const newSol = newcomers.reduce((a: bigint, l: any) => a + BigInt(l.sol), 0n);
              if (freshSol > 0n && newSol * 2n > freshSol && newcomers.length <= 5) issues.push(`${(Number((newSol * 1000n) / freshSol) / 10).toFixed(1)}% of this hour's SOL goes to ${newcomers.length} wallet(s) that were not scored the previous hour`);
            }
          }
        }
      }
    } catch (e) {
      issues = [`could not fetch/parse data file ${uri.slice(0, 120)}: ${String((e as Error).message).slice(0, 120)}`];
    }
    if (issues.length === 0) {
      ok.push(`${label}: root verified against ${uri}${inWindow ? ` (claims open ${deadline})` : ""}`);
      if (!inWindow) verified[publicKey.toBase58()] = rootHex;
    } else
      alerts.push(
        `${label} (${publicKey.toBase58()}) FAILED verification: ${issues.slice(0, 5).join("; ")}` +
          (inWindow ? ` — REVOKE via the GUARDIAN multisig before ${deadline} (launch.ts guardian-revoke)` : " — claims already open; disable the publisher via the guardian"),
      );
  }
} catch (e) {
  alerts.push(`reward-root checks could not run: ${String((e as Error).message).slice(0, 200)}`);
}

let revenueNow: string | undefined;
let buybackTokNow: string | undefined;
try {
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
    // with little volume the hour's budget is below the per-holder minimum and carries over (no root):
    // that's normal, so only call it a stall when the vault holds enough free SOL for a payout to be due
    const freeSol = Number((await spendableLamports(connection, P.rewards)) - BigInt(c7.rewardsSolCommitted.toString())) / 1e9;
    const dueSol = Number(process.env.MIN_HOURLY_DUE_SOL ?? "0.1");
    expect(ago <= maxGap || freeSol < dueSol, `hourly SOL rewards: last root ${Math.round(ago / 60)} min ago (vault free ${freeSol.toFixed(4)} SOL)`, `HOURLY REWARDS STALLED: last root ${Math.round(ago / 3600)}h ago — check the publisher server (systemctl status tokenomics-hourly.timer)`);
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
{
  const { ata, tokenAmount } = await import("../src/chain.ts");
  const tpb = await tokenProgramOf(connection, mint);
  const bal = await tokenAmount(connection, ata(P.buyback, mint, tpb));
  buybackTokNow = bal.toString();
  const was = prev.buybackTokens ? BigInt(prev.buybackTokens) : 0n;
  expect(!(bal > 0n && was > 0n), "buyback vault: no unrouted tokens", `${bal} project tokens have sat in the buyback vault since the last check — route_bought_tokens is failing (check the keeper crank)`);
}

} catch (e) {
  alerts.push(`buyback / bot-health / routing checks could not run: ${String((e as Error).message).slice(0, 200)}`);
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
    await fetch(process.env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content, text: content }), signal: AbortSignal.timeout(15_000) })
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
