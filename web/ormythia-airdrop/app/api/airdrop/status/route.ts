// GET /api/airdrop/status?wallet=<address>  → { checkedIn, streak, dayEnd, payoutAt }
import { NextResponse } from "next/server";
import { dayBounds, dayIndex, payoutTime } from "../../../../lib/airdropDay";
import { base58Decode } from "../../../../lib/base58";
import { status } from "../../../../lib/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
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
