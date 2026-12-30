# Ormythia Tokenomics Engine

On-chain tokenomics for the Ormythia game's Pump.fun token: Solana/Anchor programs that split creator-fee revenue, buy back the token, add permanently-locked liquidity, and pay holders, plus the bots that run them.

> **Status: live on Solana mainnet since 2026-12-05.** Self-audited plus five independent AI review rounds (see [AUDIT.md](AUDIT.md)); verified on mainnet forks against the real Pump / PumpSwap / Squads programs.

## Live deployment (mainnet)

| | Address |
|---|---|
| **$ORM mint** (Ormythia Coin, Token-2022, 1B supply, no mint/freeze authority) | `KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN` |
| `buyback_splitter` program | `3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT` |
| `token_locks` program | `3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE` |
| `egg_shop` program ([EGGS.md](EGGS.md)) | `2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB` |
| Squads multisig (2-of-3, 48h time lock) | `8BAKivUqt8gS8saCFGCFq41sCJjC3oPnNkNncLJHfw6R` |
| Multisig vault: admin + upgrade authority of all three programs | `EVRLH3GUtxPfJttfgHJBMem8c4B4D9zPwDxPzEDdMwZ` |
| Guardian multisig (2-of-3, no time lock: veto roots, switch bots off) | `9NuLC2dxsMQ9RyzHvBih3jD8Tb4P1GiLGn8E1Znuwwe2` |
| Revenue PDA (100% of creator fees, locked) | `7MNSsXvw7ptJJUVcfHKupjhoKxkFuE6sGvoJfyCkN1cs` |
| Buyback vault (also receives egg sales) | `CDzo1Gfv2aikonCfnESWEQwnoH3ji3MdHWpyvjBhA4Bs` |
| Rewards vault | `FZpQEJbWKau2jBLR6nTpyKHRdtVL8eAKaYEdCjf6pguc` |
| Treasury lock (unlocks 2028-01-01 00:00 UTC) | `Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa` |
| Keeper bot | `CmFDQKBa4wi3ac3tScmFyDn88QecZdNJer2uvJwABwVL` |
| Publisher bot | `CrmQPaychvjMHNYrKLgMXVW1ynrPdGeTXGAz42yefZsY` |

Verify any of these yourself: `solana program show <program id>` shows the multisig vault as upgrade authority, and `keeper/scripts/watchdog.ts` (read-only) re-checks every invariant.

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
| `programs/buyback_splitter` | Revenue split, buybacks and LP (PumpSwap CPIs with oracle, size, slippage and tamper guards), merkle reward distributor, NFT drip, dev SOL. Upgradeable only by the multisig during the bake-in, then frozen (immutable). |
| `programs/token_locks` | Treasury time lock; authority and upgrade authority = the Squads multisig (governance can be added later). |
| `programs/egg_shop` | Egg shop: $5 per egg in ORM at the live price, max 4 per wallet, payments go only to the buyback vault. The `$5` upgrade is live. Sales stay closed until the price feed has 6 records from the last hour. |
| `keeper/` | Bots (every-minute keeper pipeline, publisher, watchdog), launch orchestration, encrypted secrets vault, signed activity feeds. |
| `keeper/ops/server/` | One-shot server installer and sandboxed systemd units. |
| `idls/` | Program interfaces (ours and Pump's). |
| `web/ormythia-eggs/` | Drop-in Next.js egg shop page for ormythia.fun (no backend needed). |
| `web/ormythia-airdrop/` | Drop-in Next.js daily check-in page + signed feed for the 00:00 UTC airdrop. |

## Documents

- [TOKENOMICS.md](TOKENOMICS.md): design, permissions, trust model
- [LAUNCH.md](LAUNCH.md): how the mainnet launch was run (remaining step: freeze `buyback_splitter`)
- [HOSTING.md](HOSTING.md): bot hosting (Helius RPC, keeper / publisher / watchdog servers, encrypted vault)
- [EGGS.md](EGGS.md): egg shop contract and website integration
- [FEEDS.md](FEEDS.md): spec for the signed game and website-connect feeds
- [AUDIT.md](AUDIT.md): invariants, known risks, self-audit results
- [SECURITY.md](SECURITY.md): report vulnerabilities privately to **OrmythiaDev@gmail.com**

## Build and test

```bash
anchor build
cargo test -p buyback_splitter -p token_locks -p egg_shop   # unit, LiteSVM integration and property tests
cd keeper && npm ci && npm test && npx tsc --noEmit
git config core.hooksPath .githooks              # pre-commit check that blocks committed secrets
```

Toolchain: Anchor 1.2.2, Rust 1.89, Node 26.

## License and disclaimer

Licensed under the [Apache License, Version 2.0](LICENSE) (see also [NOTICE](NOTICE)). Anyone may
read, audit, fork and integrate these contracts and tools under its terms.

The software and the deployed programs are provided **"AS IS", without warranties or conditions
of any kind**, and, to the extent permitted by law, the authors and contributors are not liable
for any damages or losses from their use (license sections 7 and 8). Smart contracts move real
funds and can contain bugs: review the code and audits yourself before relying on or
integrating them. Nothing in this repository is financial, investment or legal advice, or an
offer of any token.
