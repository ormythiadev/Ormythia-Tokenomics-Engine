// POST { wallets: string[] } → { blocked: string[] } — which wallets the anti-farming checks have blocked.
// Used by the batch sender's Review so blocked wallets never get paid. Same-site only; answers only about the
// wallets asked for (the full list isn't exposed).
import { NextResponse } from "next/server";
import { blockedAmong } from "../../../../lib/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const SITE = /^https:\/\/(airdrop\.ormythia\.fun|ormythia-airdrop[a-z0-9-]*\.vercel\.app)$|^http:\/\/localhost(:\d+)?$/;

export async function POST(req: Request) {
  if (!SITE.test(req.headers.get("origin") ?? "")) return NextResponse.json({ error: "forbidden origin" }, { status: 403 });
  const { wallets } = (await req.json().catch(() => ({}))) as { wallets?: unknown };
  if (!Array.isArray(wallets) || wallets.length > 1000 || !wallets.every((w) => typeof w === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w)))
    return NextResponse.json({ error: "body: { wallets: string[] } (max 1000)" }, { status: 400 });
  try {
    return NextResponse.json({ blocked: await blockedAmong(wallets as string[]) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("blocked-check", e);
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
}
