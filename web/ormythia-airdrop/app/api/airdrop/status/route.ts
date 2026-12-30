// GET /api/airdrop/status?wallet=<address>
// Check-in state is returned only to a browser that holds the site session cookie.
import { NextResponse } from "next/server";
import { dayBounds, dayIndex, payoutTime } from "../../../../lib/airdropDay";
import { base58Decode } from "../../../../lib/base58";
import { RPC_COOKIE, cookieValue, sessionValid } from "../../../../lib/server/auth";
import { status } from "../../../../lib/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    if (!sessionValid(cookieValue(req, RPC_COOKIE))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  } catch {
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
  const wallet = new URL(req.url).searchParams.get("wallet") ?? "";
  try {
    base58Decode(wallet);
  } catch {
    return NextResponse.json({ error: "bad wallet" }, { status: 400 });
  }
  try {
    const day = dayIndex();
    const s = await status(day, wallet);
    return NextResponse.json({ ...s, dayEnd: dayBounds(day).end, payoutAt: payoutTime(day) });
  } catch (e) {
    console.error("status", e);
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
}
