// Shared RPC rate limit in Upstash. Process memory is not a quota on Vercel.
import "server-only";

const BURST_WINDOW = 10; // seconds
const BURST_MAX = 80;
const DAY_MAX = 20_000;

async function redis(...cmd: (string | number)[]): Promise<unknown> {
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
  return j.result;
}

async function hit(key: string, ttl: number): Promise<number> {
  const n = Number(await redis("INCR", key));
  if (n === 1) await redis("EXPIRE", key, ttl);
  return n;
}

/** Throws if the shared counter cannot be updated. Returns true when the caller is over the limit. */
export async function overRpcLimit(ip: string, now = Date.now()): Promise<boolean> {
  const who = ip || "unknown";
  const burst = await hit(`ormy:rpc:burst:${who}:${Math.floor(now / (BURST_WINDOW * 1000))}`, BURST_WINDOW * 2);
  const day = await hit(`ormy:rpc:day:${who}:${Math.floor(now / 86_400_000)}`, 2 * 86_400);
  return burst > BURST_MAX || day > DAY_MAX;
}
