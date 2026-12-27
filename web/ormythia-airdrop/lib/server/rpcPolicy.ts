// What /api/rpc lets through (pure, tested in test/rpcPolicy.test.mjs). The relay spends this site's paid RPC
// credits, so it only serves the calls this site's pages and the team's Discord bot make, and only to them:
//   • a browser on this site (Origin header), rate limited per IP, or
//   • a server listed in RPC_TRUSTED_IPS (the Discord bot): payout-history reads only.
// Origin can be faked outside a browser, which is why the rate limit and daily cap also apply.
// The counters live in memory, per running instance: they slow abuse down, they are not an exact quota.
import { ORM_MINT } from "../airdropDay";

const SITE = /^https:\/\/(airdrop\.ormythia\.fun|ormythia-airdrop[a-z0-9-]*\.vercel\.app)$|^http:\/\/localhost(:\d+)?$/;
const HISTORY = ["getSignaturesForAddress", "getTransaction"];
const PAGE = new Set([
  ...HISTORY, "getTokenAccountBalance", "getTokenAccountsByOwner", "getRecentPrioritizationFees", "getLatestBlockhash",
  "getBlockHeight", "simulateTransaction", "sendTransaction", "getSignatureStatuses",
]);
const SERVER = new Set(HISTORY);

export const BURST = 80; // calls an IP can make at once…
export const PER_SECOND = 10; // …then this many per second (the /batch history scan runs 4 at a time)
export const PER_DAY = 20_000;
const DAY_MS = 86_400_000;
const MAX_IPS = 5_000;

export interface Refusal { status: number; error: string }

interface Bucket { tokens: number; at: number; day: number; used: number }
const buckets = new Map<string, Bucket>();

function overLimit(ip: string, now: number): boolean {
  const day = Math.floor(now / DAY_MS);
  const b = buckets.get(ip) ?? { tokens: BURST, at: now, day, used: 0 };
  if (b.day !== day) { b.day = day; b.used = 0; }
  b.tokens = Math.min(BURST, b.tokens + ((now - b.at) / 1000) * PER_SECOND);
  b.at = now;
  buckets.delete(ip); // re-insert last, so the oldest entry is always first
  buckets.set(ip, b);
  if (buckets.size > MAX_IPS) buckets.delete(buckets.keys().next().value!);
  if (b.tokens < 1 || b.used >= PER_DAY) return true;
  b.tokens -= 1;
  b.used += 1;
  return false;
}

/** null = forward it. `trustedIps` is RPC_TRUSTED_IPS (comma separated). */
export function refuse(body: any, who: { origin: string; ip: string; trustedIps?: string }, now = Date.now()): Refusal | null {
  const trusted = !who.origin && !!who.ip && (who.trustedIps ?? "").split(",").map((s) => s.trim()).includes(who.ip);
  if (!trusted && !SITE.test(who.origin)) return { status: 403, error: "forbidden origin" };
  if (!body || typeof body !== "object" || Array.isArray(body)) return { status: 400, error: "one request at a time" };
  if (!(trusted ? SERVER : PAGE).has(body.method)) return { status: 403, error: "method not allowed" };
  if (body.method === "getTokenAccountsByOwner" && body.params?.[1]?.mint !== ORM_MINT) return { status: 403, error: "only $ORM accounts" };
  if (!trusted && overLimit(who.ip || "unknown", now)) return { status: 429, error: "too many requests" };
  return null;
}
