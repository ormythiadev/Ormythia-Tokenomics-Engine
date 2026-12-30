// GET /api/rpc/session — issues the HttpOnly cookie /api/rpc requires. Origin alone is not enough.
import { NextResponse } from "next/server";
import { DEVICE_COOKIE, RPC_COOKIE, cookieHeader, cookieValue, signSession } from "../../../../lib/server/auth";
import { randomBytes } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SITE = /^https:\/\/(airdrop\.ormythia\.fun|ormythia-airdrop[a-z0-9-]*\.vercel\.app)$|^http:\/\/localhost(:\d+)?$/;

export async function GET(req: Request) {
  const origin = req.headers.get("origin") ?? "";
  const referer = req.headers.get("referer") ?? "";
  const hostOk = SITE.test(origin) || (!origin && SITE.test(new URL(req.url).origin));
  if (!hostOk && origin) return NextResponse.json({ error: "forbidden origin" }, { status: 403 });
  if (!origin && referer) {
    try {
      if (!SITE.test(new URL(referer).origin)) return NextResponse.json({ error: "forbidden origin" }, { status: 403 });
    } catch {
      return NextResponse.json({ error: "forbidden origin" }, { status: 403 });
    }
  }
  try {
    const res = NextResponse.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    res.headers.append("set-cookie", cookieHeader(RPC_COOKIE, signSession(), 30 * 60));
    if (!cookieValue(req, DEVICE_COOKIE)) res.headers.append("set-cookie", cookieHeader(DEVICE_COOKIE, randomBytes(16).toString("hex"), 400 * 86_400));
    return res;
  } catch (e) {
    console.error("rpc session", e);
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
}
