// POST /api/rpc — Solana JSON-RPC relay. Callers need a site session cookie, or the Discord bot
// IP allow-list plus RPC_BOT_SECRET. Origin alone is not authentication.
import { NextResponse } from "next/server";
import { RPC_COOKIE, bearer, clientIp, cookieValue, safeEqual, sessionValid } from "../../../lib/server/auth";
import { overRpcLimit } from "../../../lib/server/rateLimit";
import { refuse } from "../../../lib/server/rpcPolicy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UPSTREAM = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

export async function POST(req: Request) {
  const text = await req.text();
  if (text.length > 64_000) return NextResponse.json({ error: "too large" }, { status: 413 });
  let body: any;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: "bad json" }, { status: 400 }); }
  const botSecret = process.env.RPC_BOT_SECRET ?? "";
  const presented = bearer(req);
  let sessionOk = false;
  try { sessionOk = sessionValid(cookieValue(req, RPC_COOKIE)); } catch { return NextResponse.json({ error: "server error" }, { status: 500 }); }
  const no = refuse(body, {
    origin: req.headers.get("origin") ?? "",
    ip: clientIp(req),
    trustedIps: process.env.RPC_TRUSTED_IPS,
    sessionOk,
    botSecretOk: botSecret.length >= 32 && presented.length > 0 && safeEqual(presented, botSecret),
  });
  if (no) return NextResponse.json({ error: no.error }, { status: no.status });
  if (sessionOk) {
    try {
      if (await overRpcLimit(clientIp(req))) return NextResponse.json({ error: "too many requests" }, { status: 429 });
    } catch (e) {
      console.error("rpc limit", e);
      return NextResponse.json({ error: "server error" }, { status: 500 });
    }
  }
  let status = 502, out = "";
  for (let k = 0; k < 4; k++) {
    const r = await fetch(UPSTREAM, { method: "POST", headers: { "content-type": "application/json" }, body: text, cache: "no-store" }).catch(() => null);
    status = r?.status ?? 502; out = r ? await r.text() : "";
    if (r && status !== 429 && status < 500 && out) break;
    await new Promise((res) => setTimeout(res, 400 * (k + 1)));
  }
  if (body.method === "sendTransaction") console.log("sendTransaction", status, out.slice(0, 300));
  if (!out) out = JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32000, message: `upstream ${status}` } });
  return new NextResponse(out, { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
