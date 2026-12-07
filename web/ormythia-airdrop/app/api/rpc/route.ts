// POST /api/rpc — Solana JSON-RPC relay for this site's own pages. The public RPC refuses browser requests,
// so the pages talk to this route and it forwards (server-side) to SOLANA_RPC_URL or the public RPC.
// Only the read/send methods the pages need are allowed, and only from this site.
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UPSTREAM = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const ALLOWED = new Set([
  "getLatestBlockhash", "getBalance", "getTokenAccountBalance", "getTokenAccountsByOwner", "getAccountInfo", "getMultipleAccounts",
  "sendTransaction", "simulateTransaction", "getSignatureStatuses", "getBlockHeight", "getSlot", "isBlockhashValid",
  "getMinimumBalanceForRentExemption", "getFeeForMessage", "getRecentPrioritizationFees", "getEpochInfo", "getGenesisHash", "getVersion",
  "getSignaturesForAddress", "getTransaction",
]);
const SITE = /^https:\/\/(airdrop\.ormythia\.fun|ormythia-airdrop[a-z0-9-]*\.vercel\.app)$|^http:\/\/localhost(:\d+)?$/;

export async function POST(req: Request) {
  const origin = req.headers.get("origin") ?? "";
  if (origin && !SITE.test(origin)) return NextResponse.json({ error: "forbidden origin" }, { status: 403 });
  const text = await req.text();
  if (text.length > 64_000) return NextResponse.json({ error: "too large" }, { status: 413 });
  let body: any;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: "bad json" }, { status: 400 }); }
  const calls = Array.isArray(body) ? body : [body];
  if (calls.length > 20 || calls.some((c) => !ALLOWED.has(c?.method))) return NextResponse.json({ error: "method not allowed" }, { status: 403 });
  const r = await fetch(UPSTREAM, { method: "POST", headers: { "content-type": "application/json" }, body: text, cache: "no-store" });
  return new NextResponse(await r.text(), { status: r.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
