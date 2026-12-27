// POST /api/rpc — Solana JSON-RPC relay for this site's own pages. The public RPC refuses browser requests,
// so the pages talk to this route and it forwards (server-side) to SOLANA_RPC_URL or the public RPC.
// Who may use it, for what and how often: lib/server/rpcPolicy.ts.
import { NextResponse } from "next/server";
import { refuse } from "../../../lib/server/rpcPolicy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UPSTREAM = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

export async function POST(req: Request) {
  const text = await req.text();
  if (text.length > 64_000) return NextResponse.json({ error: "too large" }, { status: 413 });
  let body: any;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: "bad json" }, { status: 400 }); }
  // Vercel sets x-real-ip itself: a caller can't choose it
  const no = refuse(body, { origin: req.headers.get("origin") ?? "", ip: req.headers.get("x-real-ip") ?? "", trustedIps: process.env.RPC_TRUSTED_IPS });
  if (no) return NextResponse.json({ error: no.error }, { status: no.status });
  // retry rate limits / empty bodies a few times so the page never gets an unparseable reply
  let status = 502, out = "";
  for (let k = 0; k < 4; k++) {
    const r = await fetch(UPSTREAM, { method: "POST", headers: { "content-type": "application/json" }, body: text, cache: "no-store" }).catch(() => null);
    status = r?.status ?? 502; out = r ? await r.text() : "";
    if (r && status !== 429 && status < 500 && out) break;
    await new Promise((res) => setTimeout(res, 400 * (k + 1)));
  }
  // log send outcomes (signature or error only, never the transaction) so failed batches can be diagnosed
  if (body.method === "sendTransaction") console.log("sendTransaction", status, out.slice(0, 300));
  if (!out) out = JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32000, message: `upstream ${status}` } });
  return new NextResponse(out, { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
