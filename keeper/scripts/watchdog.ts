// Watchdog: verifies, from chain state only, that creator fees are still pinned to the
// revenue PDA and that nothing it depends on has silently changed. Read-only; anyone can
// run it (holders included). Run every few minutes; exits 1 and alerts on any problem.
//
//   RPC_URL=... TOKEN_MINT=... node scripts/watchdog.ts [--state data/watchdog.json]
//   optional: ALERT_WEBHOOK_URL=<your Discord/Slack webhook> to post alerts
//             EXPECTED_MULTISIG=<Squads vault> (treasury-lock authority until governance takes over)
//             MULTISIG=<multisig address> EXPECTED_VOTERS=<a,b> EXPECTED_MIN_TIMELOCK=172800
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
import { canonicalPool, connect, env, pdas, tokenProgramOf } from "../src/chain.ts";
import { PUMP_AMM_PROGRAM, PUMP_FEES_PROGRAM, PUMP_PROGRAM, sharingConfigOf } from "../src/pumpfees.ts";

const { values } = parseArgs({ options: { state: { type: "string", default: "data/watchdog.json" } } });
const { connection, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const P = pdas(tokenomics.programId);
const idl = (n: string) => JSON.parse(rf(fileURLToPath(new URL(`../../idls/${n}.json`, import.meta.url)), "utf8"));
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const TREASURY_LOCK = "Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa";
const DEV_WALLET = "DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy";

const alerts: string[] = [];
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
expect(ours.authority === "none (immutable)", "buyback_splitter: immutable", `buyback_splitter still upgradeable by ${ours.authority} — finalize it`);
expect(locks.authority === "none (immutable)", "token_locks: immutable", `token_locks still upgradeable by ${locks.authority} — make it immutable`);
// Treasury lock: unlocks exactly 2028-01-01; pinned to our token holders' Realm; authority is
// the multisig or that Realm's governance. Read raw so older layouts don't break the check.
const lockInfo = await connection.getAccountInfo(new PublicKey(TREASURY_LOCK));
if (!lockInfo) alerts.push("treasury lock account missing");
else {
  const d = lockInfo.data;
  const unlock = Number(d.readBigInt64LE(120));
  expect(unlock === 1_830_297_600, "treasury lock: unlocks 2028-01-01 00:00 UTC", `treasury lock unlocks ${new Date(unlock * 1000).toISOString()} (expected 2028-01-01)`);
  const authority = new PublicKey(d.subarray(40, 72));
  const pending = new PublicKey(d.subarray(72, 104));
  if (d.length >= 169) {
    const realm = new PublicKey(d.subarray(129, 161));
    const realmData = (await connection.getAccountInfo(realm))?.data;
    const ourRealm = !!realmData && realmData[0] === 16 && new PublicKey(realmData.subarray(1, 33)).equals(mint);
    expect(ourRealm, `treasury DAO pinned: Realm ${realm.toBase58()} (votes with our token)`, `treasury lock realm ${realm.toBase58()} is not a Realm of our token`);
    const since = Number(d.readBigInt64LE(161));
    if (!pending.equals(PublicKey.default))
      alerts.push(`treasury lock: governance handoff NOMINATED → ${pending.toBase58()} (acceptable from ${new Date((since + 7 * 86_400) * 1000).toISOString()}) — verify this is our DAO's governance`);
  } else alerts.push("treasury lock uses the old layout (no pinned DAO) — recreate on mainnet with setup.ts treasury --realm");
  const authInfo = await connection.getAccountInfo(authority);
  const isGov = authInfo?.owner.toBase58() === "GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw";
  const multisig = process.env.EXPECTED_MULTISIG;
  expect(isGov || !multisig || authority.toBase58() === multisig, `treasury lock authority: ${authority.toBase58()}${isGov ? " (DAO governance)" : ""}`, `treasury lock authority is ${authority.toBase58()}, expected multisig ${multisig} or our DAO governance`);
}

// ── 4. Squads multisig: configuration + any pending proposal (MULTISIG=<multisig address>) ──
if (process.env.MULTISIG) {
  const { inspect } = await import("../src/squads.ts");
  const i = await inspect(connection, new PublicKey(process.env.MULTISIG));
  const voters = i.members.filter((m) => m.vote).map((m) => m.key);
  const want = (process.env.EXPECTED_VOTERS ?? "").split(",").filter(Boolean);
  if (want.length) expect(voters.length === want.length && want.every((v) => voters.includes(v)), `multisig voters: ${voters.join(", ")}`, `MULTISIG VOTERS CHANGED: ${voters.join(", ")}`);
  const minLock = Number(process.env.EXPECTED_MIN_TIMELOCK ?? "0");
  expect(i.timeLock >= minLock, `multisig: threshold ${i.threshold}, time lock ${i.timeLock}s`, `multisig time lock is ${i.timeLock}s (expected ≥ ${minLock}s)`);
  for (const p of i.pending) alerts.push(`multisig proposal #${p.index} is ${p.status} — review it in app.squads.so before its time lock expires`);
}

// ── report ──
mkdirSync(dirname(values.state!), { recursive: true });
writeFileSync(values.state!, JSON.stringify({ programs: now, checkedAt: new Date().toISOString() }, null, 2));
for (const o of ok) console.log(`OK     ${o}`);
for (const a of alerts) console.log(`ALERT  ${a}`);
if (alerts.length && process.env.ALERT_WEBHOOK_URL) {
  await fetch(process.env.ALERT_WEBHOOK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: `🚨 tokenomics watchdog:\n${alerts.map((a) => `• ${a}`).join("\n")}` }),
  }).catch(() => {});
}
process.exit(alerts.length ? 1 : 0);
