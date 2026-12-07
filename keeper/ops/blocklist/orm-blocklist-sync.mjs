#!/usr/bin/env node
// Keeps the publisher's EXCLUDE_FILE in step with the airdrop site's anti-farming block list, so wallets blocked
// there (bulk-made Discord accounts, farming flags) are excluded from hourly SOL, daily and weekly rewards too.
// EXCLUDE_FILE = exclude.manual.json (hand-kept: exchanges, team…) ∪ site block list. Never shrinks on errors:
// if the site can't be read, the last written file stays as it is.
import { readFileSync, writeFileSync, renameSync, existsSync, chownSync, statSync } from "node:fs";
const envFile = process.argv[2] ?? "/etc/tokenomics/publisher.env";
const env = Object.fromEntries(readFileSync(envFile, "utf8").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const out = env.EXCLUDE_FILE, token = env.FEED_HTTP_TOKEN, site = env.BLOCKLIST_SITE || "https://airdrop.ormythia.fun";
if (!out || !token) throw new Error("EXCLUDE_FILE and FEED_HTTP_TOKEN must be set in " + envFile);
const manualFile = out.replace(/\.json$/, ".manual.json");
if (!existsSync(manualFile)) writeFileSync(manualFile, existsSync(out) ? readFileSync(out) : "[]\n"); // first run: current list becomes the manual one
const manual = JSON.parse(readFileSync(manualFile, "utf8"));
const r = await fetch(`${site}/api/airdrop/wallets`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
if (!r.ok) throw new Error(`block list: HTTP ${r.status}`);
const blocked = (await r.json()).blocked;
if (!Array.isArray(blocked) || !blocked.every((w) => typeof w === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w))) throw new Error("block list: bad data");
const prev = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : [];
const next = [...new Set([...manual, ...blocked])].sort();
if (JSON.stringify(next) === JSON.stringify([...prev].sort())) process.exit(0);
const st = existsSync(out) ? statSync(out) : null;
writeFileSync(out + ".tmp", JSON.stringify(next, null, 1) + "\n");
if (st) chownSync(out + ".tmp", st.uid, st.gid);
renameSync(out + ".tmp", out);
console.log(`exclude list: ${manual.length} manual + ${blocked.length} blocked = ${next.length}`);
