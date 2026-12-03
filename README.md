# Ormythia Tokenomics Engine

On-chain tokenomics for the Ormythia game's Pump.fun token: Solana/Anchor programs that split creator-fee revenue, buy back the token, add permanently-locked liquidity, and pay holders, plus the bots that run them.

> **Status:** pre-launch. Self-audited (see [AUDIT.md](AUDIT.md)); verified on devnet and on mainnet forks against the real Pump / PumpSwap / Squads programs. Program IDs below are not yet deployed on mainnet.

## How revenue flows

```
Pump creator fees (100% locked to the revenue PDA)
  ├─ 50% rewards ── 10% → alpha-NFT reserve (50 NFTs × 0.2%)
  │                 90% → hourly SOL to holders (hourly TWAB × age bracket ×1/×2/×3/×5)
  ├─ 40% buyback ── 2/3 swapped for the token (≤ 1% of pool per swap, one swap per 5 minutes,
  │                       oracle-guarded) → tokens: LP match first, rest 50/50 daily airdrop / weekly game-token rewards
  │                 1/3 LP SOL → paired with tokens, deposited into PumpSwap, LP tokens burned
  ├─  5% treasury ─ SOL locked until 2028-01-01 00:00 UTC (token_locks)
  └─  5% dev ───── SOL, paid monthly on the 1st
```

## Repository

| Path | What |
|---|---|
| `programs/buyback_splitter` | Revenue split, buybacks and LP (PumpSwap CPIs with oracle, size, slippage and tamper guards), merkle reward distributor, NFT drip, dev SOL. Frozen (immutable) after launch. |
| `programs/token_locks` | Treasury time lock; authority and upgrade authority = the Squads multisig (governance can be added later). |
| `keeper/` | Bots (every-minute keeper pipeline, publisher, watchdog), launch orchestration, encrypted secrets vault, signed activity feeds. |
| `keeper/ops/server/` | One-shot server installer and sandboxed systemd units. |
| `idls/` | Program interfaces (ours and Pump's). |

## Documents

- [TOKENOMICS.md](TOKENOMICS.md): design, permissions, trust model
- [LAUNCH.md](LAUNCH.md): step-by-step mainnet launch runbook
- [HOSTING.md](HOSTING.md): bot hosting (Helius RPC, two VPS servers, encrypted vault)
- [FEEDS.md](FEEDS.md): spec for the signed game and website-connect feeds
- [AUDIT.md](AUDIT.md): invariants, known risks, self-audit results
- [SECURITY.md](SECURITY.md): report vulnerabilities privately to **OrmythiaDev@gmail.com**

## Build and test

```bash
anchor build
cargo test -p buyback_splitter -p token_locks     # unit, LiteSVM integration and property tests
cd keeper && npm ci && npm test && npx tsc --noEmit
git config core.hooksPath .githooks              # pre-commit check that blocks committed secrets
```

Toolchain: Anchor 1.2.2, Rust 1.89, Node 26. Program IDs: `buyback_splitter` `3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT`, `token_locks` `3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE`.
