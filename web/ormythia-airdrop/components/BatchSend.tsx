"use client";
// Batch $ORM sender: paste "wallet, amount" lines → validate, de-duplicate, review totals → the connected wallet
// approves every transaction itself (nothing is ever signed or held by the site). Recipients without an ORM
// account get one created (paid by the sender, ~0.002 SOL each). Results can be downloaded as CSV.
import { useMemo, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { ORM_MINT } from "../lib/airdropDay";
import { base58Encode as bs58encode } from "../lib/base58";

const MINT = new PublicKey(ORM_MINT);
const DECIMALS = 6;
// Every wallet the team pays airdrops from. The duplicate check scans ALL of them (plus the connected one), so
// switching wallets can't hide an earlier payment. Add any new payout wallet here.
const TEAM_SENDERS = ["CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR"];
const PER_TX = 6; // transfers per transaction (with account creation) — stays under Solana's size limit

interface Row { line: number; wallet: string; amount: number; error?: string; status?: string; sig?: string }

function parse(text: string, exclude: Set<string>): Row[] {
  const seen = new Map<string, number>();
  return text.split(/\r?\n/).map((raw, i) => {
    const [w, a] = raw.split(/[,\s\t;]+/).filter(Boolean);
    if (!w) return null;
    const row: Row = { line: i + 1, wallet: w, amount: Number(a) };
    try { new PublicKey(w); } catch { row.error = "not a valid Solana address"; }
    if (!row.error && !(row.amount > 0)) row.error = "amount missing or not a positive number";
    if (!row.error && exclude.has(w)) row.error = "on your exclude / blocked list";
    if (!row.error && seen.has(w)) row.error = `duplicate of line ${seen.get(w)}`;
    if (!row.error) seen.set(w, i + 1);
    return row;
  }).filter((r): r is Row => !!r);
}

/** Wallets that already received $ORM from the team: scans every team payout wallet's history (up to 2,000 txs each). */
async function alreadyPaidFrom(connection: any, sender: PublicKey): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const senders = [...new Set([...TEAM_SENDERS, sender.toBase58()])];
  for (const from of senders) {
    const sigs: any[] = [];
    let before: string | undefined;
    for (let page = 0; page < 2; page++) {
      const p = await connection.getSignaturesForAddress(new PublicKey(from), { limit: 1000, ...(before ? { before } : {}) });
      sigs.push(...p.filter((x: any) => !x.err));
      if (p.length < 1000) break;
      before = p[p.length - 1].signature;
    }
    for (let i = 0; i < sigs.length; i += 4) {
      const txs = await Promise.all(sigs.slice(i, i + 4).map((x: any) => connection.getParsedTransaction(x.signature, { maxSupportedTransactionVersion: 1 }).catch(() => null)));
      for (const tx of txs) {
        if (!tx?.meta) throw new Error("some past transactions couldn't be read — the duplicate check is incomplete"); // fail safe
        const pre = new Map<string, number>((tx.meta.preTokenBalances ?? []).filter((b: any) => b.mint === ORM_MINT).map((b: any) => [b.owner, Number(b.uiTokenAmount.uiAmountString)]));
        for (const b of (tx.meta.postTokenBalances ?? []).filter((b: any) => b.mint === ORM_MINT && !senders.includes(b.owner))) {
          const d = Number(b.uiTokenAmount.uiAmountString) - (pre.get(b.owner) ?? 0);
          if (d > 0) out.set(b.owner, (out.get(b.owner) ?? 0) + d);
        }
      }
    }
  }
  return out;
}

export default function BatchSend() {
  const { connection } = useConnection();
  const { publicKey, signAllTransactions } = useWallet();
  const [text, setText] = useState("");
  const [excl, setExcl] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [balance, setBalance] = useState<number | null>(null);
  const [balanceErr, setBalanceErr] = useState("");
  const [dupOk, setDupOk] = useState(false);

  const alreadyPaid = (pk: PublicKey) => alreadyPaidFrom(connection, pk);
  const exclude = useMemo(() => new Set(excl.split(/[\s,;]+/).filter(Boolean)), [excl]);
  const good = (rows ?? []).filter((r) => !r.error);
  const total = good.reduce((a, r) => a + r.amount, 0);

  const review = async () => {
    const r = parse(text, exclude);
    if (publicKey) for (const x of r) if (!x.error && x.wallet === publicKey.toBase58()) x.error = "this is your own wallet";
    if (publicKey) {
      // never pay twice: skip anyone who already received $ORM from this wallet in its recent history
      setMsg("Checking your recent transfers so nobody is paid twice…");
      try {
        const paid = await alreadyPaid(publicKey);
        for (const x of r) if (!x.error && paid.has(x.wallet)) x.error = `already received ${paid.get(x.wallet)!.toLocaleString()} $ORM from you`;
        // anti-farming block list (bulk-made accounts, farming flags) — fail safe: no answer, no sending
        const bl = await fetch("/api/airdrop/blocked-check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallets: r.filter((x) => !x.error).map((x) => x.wallet) }) });
        if (!bl.ok) throw new Error("the anti-farming block list couldn't be checked");
        const blocked = new Set<string>((await bl.json()).blocked);
        for (const x of r) if (!x.error && blocked.has(x.wallet)) x.error = "blocked by the anti-farming checks";
        setMsg(`Duplicate check passed — ${r.filter((x) => x.error?.startsWith("already")).length} already-paid and ${r.filter((x) => x.error?.startsWith("blocked")).length} blocked wallet(s) skipped.`);
        setDupOk(true);
      } catch (e) {
        setMsg(`⚠️ Duplicate check incomplete (${String((e as Error).message).slice(0, 90)}). Click Review again before sending — don't send until this check passes.`);
        setDupOk(false);
        setRows(r);
        return;
      }
    }
    setRows(r);
    setMsg("");
    if (publicKey) {
      try {
        // all of this wallet's $ORM token accounts, not only the default one
        const res = await connection.getParsedTokenAccountsByOwner(publicKey, { mint: MINT });
        setBalance(res.value.reduce((a, x) => a + Number(x.account.data.parsed.info.tokenAmount.uiAmountString ?? 0), 0));
        setBalanceErr("");
      } catch (e) {
        setBalance(null);
        setBalanceErr(`Couldn't read your $ORM balance (${String((e as Error).message).slice(0, 80)}). Try Review again in a moment.`);
      }
    }
  };

  const send = async () => {
    if (!publicKey || !signAllTransactions || !rows) return;
    if (balance === null) return setMsg("Your $ORM balance couldn't be read yet — click Review again before sending.");
    if (!dupOk) return setMsg("The duplicate-payment check hasn't passed — click Review again before sending.");
    if (rows.some((r) => r.status)) return setMsg("This list was already sent once. Click Review again — the duplicate check will skip everyone who got paid.");
    if (total > balance) return setMsg(`Not enough $ORM: sending ${total.toLocaleString()} but the wallet holds ${balance.toLocaleString()}.`);
    if (!confirm(`Send ${total.toLocaleString()} $ORM to ${good.length} wallets from ${publicKey.toBase58().slice(0, 4)}…? Your wallet will ask you to approve ${Math.ceil(good.length / PER_TX)} transaction(s). Token transfers can't be undone.`)) return;
    const live = await fetch("/api/version", { cache: "no-store" }).then((r) => r.json()).catch(() => null);
    if (live && live.build !== process.env.BUILD_ID) return setMsg("⚠️ This page is out of date — refresh it (Ctrl+Shift+R), then Review and Send.");
    setBusy(true);
    setDupOk(false); // one send per review, always
    try {
      // re-check right before signing: something may have landed since Review
      setMsg("Re-checking for earlier payments…");
      const paidNow = await alreadyPaid(publicKey);
      const blNow = await fetch("/api/airdrop/blocked-check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallets: good.map((r) => r.wallet) }) }).then((x) => (x.ok ? x.json() : Promise.reject(new Error("block list unavailable"))));
      const blockedNow = new Set<string>(blNow.blocked);
      good.filter((r) => blockedNow.has(r.wallet)).forEach((r) => { r.error = "blocked by the anti-farming checks"; });
      if (blockedNow.size) { setRows([...rows]); throw new Error(`${blockedNow.size} wallet(s) were blocked since Review — they're now skipped. Click Review, then Send.`); }
      const late = good.filter((r) => paidNow.has(r.wallet));
      if (late.length) { late.forEach((r) => { r.error = `already received ${paidNow.get(r.wallet)!.toLocaleString()} $ORM`; }); setRows([...rows]); throw new Error(`${late.length} wallet(s) were paid since Review — they're now skipped. Click Review, then Send.`); }
      const from = getAssociatedTokenAddressSync(MINT, publicKey, false, TOKEN_2022_PROGRAM_ID);
      const batches: Row[][] = [];
      for (let i = 0; i < good.length; i += PER_TX) batches.push(good.slice(i, i + PER_TX));
      const fees = await connection.getRecentPrioritizationFees().catch(() => []);
      const sorted = fees.map((f) => f.prioritizationFee).sort((a, b) => a - b);
      const fee = Math.min(2_000_000, Math.max(100_000, sorted[Math.floor(sorted.length * 0.9)] ?? 0)); // ≥ the 90th percentile
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const txs = batches.map((b) => {
        const tx = new Transaction({ feePayer: publicKey, recentBlockhash: blockhash });
        tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 90_000 * b.length + 20_000 }));
        tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee }));
        for (const r of b) {
          const owner = new PublicKey(r.wallet);
          const to = getAssociatedTokenAddressSync(MINT, owner, true, TOKEN_2022_PROGRAM_ID);
          tx.add(createAssociatedTokenAccountIdempotentInstruction(publicKey, to, owner, MINT, TOKEN_2022_PROGRAM_ID));
          tx.add(createTransferCheckedInstruction(from, MINT, to, publicKey, BigInt(Math.round(r.amount * 10 ** DECIMALS)), DECIMALS, [], TOKEN_2022_PROGRAM_ID));
        }
        return tx;
      });
      setMsg(`Approve ${txs.length} transaction(s) in your wallet…`);
      const signed = await signAllTransactions(txs);
      // send EVERY transaction right away (they share one blockhash that's only valid ~1 minute),
      // then confirm them together, re-broadcasting until each confirms or the blockhash expires
      const raws = signed.map((tx) => tx.serialize());
      // dry-run the first one so a broken transaction stops here with a real error instead of silently expiring
      const sim = await connection.simulateTransaction(signed[0]);
      if (sim.value.err) throw new Error(`test run failed: ${JSON.stringify(sim.value.err)} ${(sim.value.logs ?? []).slice(-2).join(" | ")}`);
      const sendErr: (string | null)[] = [];
      for (const raw of raws) { sendErr.push(await connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 5 }).then(() => null, (e) => String(e?.message ?? e).slice(0, 80))); await new Promise((r) => setTimeout(r, 300)); }
      if (sendErr.every(Boolean)) throw new Error(`the node refused every transaction: ${sendErr[0]}`);
      const sigOf = (tx: Transaction) => bs58encode(tx.signature!);
      const all = signed.map(sigOf);
      const done = new Set<number>();
      setMsg(`Sent ${signed.length} transaction(s) — confirming…`);
      for (let round = 0; done.size < signed.length; round++) {
        await new Promise((r) => setTimeout(r, 2000));
        const st = (await connection.getSignatureStatuses(all)).value;
        st.forEach((x, i) => {
          if (done.has(i) || !x) return;
          if (x.err) { batches[i].forEach((r) => { r.status = `failed on-chain: ${JSON.stringify(x.err).slice(0, 60)}`; }); done.add(i); }
          else if (x.confirmationStatus === "confirmed" || x.confirmationStatus === "finalized") { batches[i].forEach((r) => { r.status = "sent"; r.sig = all[i]; }); done.add(i); }
        });
        setRows([...rows]);
        setMsg(`Confirmed ${[...done].filter((i) => batches[i][0].status === "sent").length}/${signed.length} transactions…`);
        if (done.size === signed.length) break;
        const expired = (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight;
        if (expired || round > 60) {
          // last look with full history before calling anything failed (a node can lag behind the chain)
          await new Promise((r) => setTimeout(r, 5000));
          const fin = (await connection.getSignatureStatuses(all, { searchTransactionHistory: true })).value;
          signed.forEach((_, i) => {
            if (done.has(i)) return;
            const x = fin[i];
            batches[i].forEach((r) => { r.sig = all[i]; r.status = x && !x.err ? "sent" : x?.err ? `failed on-chain: ${JSON.stringify(x.err).slice(0, 60)}` : `not confirmed — Review again before retrying${sendErr[i] ? ` [${sendErr[i]}]` : ""}`; });
          });
          break;
        }
        // re-broadcast the ones still pending
        for (const [i, raw] of raws.entries()) if (!done.has(i)) { await connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 5 }).catch(() => null); await new Promise((r) => setTimeout(r, 250)); }
      }
      setRows([...rows]);
      const failed = good.filter((r) => r.status !== "sent").length;
      setMsg(failed ? `Done with ${failed} failed — download the log, fix and re-send only those lines.` : `Done: ${good.length} wallets paid.`);
    } catch (e) {
      setMsg(`Cancelled or failed: ${String((e as Error).message).slice(0, 160)}`);
    } finally {
      setBusy(false);
    }
  };

  const download = () => {
    const csv = ["line,wallet,amount,status,signature", ...(rows ?? []).map((r) => [r.line, r.wallet, r.amount, r.error ? `skipped: ${r.error}` : r.status ?? "not sent", r.sig ?? ""].join(","))].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = `orm-batch-${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.csv`;
    a.click();
  };

  return (
    <div style={{ maxWidth: 860, margin: "0 auto", padding: 20 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h2 style={{ fontFamily: "Cinzel, serif", color: "#f6e2a8" }}>Batch $ORM sender</h2>
        <WalletMultiButton />
      </div>
      <p style={{ opacity: 0.8 }}>One recipient per line: <code>wallet, amount</code> (amount in whole $ORM). Duplicates, bad addresses and excluded wallets are skipped automatically.</p>
      <label style={{ display: "inline-block", margin: "6px 0 10px", cursor: "pointer", color: "#e2b34a" }}>
        📄 Upload CSV (e.g. from the Discord <code>/compile-claims</code> command)
        <input type="file" accept=".csv,.txt,text/csv,text/plain" style={{ display: "none" }}
          onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setText((await f.text()).trim()); setRows(null); setMsg(`Loaded ${f.name} — click Review.`); } e.target.value = ""; }} />
      </label>
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={10} placeholder={"7xKX…9fQ, 5000\nCmFD…wABwVL, 2500"} style={{ width: "100%", fontFamily: "monospace", background: "#10233f", color: "#f6e2a8", border: "1px solid #e2b34a", borderRadius: 8, padding: 10 }} />
      <details style={{ margin: "8px 0" }}>
        <summary>Exclude list (optional) — e.g. wallets blocked by the farming audit</summary>
        <textarea value={excl} onChange={(e) => setExcl(e.target.value)} rows={3} style={{ width: "100%", fontFamily: "monospace", background: "#10233f", color: "#f6e2a8", border: "1px solid #555", borderRadius: 8, padding: 10 }} />
      </details>
      <div style={{ display: "flex", gap: 10, margin: "10px 0" }}>
        <button onClick={review} disabled={busy}>Review</button>
        {rows && <button onClick={send} disabled={busy || !publicKey || good.length === 0}>{publicKey ? `Send ${total.toLocaleString()} $ORM to ${good.length} wallets` : "Connect wallet to send"}</button>}
        {rows && <button onClick={download}>Download log (CSV)</button>}
        {rows && rows.some((r) => !r.error && r.status && r.status !== "sent") && (
          <button onClick={() => { const f = rows.filter((r) => !r.error && r.status && r.status !== "sent" && !/unconfirmed/.test(r.status)); setText(f.map((r) => `${r.wallet}, ${r.amount}`).join("\n")); setRows(null); setMsg(`Loaded ${f.length} failed line(s) — click Review, then Send.`); }}>Retry failed lines</button>
        )}
      </div>
      {msg && <p style={{ color: "#f6e2a8" }}>{msg}</p>}
      {rows && (
        <>
          <p>{good.length} to pay · {rows.length - good.length} skipped · total {total.toLocaleString()} $ORM{balance !== null ? ` · your balance ${balance.toLocaleString()} $ORM` : ""}{balanceErr ? ` · ⚠️ ${balanceErr}` : ""} · ~{(good.length * 0.0021).toFixed(3)} SOL max for new accounts + fees</p>
          <table style={{ width: "100%", fontSize: 13, borderCollapse: "collapse" }}>
            <tbody>
              {rows.map((r) => (
                <tr key={r.line} style={{ borderBottom: "1px solid #223" }}>
                  <td style={{ opacity: 0.6 }}>{r.line}</td>
                  <td style={{ fontFamily: "monospace" }}>{r.wallet.slice(0, 6)}…{r.wallet.slice(-6)}</td>
                  <td>{Number.isFinite(r.amount) ? r.amount.toLocaleString() : "—"}</td>
                  <td style={{ color: r.error ? "#e57373" : r.status === "sent" ? "#5fd07a" : r.status ? "#e57373" : "#aaa" }}>
                    {r.error ? `skip: ${r.error}` : r.status === "sent" ? <a href={`https://solscan.io/tx/${r.sig}`} target="_blank" rel="noreferrer">sent ↗</a> : r.status ?? "ready"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}
