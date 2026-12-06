// Lists wallets that checked in on the airdrop site (last 14 days) but hold 0 $ORM.
//   node scripts/non-holders.mjs [out.csv]     (reads the admin password from ~/feed-http-token.txt)
import { readFileSync, writeFileSync } from "node:fs";
const tok = readFileSync(`${process.env.HOME}/feed-http-token.txt`, "utf8").trim();
const MINT = "KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN";
const RPC = "https://api.mainnet-beta.solana.com";
const DAY_END = 19 * 3600 + 30 * 60;
const r = await fetch("https://airdrop.ormythia.fun/api/airdrop/wallets", { headers: { authorization: `Bearer ${tok}` } });
if (!r.ok) throw new Error(`list: ${r.status} ${await r.text()}`);
const { wallets } = await r.json();
console.log(`checked-in wallets (last 14 days): ${wallets.length}`);
const rpc = async (method, params) => {
  for (let i = 0; i < 6; i++) {
    const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (res.status === 429) { await new Promise((s) => setTimeout(s, 2000 * (i + 1))); continue; }
    const j = await res.json();
    if (j.error) throw new Error(JSON.stringify(j.error));
    return j.result;
  }
  throw new Error("rate limited");
};
const rows = [];
for (const w of wallets) {
  const res = await rpc("getTokenAccountsByOwner", [w.wallet, { mint: MINT }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const bal = res.value.reduce((a, acc) => a + Number(acc.account.data.parsed.info.tokenAmount.uiAmountString ?? 0), 0);
  const last = new Date(((w.lastDay + 1) * 86400 + DAY_END) * 1000).toISOString().slice(0, 10);
  rows.push({ ...w, orm: bal, lastCheckIn: last });
  await new Promise((s) => setTimeout(s, 250));
}
const zero = rows.filter((x) => x.orm === 0);
const csv = ["wallet,days_checked_in,best_streak,last_checkin_day_ending_utc,orm_balance", ...zero.map((x) => `${x.wallet},${x.days},${x.bestStreak},${x.lastCheckIn} 19:30,0`)].join("\n") + "\n";
writeFileSync(process.argv[2] ?? `${process.env.HOME}/ormythia-connected-no-orm.csv`, csv);
console.log(`holding 0 ORM: ${zero.length} | holding some ORM: ${rows.length - zero.length} (under 1,000: ${rows.filter((x) => x.orm > 0 && x.orm < 1000).length})`);
for (const x of zero) console.log(x.wallet, `days=${x.days}`, `streak=${x.bestStreak}`, `last=${x.lastCheckIn}`);
