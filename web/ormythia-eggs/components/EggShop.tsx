"use client";
// Egg shop card + the player's egg inventory. Everything comes from the blockchain:
// the price and the wallet's eggs are read from the egg shop program, and a purchase is a
// transaction the player signs in their wallet. No backend or database is needed.
import { useCallback, useEffect, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { ComputeBudgetProgram, Transaction } from "@solana/web3.js";
import { MAX_EGGS_PER_WALLET, buyEggsInstruction, explainError, getEggsOwned, getOrmBalance, getShop, type Shop } from "../lib/eggShop";

const EGG_IMAGE = "/egg.webp"; // put the egg art in /public

export default function EggShop() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const [shop, setShop] = useState<Shop | null>(null);
  const [owned, setOwned] = useState(0);
  const [orm, setOrm] = useState(0);
  const [qty, setQty] = useState(1);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const s = await getShop(connection);
      setShop(s);
      if (publicKey) {
        const [o, b] = await Promise.all([getEggsOwned(connection, publicKey), getOrmBalance(connection, publicKey, s)]);
        setOwned(o);
        setOrm(b);
      } else {
        setOwned(0);
        setOrm(0);
      }
    } catch (e) {
      setMsg({ text: explainError(e), ok: false });
    }
  }, [connection, publicKey]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const left = MAX_EGGS_PER_WALLET - owned;
  const cost = shop ? qty * shop.pricePerEgg : 0;
  const canBuy = !!publicKey && !!shop && !shop.paused && shop.price > 0n && !busy && qty >= 1 && qty <= left && orm >= cost;

  const buy = async () => {
    if (!publicKey || !shop) return;
    setBusy(true);
    setMsg(null);
    try {
      const fresh = await getShop(connection); // always the current price
      const tx = new Transaction().add(
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }), // lands faster when busy
        buyEggsInstruction(publicKey, qty, fresh),
      );
      const sig = await sendTransaction(tx, connection);
      await connection.confirmTransaction(sig, "confirmed");
      setMsg({ text: `Bought ${qty} egg${qty > 1 ? "s" : ""}! They're in your inventory below.`, ok: true });
      setQty(1);
      await refresh();
    } catch (e) {
      setMsg({ text: explainError(e), ok: false });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ maxWidth: 520, margin: "0 auto", fontFamily: "inherit" }}>
      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 16 }}>
        <WalletMultiButton />
      </div>

      <section style={{ border: "1px solid #c9a227", borderRadius: 16, padding: 24, textAlign: "center" }}>
        <img src={EGG_IMAGE} alt="Ormythia egg" width={180} height={180} style={{ objectFit: "contain" }} />
        <h2 style={{ margin: "12px 0 4px" }}>Ormythia Egg</h2>
        <p style={{ margin: 0, fontSize: 20 }}>
          {shop ? `${shop.pricePerEgg.toLocaleString()} $ORM` : "…"} <span style={{ opacity: 0.7, fontSize: 14 }}>per egg</span>
        </p>
        {shop?.paused && <p style={{ color: "#c0392b" }}>Egg sales are paused right now.</p>}
        {shop?.inDollars && shop.price === 0n && <p style={{ color: "#c0392b" }}>The $5 price is not available yet. Sales reopen after the keeper records enough prices.</p>}
        {shop && !shop.inDollars && <p style={{ opacity: 0.7, fontSize: 13 }}>Fixed price until the queued $5 upgrade executes.</p>}

        {publicKey ? (
          <>
            <p style={{ opacity: 0.8 }}>
              You own <b>{owned}</b> / {MAX_EGGS_PER_WALLET} eggs · Balance {orm.toLocaleString()} $ORM
            </p>
            {left > 0 ? (
              <div style={{ display: "flex", gap: 8, justifyContent: "center", alignItems: "center" }}>
                <select value={qty} onChange={(e) => setQty(Number(e.target.value))} disabled={busy}>
                  {Array.from({ length: left }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
                <button onClick={buy} disabled={!canBuy} style={{ padding: "10px 20px", borderRadius: 10, cursor: canBuy ? "pointer" : "not-allowed" }}>
                  {busy ? "Confirming…" : `Buy for ${cost.toLocaleString()} $ORM`}
                </button>
              </div>
            ) : (
              <p>You have the maximum of {MAX_EGGS_PER_WALLET} eggs.</p>
            )}
            {publicKey && shop && orm < cost && left > 0 && <p style={{ color: "#c0392b" }}>Not enough $ORM for this purchase.</p>}
          </>
        ) : (
          <p style={{ opacity: 0.8 }}>Connect your wallet to buy eggs (max {MAX_EGGS_PER_WALLET} per wallet).</p>
        )}
        {msg && <p style={{ color: msg.ok ? "#27ae60" : "#c0392b" }}>{msg.text}</p>}
      </section>

      {publicKey && (
        <section style={{ marginTop: 24 }}>
          <h3>Your eggs</h3>
          {owned === 0 ? (
            <p style={{ opacity: 0.7 }}>No eggs yet.</p>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 12 }}>
              {Array.from({ length: owned }, (_, i) => (
                <div key={i} style={{ border: "1px solid #444", borderRadius: 12, padding: 8, textAlign: "center" }}>
                  <img src={EGG_IMAGE} alt={`Egg ${i + 1}`} style={{ width: "100%", objectFit: "contain" }} />
                  <div style={{ fontSize: 12, opacity: 0.8 }}>Egg #{i + 1}</div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
