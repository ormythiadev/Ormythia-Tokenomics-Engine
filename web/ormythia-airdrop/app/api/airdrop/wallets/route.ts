// GET /api/airdrop/wallets  (Authorization: Bearer <FEED_HTTP_TOKEN>)
// Admin only: every wallet with a stored check-in (last 14 days), for outreach / stats / farming audit:
// each wallet lists the other wallets that shared its network or device (hashed) in that time.
// POST { wallet, blocked: true|false } blocks / unblocks a wallet (blocked wallets never get airdrops).
import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { blockedWallets, linkedWallets, recentCheckIns, setBlocked } from "../../../../lib/server/store";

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
    const blocked = new Set(await blockedWallets());
    const wallets = await Promise.all((await recentCheckIns()).map(async (w) => {
      const l = await linkedWallets(w.wallet);
      return { ...w, blocked: blocked.has(w.wallet), networks: l.nets.length, devices: l.devs.length, linkedWallets: l.linked };
    }));
    return NextResponse.json({ count: wallets.length, blocked: [...blocked], wallets }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("wallets", e);
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { wallet, blocked } = (await req.json().catch(() => ({}))) as { wallet?: string; blocked?: boolean };
  if (typeof wallet !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet) || typeof blocked !== "boolean")
    return NextResponse.json({ error: "body: { wallet, blocked: boolean }" }, { status: 400 });
  await setBlocked(wallet, blocked);
  return NextResponse.json({ wallet, blocked });
}
