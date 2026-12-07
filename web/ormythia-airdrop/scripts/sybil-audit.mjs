// Airdrop farming audit. Groups recently checked-in wallets (14 days) into clusters that are probably one person:
//   • shared network or device (from the check-in site — hashed, no IPs), and
//   • on-chain: the same wallet sent each of them their FIRST SOL (a common way farms are set up).
// Prints the clusters and writes ~/ormythia-sybil-report.csv. Block wallets with:
//   node scripts/sybil-audit.mjs --block <wallet>      (or --unblock <wallet>)
// Reads the admin password from ~/feed-http-token.txt. Uses the public RPC unless SOLANA_RPC_URL is set.
import { readFileSync, writeFileSync } from "node:fs";

const SITE = process.env.AIRDROP_SITE ?? "https://airdrop.ormythia.fun";
const RPC = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const tok = readFileSync(`${process.env.HOME}/feed-http-token.txt`, "utf8").trim();
const auth = { authorization: `Bearer ${tok}` };
const args = process.argv.slice(2);

if (args[0] === "--block" || args[0] === "--unblock") {
  const r = await fetch(`${SITE}/api/airdrop/wallets`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ wallet: args[1], blocked: args[0] === "--block" }) });
  console.log(r.status, await r.text());
  process.exit(r.ok ? 0 : 1);
}

const rpc = async (method, params) => {
  for (let i = 0; i < 6; i++) {
    const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (res.status === 429) { await new Promise((s) => setTimeout(s, 2000 * (i + 1))); continue; }
    const j = await res.json();
    if (j.error) throw new Error(JSON.stringify(j.error));
    return j.result;
  }
  throw new Error("RPC rate limited");
};

/** The wallet that sent this wallet its first SOL (walks back to the oldest transaction). */
async function firstFunder(wallet) {
  let before, oldest;
  for (let page = 0; page < 5; page++) {
    const sigs = await rpc("getSignaturesForAddress", [wallet, { limit: 1000, ...(before ? { before } : {}) }]);
    if (!sigs.length) break;
    oldest = sigs[sigs.length - 1].signature;
    if (sigs.length < 1000) break;
    before = oldest;
  }
  if (!oldest) return null;
  const tx = await rpc("getTransaction", [oldest, { maxSupportedTransactionVersion: 0, encoding: "json" }]);
  if (!tx) return null;
  const keys = [...tx.transaction.message.accountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];
  const i = keys.indexOf(wallet);
  if (i < 0 || tx.meta.postBalances[i] <= tx.meta.preBalances[i]) return null;
  let best = null, drop = 0;
  keys.forEach((k, j) => { const d = tx.meta.preBalances[j] - tx.meta.postBalances[j]; if (k !== wallet && d > drop) { drop = d; best = k; } });
  return best;
}

const res = await fetch(`${SITE}/api/airdrop/wallets`, { headers: auth });
if (!res.ok) throw new Error(`wallet list: ${res.status} ${await res.text()}`);
const { wallets, blocked } = await res.json();
console.log(`${wallets.length} wallets checked in (last 14 days), ${blocked.length} blocked`);

// union-find clusters
const parent = new Map(wallets.map((w) => [w.wallet, w.wallet]));
const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
const union = (a, b) => { if (parent.has(a) && parent.has(b)) parent.set(find(a), find(b)); };
const why = new Map(wallets.map((w) => [w.wallet, new Set()]));
for (const w of wallets) for (const l of w.linkedWallets) { union(w.wallet, l); why.get(w.wallet)?.add("shared network/device"); }

const funders = new Map();
for (const w of wallets) {
  const f = await firstFunder(w.wallet).catch(() => null);
  w.funder = f;
  if (f) funders.set(f, [...(funders.get(f) ?? []), w.wallet]);
  await new Promise((s) => setTimeout(s, 200));
}
for (const [f, ws] of funders) if (ws.length > 1) for (const w of ws) { union(ws[0], w); why.get(w).add(`same first funder ${f.slice(0, 4)}…${f.slice(-4)}`); }

const clusters = new Map();
for (const w of wallets) clusters.set(find(w.wallet), [...(clusters.get(find(w.wallet)) ?? []), w]);
const suspicious = [...clusters.values()].filter((c) => c.length > 1).sort((a, b) => b.length - a.length);

const rows = ["cluster,wallet,days_checked_in,blocked,networks,devices,first_funder,reasons"];
suspicious.forEach((c, i) => {
  console.log(`\nCluster ${i + 1}: ${c.length} wallets`);
  for (const w of c) {
    const r = [...why.get(w.wallet)].join("; ");
    console.log(`  ${w.wallet}${w.blocked ? " [BLOCKED]" : ""}  days=${w.days}  funder=${w.funder ? w.funder.slice(0, 6) + "…" : "?"}  ${r}`);
    rows.push([i + 1, w.wallet, w.days, w.blocked, w.networks, w.devices, w.funder ?? "", `"${r}"`].join(","));
  }
});
if (!suspicious.length) console.log("\nNo linked wallets found.");
writeFileSync(`${process.env.HOME}/ormythia-sybil-report.csv`, rows.join("\n") + "\n");
console.log(`\nReport: ~/ormythia-sybil-report.csv. Note: exchanges fund many unrelated users — a big "same first funder" cluster may be an exchange hot wallet; check the address before blocking.`);
