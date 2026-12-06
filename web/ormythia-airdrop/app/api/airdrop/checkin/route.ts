// POST /api/airdrop/checkin  { wallet, message, signature }  → { streak, already, day }
// The player signs the check-in message in their wallet (free, no transaction); we verify it here.
import { NextResponse } from "next/server";
import { MAX_MESSAGE_AGE_SECS, dayIndex, parseCheckInMessage } from "../../../../lib/airdropDay";
import { base58Decode, base58DecodeBytes } from "../../../../lib/base58";
import { ed25519Verify } from "../../../../lib/server/ed25519";
import { checkIn } from "../../../../lib/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    const { wallet, message, signature } = body ?? {};
    if (typeof wallet !== "string" || typeof message !== "string" || typeof signature !== "string" || message.length > 500)
      return NextResponse.json({ error: "bad request" }, { status: 400 });

    const parsed = parseCheckInMessage(message);
    if (!parsed || parsed.wallet !== wallet) return NextResponse.json({ error: "not a check-in message for this wallet" }, { status: 400 });
    const issued = Date.parse(parsed.issuedAt) / 1000;
    const now = Date.now() / 1000;
    if (!Number.isFinite(issued) || issued > now + 60 || now - issued > MAX_MESSAGE_AGE_SECS)
      return NextResponse.json({ error: "check-in expired — try again" }, { status: 400 });

    let pub: Uint8Array, sig: Uint8Array;
    try {
      pub = base58Decode(wallet);
      sig = base58DecodeBytes(signature);
    } catch {
      return NextResponse.json({ error: "bad wallet or signature" }, { status: 400 });
    }
    if (!ed25519Verify(new TextEncoder().encode(message), sig, pub))
      return NextResponse.json({ error: "signature does not match this wallet" }, { status: 401 });

    const day = dayIndex(); // the server's clock decides the day, never the client
    const r = await checkIn(day, wallet);
    return NextResponse.json({ ...r, day });
  } catch (e) {
    console.error("checkin", e);
    return NextResponse.json({ error: "server error" }, { status: 500 });
  }
}
