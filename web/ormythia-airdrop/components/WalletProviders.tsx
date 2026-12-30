"use client";
// Wraps the app with a Solana connection + wallet connection (Phantom, Solflare, Backpack… are
// detected automatically through the Wallet Standard — no per-wallet packages needed).
import { ReactNode, useEffect, useState } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import "@solana/wallet-adapter-react-ui/styles.css";

// Use your own RPC URL (e.g. a Helius key restricted to your domain in the Helius dashboard).
// The public mainnet RPC works for testing but rate-limits real traffic.
// The public RPC refuses browser requests, so pages talk to this site's own /api/rpc relay.
const RPC_URL = process.env.NEXT_PUBLIC_SOLANA_RPC_URL ?? (typeof window !== "undefined" ? `${window.location.origin}/api/rpc` : "https://api.mainnet-beta.solana.com");

export default function WalletProviders({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(typeof window === "undefined");
  useEffect(() => {
    let stop = false;
    fetch("/api/rpc/session", { credentials: "same-origin", cache: "no-store" })
      .then((r) => { if (!stop && r.ok) setReady(true); else if (!stop) setReady(true); })
      .catch(() => { if (!stop) setReady(true); });
    return () => { stop = true; };
  }, []);
  if (!ready) return null;
  return (
    <ConnectionProvider endpoint={RPC_URL} config={{ commitment: "confirmed" }}>
      <WalletProvider wallets={[]} autoConnect>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
