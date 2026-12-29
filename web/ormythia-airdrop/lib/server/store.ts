// Server only. Check-ins and finished feeds in Upstash Redis (free tier is plenty), over its REST API.
//   ormy:ci:<day>          hash  wallet → streakDays (consecutive days incl. this one)
//   ormy:feed:<day>        the signed feed for a finished day (signed once, then served unchanged)
// Anti-farming (all identifiers are one-way HMAC hashes — raw IPs and device ids are never stored):
//   ormy:net:<day>:<h>     set of wallets that checked in from one network that day (limit WALLETS_PER_NETWORK)
//   ormy:devbind:<h>       the one wallet a browser/device is bound to, forever (first check-in wins)
//   ormy:wnet:<wallet> / ormy:wdev:<wallet>   network / device hashes a wallet used (14 days) — for the audit
//   ormy:blocked           wallets you blocked (never appear in a feed)
import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import { dayBounds, payoutTime } from "../airdropDay";
import { signConnectsFeed, type ConnectRecord } from "./ed25519";

const KEEP_SECS = 14 * 86_400;

async function redis<T = unknown>(...cmd: (string | number)[]): Promise<T> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set");
  const r = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(cmd.map(String)),
    cache: "no-store",
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(`redis: ${j.error ?? r.status}`);
  return j.result as T;
}

const ciKey = (day: number) => `ormy:ci:${day}`;

export const WALLETS_PER_NETWORK = 4; // per day: a household's devices fit, a wallet farm on one connection doesn't
// devices: each browser/device is bound to the FIRST wallet it checks in, permanently (ormy:devbind:<h>)

/** One-way, keyed hash of an identifier (IP network, device id). The key never leaves the server. */
export function idHash(kind: "net" | "dev", value: string): string {
  const key = process.env.ANTI_SYBIL_KEY || "";
  if (key.length < 32) throw new Error("ANTI_SYBIL_KEY is not set");
  return createHmac("sha256", key).update(`${kind}:${value}`).digest("hex").slice(0, 24);
}

/** The caller's network: the full IPv4 address, or the /64 prefix of an IPv6 address (one household/phone). */
export function networkOf(req: Request): string {
  const raw = (req.headers.get("x-real-ip") ?? "").trim();
  if (raw.includes(":")) return raw.split(":").slice(0, 4).join(":") + "::/64";
  return raw || "unknown";
}

/** Issue a single-use check-in nonce for this wallet. */
export async function issueNonce(wallet: string): Promise<string> {
  if ((process.env.ANTI_SYBIL_KEY || "").length < 32) throw new Error("ANTI_SYBIL_KEY is not set");
  const nonce = randomBytes(16).toString("hex");
  await redis("SET", `ormy:nonce:${wallet}:${nonce}`, "1", "EX", 10 * 60);
  return nonce;
}

/** Consume a nonce. False if it was missing, expired, or already used. */
export async function consumeNonce(wallet: string, nonce: string): Promise<boolean> {
  const key = `ormy:nonce:${wallet}:${nonce}`;
  const got = await redis<string | null>("GETDEL", key);
  return got === "1";
}

async function streakOn(day: number, wallet: string): Promise<number> {
  const v = await redis<string | null>("HGET", ciKey(day), wallet);
  return v ? Number(v) : 0;
}

export type CheckInResult =
  | { streak: number; already: boolean }
  | { refused: "blocked" | "network" | "device"; message: string };

/** Records a check-in for `day`. Idempotent: a second check-in the same day changes nothing.
 *  Refused when the wallet is blocked, or its network / device already checked in its daily limit of other wallets. */
export async function checkIn(day: number, wallet: string, ids: { net: string; dev: string | null }): Promise<CheckInResult> {
  if (await redis<number>("SISMEMBER", "ormy:blocked", wallet))
    return { refused: "blocked", message: "This wallet is not eligible for the airdrop." };
  const today = await streakOn(day, wallet);
  if (today) return { streak: today, already: true };

  const netKey = `ormy:net:${day}:${ids.net}`;
  const devKey = ids.dev ? `ormy:dev:${day}:${ids.dev}` : null;
  if (!ids.dev) return { refused: "device", message: "Please check in from the Ormythia airdrop page in a normal browser." };
  if (ids.dev) {
    const bound = await redis<string>("EVAL", `
      local cur = redis.call('GET', KEYS[1])
      if cur and cur ~= ARGV[1] then return cur end
      redis.call('SET', KEYS[1], ARGV[1], 'NX')
      return redis.call('GET', KEYS[1])
    `, 1, `ormy:devbind:${ids.dev}`, wallet);
    if (bound !== wallet)
      return { refused: "device", message: "This device is already linked to another wallet — one airdrop claim per person." };
  }
  // Atomic network cap: add this wallet only if the set is under the limit or already contains it.
  const admitted = await redis<number>("EVAL", `
    local n = redis.call('SCARD', KEYS[1])
    if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then return 1 end
    if n >= tonumber(ARGV[2]) then return 0 end
    redis.call('SADD', KEYS[1], ARGV[1])
    return 1
  `, 1, netKey, wallet, WALLETS_PER_NETWORK);
  if (admitted !== 1)
    return { refused: "network", message: `This network already checked in ${WALLETS_PER_NETWORK} wallets today — one airdrop claim per person.` };

  const streak = (await streakOn(day - 1, wallet)) + 1;
  const added = await redis<number>("HSETNX", ciKey(day), wallet, streak);
  await redis("EXPIRE", ciKey(day), KEEP_SECS);
  for (const [k, v] of [[netKey, wallet], [`ormy:wnet:${wallet}`, ids.net], [`ormy:nwal:${ids.net}`, wallet],
    ...(devKey && ids.dev ? [[devKey, wallet], [`ormy:wdev:${wallet}`, ids.dev], [`ormy:dwal:${ids.dev}`, wallet]] : [])] as [string, string][]) {
    await redis("SADD", k, v);
    await redis("EXPIRE", k, KEEP_SECS);
  }
  return added ? { streak, already: false } : { streak: await streakOn(day, wallet), already: true };
}

/** Block / unblock a wallet: blocked wallets can't check in and never appear in a feed. */
export async function setBlocked(wallet: string, blocked: boolean) {
  await redis(blocked ? "SADD" : "SREM", "ormy:blocked", wallet);
}
export const blockedWallets = () => redis<string[]>("SMEMBERS", "ormy:blocked");

/** Wallets linked to this wallet by a shared network or device in the last 14 days. */
export async function linkedWallets(wallet: string): Promise<{ nets: string[]; devs: string[]; linked: string[] }> {
  const nets = (await redis<string[]>("SMEMBERS", `ormy:wnet:${wallet}`)) ?? [];
  const devs = (await redis<string[]>("SMEMBERS", `ormy:wdev:${wallet}`)) ?? [];
  const linked = new Set<string>();
  for (const n of nets) for (const w of (await redis<string[]>("SMEMBERS", `ormy:nwal:${n}`)) ?? []) linked.add(w);
  for (const d of devs) for (const w of (await redis<string[]>("SMEMBERS", `ormy:dwal:${d}`)) ?? []) linked.add(w);
  linked.delete(wallet);
  return { nets, devs, linked: [...linked] };
}

/** Today's state for a wallet: checked in? current streak (yesterday's streak continues if they check in today). */
export async function status(day: number, wallet: string) {
  const [today, yesterday] = await Promise.all([streakOn(day, wallet), streakOn(day - 1, wallet)]);
  // yesterday's check-in is still waiting for its 00:00 UTC payout until midnight
  const inTonightsAirdrop = yesterday > 0 && Date.now() / 1000 < payoutTime(day - 1);
  return { checkedIn: today > 0, streak: today || yesterday, inTonightsAirdrop };
}

/** The signed feed of a finished day: signed on first request, then always the same bytes. */
export async function finishedDayFeed(day: number): Promise<unknown> {
  const fk = `ormy:feed:${day}`;
  const cached = await redis<string | null>("GET", fk);
  if (cached) return JSON.parse(cached);
  const flat = (await redis<string[] | null>("HGETALL", ciKey(day))) ?? [];
  const blocked = new Set((await redis<string[]>("SMEMBERS", "ormy:blocked")) ?? []);
  const records: ConnectRecord[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) if (!blocked.has(flat[i])) records.push({ wallet: flat[i], streakDays: Number(flat[i + 1]) });
  const { start, end } = dayBounds(day);
  const feed = signConnectsFeed(start, end, records);
  await redis("SET", fk, JSON.stringify(feed), "NX", "EX", KEEP_SECS);
  return JSON.parse((await redis<string>("GET", fk)) ?? JSON.stringify(feed)); // a parallel request may have won
}

/** Every wallet with a check-in still stored (check-ins are kept 14 days): days checked in, last day, best streak. */
export async function recentCheckIns(): Promise<{ wallet: string; days: number; lastDay: number; bestStreak: number }[]> {
  const keys: string[] = [];
  let cursor = "0";
  do {
    const [next, batch] = await redis<[string, string[]]>("SCAN", cursor, "MATCH", "ormy:ci:*", "COUNT", 500);
    keys.push(...batch);
    cursor = next;
  } while (cursor !== "0");
  const byWallet = new Map<string, { wallet: string; days: number; lastDay: number; bestStreak: number }>();
  for (const k of keys) {
    const day = Number(k.slice("ormy:ci:".length));
    const flat = (await redis<string[] | null>("HGETALL", k)) ?? [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const w = byWallet.get(flat[i]) ?? { wallet: flat[i], days: 0, lastDay: day, bestStreak: 0 };
      w.days++;
      w.lastDay = Math.max(w.lastDay, day);
      w.bestStreak = Math.max(w.bestStreak, Number(flat[i + 1]));
      byWallet.set(flat[i], w);
    }
  }
  return [...byWallet.values()].sort((a, b) => b.lastDay - a.lastDay || b.days - a.days);
}

/** Posts a farming flag to the Discord alert webhook (ALERT_WEBHOOK_URL), at most once per reason per
 *  network/device per day. Only hashes and shortened wallets are sent — never IP addresses. */
export async function alertFarming(day: number, reason: string, wallet: string | null, ids: { net: string; dev: string | null }, extra = "") {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return;
  const who = ids.dev ?? ids.net;
  const first = await redis<string | null>("SET", `ormy:alerted:${day}:${reason}:${who}`, "1", "NX", "EX", 2 * 86_400);
  if (first !== "OK") return; // already alerted today
  const netCount = await redis<number>("SCARD", `ormy:net:${day}:${ids.net}`);
  const short = wallet ? `${wallet.slice(0, 4)}…${wallet.slice(-4)}` : "—";
  const content =
    `🚩 **Airdrop farming flag** — ${reason}\n` +
    `wallet \`${short}\` · network \`${ids.net.slice(0, 8)}\` (${netCount} wallet${netCount === 1 ? "" : "s"} today)` +
    (ids.dev ? ` · device \`${ids.dev.slice(0, 8)}\`` : "") + (extra ? `\n${extra}` : "") +
    `\nReview: run \`node scripts/sybil-audit.mjs\`; block with POST /api/airdrop/wallets.`;
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content, allowed_mentions: { parse: [] } }) }).catch(() => {});
}

/** Which of these wallets are on the block list (for the batch sender's review). */
export async function blockedAmong(wallets: string[]): Promise<string[]> {
  if (!wallets.length) return [];
  const flags = await redis<number[]>("SMISMEMBER", "ormy:blocked", ...wallets);
  return wallets.filter((_, i) => flags[i] === 1);
}
