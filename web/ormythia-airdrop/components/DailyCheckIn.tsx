"use client";
// Daily airdrop check-in card. The player signs a free message (no transaction) once a day;
// tonight's airdrop at 00:00 UTC goes to every wallet that checked in before 19:30 UTC and holds
// at least 1,000 $ORM, weighted by holding × streak bonus (+10% per day in a row, up to +70%).
import { useCallback, useEffect, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { PublicKey } from "@solana/web3.js";
import { MIN_HOLDING_ORM, MIN_HOLDING_RAW, ORM_MINT, checkInMessage, dayBounds, dayIndex, payoutTime } from "../lib/airdropDay";
import { base58Encode } from "../lib/base58";

const fmtLocal = (unix: number) => new Date(unix * 1000).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const fmtLeft = (secs: number) => {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
};

export default function DailyCheckIn() {
  const { connection } = useConnection();
  const { publicKey, signMessage } = useWallet();
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [state, setState] = useState<{ checkedIn: boolean; streak: number; inTonightsAirdrop: boolean } | null>(null);
  const [orm, setOrm] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(t);
  }, []);

  const day = dayIndex(now);
  const { end } = dayBounds(day);
  const payout = payoutTime(day);
  // 19:30–00:00 UTC: tonight's list is locked (4h veto); new check-ins count for the next airdrop
  const lockedWindow = now < payoutTime(day - 1);

  const refresh = useCallback(async () => {
    if (!publicKey) return setState(null);
    try {
      const r = await fetch(`/api/airdrop/status?wallet=${publicKey.toBase58()}`, { cache: "no-store", credentials: "same-origin" });
      const j = await r.json();
      if (r.ok) setState({ checkedIn: j.checkedIn, streak: j.streak, inTonightsAirdrop: j.inTonightsAirdrop });
      const accounts = await connection.getParsedTokenAccountsByOwner(publicKey, { mint: new PublicKey(ORM_MINT) });
      const raw = accounts.value.reduce((sum, x) => sum + BigInt(x.account.data.parsed.info.tokenAmount.amount ?? "0"), 0n);
      setOrm(raw);
    } catch {
      /* shown as unknown */
    }
  }, [publicKey, connection]);

  useEffect(() => {
    refresh();
  }, [refresh, day]);

  const checkIn = async () => {
    if (!publicKey) return;
    if (!signMessage) return setMsg({ text: "This wallet can't sign messages — try Phantom, Solflare or Backpack.", ok: false });
    setBusy(true);
    setMsg(null);
    try {
      const wallet = publicKey.toBase58();
      const nonceRes = await fetch(`/api/airdrop/nonce?wallet=${wallet}`, { cache: "no-store", credentials: "same-origin" });
      const nonceJson = await nonceRes.json();
      if (!nonceRes.ok || typeof nonceJson.nonce !== "string") throw new Error(nonceJson.error ?? "could not start check-in");
      const message = checkInMessage(wallet, new Date().toISOString(), nonceJson.nonce);
      const sig = await signMessage(new TextEncoder().encode(message));
      const r = await fetch("/api/airdrop/checkin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ wallet, message, signature: base58Encode(sig) }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "check-in failed");
      setMsg({ text: j.already ? "You're already checked in today." : `Checked in! Streak: ${j.streak} day${j.streak > 1 ? "s" : ""}.`, ok: true });
      await refresh();
    } catch (e) {
      const s = String((e as Error)?.message ?? e);
      setMsg({ text: /reject/i.test(s) ? "Check-in cancelled in the wallet." : s.slice(0, 160), ok: false });
    } finally {
      setBusy(false);
    }
  };

  const bonus = state ? Math.min(state.checkedIn ? state.streak : state.streak + 1, 7) * 10 : 10;
  const holdsEnough = orm !== null && orm >= MIN_HOLDING_RAW;
  const ormLabel = orm === null ? "…" : `${(Number(orm) / 1e6).toLocaleString()} $ORM`;

  return (
    <div style={{ maxWidth: 520, margin: "0 auto", fontFamily: "inherit" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 16 }}>
        <button
          type="button"
          onClick={() => { window.location.href = "https://www.ormythia.fun/"; }}
          style={{ display: "inline-flex", alignItems: "center", padding: "10px 14px", border: "1px solid #c9a227", borderRadius: 10, color: "inherit", background: "transparent", cursor: "pointer", font: "inherit", fontWeight: 600 }}
        >
          ← Return to Site
        </button>
        <WalletMultiButton />
      </div>
      <section style={{ border: "1px solid #c9a227", borderRadius: 16, padding: 24, textAlign: "center" }}>
        <h2 style={{ margin: "0 0 4px" }}>Daily $ORM Airdrop</h2>
        <p style={{ margin: 0, opacity: 0.8 }}>
          Check in before <b>19:30 UTC</b> ({fmtLocal(end)} your time) — tokens land at <b>00:00 UTC</b> ({fmtLocal(payout)}).
        </p>
        <p style={{ margin: "8px 0 0", fontSize: 14, opacity: 0.7 }}>
          {lockedWindow
            ? `Tonight's airdrop list is locked (it sends in ${fmtLeft(payoutTime(day - 1) - now)}). Checking in now counts for the next one — nothing is missed.`
            : `Today's check-in closes in ${fmtLeft(end - now)}.`}
        </p>

        {publicKey ? (
          <>
            <p style={{ marginTop: 16 }}>
              Streak <b>{state?.streak ?? 0}</b> day{state?.streak === 1 ? "" : "s"} · bonus +{bonus}% · Balance{" "}
              {ormLabel}
            </p>
            {state?.inTonightsAirdrop && <p style={{ color: "#27ae60" }}>✓ You're in tonight's 00:00 UTC airdrop.</p>}
            {state?.checkedIn ? (
              <p style={{ color: "#27ae60" }}>✓ Checked in for the {lockedWindow ? "next" : "tonight's"} airdrop ({fmtLocal(payout)}).</p>
            ) : (
              <button onClick={checkIn} disabled={busy || !holdsEnough} style={{ padding: "10px 20px", borderRadius: 10, cursor: busy ? "wait" : "pointer" }}>
                {busy ? "Sign in your wallet…" : holdsEnough ? "Check in (free)" : "Need 1,000 $ORM to check in"}
              </button>
            )}
            {orm !== null && !holdsEnough && (
              <p style={{ color: "#c0392b" }}>Hold at least {MIN_HOLDING_ORM.toLocaleString()} $ORM to check in.</p>
            )}
          </>
        ) : (
          <p style={{ marginTop: 16, opacity: 0.8 }}>Connect your wallet to check in. It's a free signature — no transaction, no fee.</p>
        )}
        {msg && <p style={{ color: msg.ok ? "#27ae60" : "#c0392b" }}>{msg.text}</p>}
        <p style={{ fontSize: 12, opacity: 0.6, marginTop: 16 }}>
          Your share = your average $ORM holding over the day × streak bonus (+10% per day in a row, max +70%). Missing a day resets the streak.
        </p>
        <p style={{ fontSize: 13, fontWeight: 600, marginTop: 10 }}>
          A minimum holding of 1,000 $ORM is required to check in for the daily airdrop.
        </p>
      </section>
    </div>
  );
}
