// GET /api/airdrop/nonce?wallet= — single-use nonce for the check-in signature.
import { NextResponse } from "next/server";
import { base58Decode } from "../../../../lib/base58";
import { issueNonce } from "../../../../lib/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const wallet = new URL(req.url).searchParams.get("wallet") ?? "";
  try { base58Decode(wallet); } catch { return NextResponse.json({ error: "bad wallet" }, { status: 400 }); }
  try {
    return NextResponse.json({ nonce: await issueNonce(wallet) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("nonce", e);
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
}
