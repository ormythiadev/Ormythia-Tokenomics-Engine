// GET /feeds/connects/latest  (Authorization: Bearer <FEED_HTTP_TOKEN>)
// The signed list of wallets that checked in during the last FINISHED airdrop day. This is the
// CONNECTS_FEED_URL the publisher reads at 19:35 UTC. The signature, not this URL, is what it trusts.
import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { dayIndex } from "../../../../lib/airdropDay";
import { finishedDayFeed } from "../../../../lib/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(req: Request): boolean {
  const want = process.env.FEED_HTTP_TOKEN;
  if (!want) return false;
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await finishedDayFeed(dayIndex() - 1), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("feed", e);
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
}
