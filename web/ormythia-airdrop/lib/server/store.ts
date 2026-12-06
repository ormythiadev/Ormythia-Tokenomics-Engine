// Server only. Check-ins and finished feeds in Upstash Redis (free tier is plenty), over its REST API.
//   ormy:ci:<day>    hash  wallet → streakDays (consecutive days incl. this one)
//   ormy:feed:<day>  the signed feed for a finished day (signed once, then served unchanged)
import "server-only";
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

async function streakOn(day: number, wallet: string): Promise<number> {
  const v = await redis<string | null>("HGET", ciKey(day), wallet);
  return v ? Number(v) : 0;
}

/** Records a check-in for `day`. Idempotent: a second check-in the same day changes nothing. */
export async function checkIn(day: number, wallet: string): Promise<{ streak: number; already: boolean }> {
  const streak = (await streakOn(day - 1, wallet)) + 1;
  const added = await redis<number>("HSETNX", ciKey(day), wallet, streak);
  await redis("EXPIRE", ciKey(day), KEEP_SECS);
  return added ? { streak, already: false } : { streak: await streakOn(day, wallet), already: true };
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
  const records: ConnectRecord[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) records.push({ wallet: flat[i], streakDays: Number(flat[i + 1]) });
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
