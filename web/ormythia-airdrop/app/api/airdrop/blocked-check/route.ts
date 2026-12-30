// POST { wallets: string[] } → { blocked: string[] }
// The batch page calls this with the site session cookie. Admin scripts may use the feed bearer token.
import { NextResponse } from "next/server";
import { RPC_COOKIE, bearer, cookieValue, safeEqual, sessionValid } from "../../../../lib/server/auth";
import { blockedAmong } from "../../../../lib/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(req: Request): boolean {
  const want = process.env.FEED_HTTP_TOKEN;
  if (want && safeEqual(bearer(req), want)) return true;
  try { return sessionValid(cookieValue(req, RPC_COOKIE)); } catch { return false; }
}

export async function POST(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const text = await req.text();
  if (text.length > 64_000) return NextResponse.json({ error: "too large" }, { status: 413 });
  let body: { wallets?: unknown };
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: "bad request" }, { status: 400 }); }
  const wallets = body.wallets;
  if (!Array.isArray(wallets) || wallets.length > 1000 || !wallets.every((w) => typeof w === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w)))
    return NextResponse.json({ error: "body: { wallets: string[] } (max 1000)" }, { status: 400 });
  try {
    return NextResponse.json({ blocked: await blockedAmong(wallets as string[]) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("blocked-check", e);
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
}
