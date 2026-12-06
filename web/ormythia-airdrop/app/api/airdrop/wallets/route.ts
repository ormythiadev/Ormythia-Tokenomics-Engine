// GET /api/airdrop/wallets  (Authorization: Bearer <FEED_HTTP_TOKEN>)
// Admin only: every wallet with a stored check-in (last 14 days), for outreach / stats.
import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { recentCheckIns } from "../../../../lib/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(req: Request): boolean {
  const want = process.env.FEED_HTTP_TOKEN;
  if (!want) return false;
  const a = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    const wallets = await recentCheckIns();
    return NextResponse.json({ count: wallets.length, wallets }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("wallets", e);
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
}
