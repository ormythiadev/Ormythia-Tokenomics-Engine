# Hosting the bots: Helius RPC + servers

> **Live:** keeper (server A), publisher (server B) and the separate watchdog (server C) are running. Use this guide to rebuild or move a server; pin installs to a commit with `REF=<full hash>`.

This guide sets up the **keeper** (every-minute pipeline), the **publisher** (holder snapshot every 10 min, hourly holder SOL rewards, the daily airdrop, plus the weekly game-token roots) and the **watchdog** (read-only alerts). Everything here is scripted in `keeper/ops/server/`. Do steps 1–4 **before launch day**, because the bot addresses go into `launch.config.json`. Turn the bots on in step 5, right after `launch.ts init`.

## What you'll have

| Server | Runs | RPC | Holds |
|---|---|---|---|
| **A — keeper** | `tokenomics-pipeline.timer` (every minute: oracle → crank → balance/rebates; every 5th minute also buyback and LP deposit + burn) | Helius key #1 | keeper key only |
| **B — publisher + watchdog** | `tokenomics-snapshot.timer` (every 10 min), `tokenomics-hourly.timer` (hourly SOL rewards), `tokenomics-daily.timer` (daily airdrop), weekly roots by hand (`tk-run`), `tokenomics-watchdog.timer` (every 5 min) | Helius key #2; watchdog on a **different provider** | publisher key only |
| **C — watchdog (recommended)** | `tokenomics-watchdog.timer` (every 5 min) on a small separate server at a **different provider** (`install.sh watchdog`, `server-push watchdog <host>`). It then keeps alerting even if server B is lost. Running it on B works, but one outage then silences both the publisher and its alarm. | independent RPC (`WATCHDOG_RPC_URL`) | no signing key |

The keeper and the publisher run on separate machines, so one stolen server can't do both jobs. Both bots are bounded on-chain anyway: they can't move funds anywhere except the fixed vaults. The deploy wallet and `DkUoDn…` never go on either server.

Rough monthly cost. Prices change, so check each provider's pricing page:

- **Two small VPS** (Ubuntu 24.04, 1–2 vCPU, 2 GB RAM). DigitalOcean's Basic 2 GB droplet is reported at about $12/month each. Hetzner's US CPX11 is reported at about $20/month after its 2026 price increases.
- **Helius Developer plan:** $49/month for 10M credits, 50 requests/s, 5 sendTransaction/s. The Free plan's 1M credits and 1 sendTransaction/s are **not enough** for an every-minute keeper.
- **Bot fees:** about 0.04 SOL/day in base fees. Priority fees are capped at 0.00005 SOL per transaction, so the worst case is about 0.29 SOL/day.

**Credit estimate.** The pipeline makes roughly 40–80 RPC calls a minute after graduation, which is about 2–4M credits/month. The 10-minute snapshot (one 10-credit `getProgramAccounts`, ~45k credits/month) is small; the hourly rewards job costs about one credit per holder paid plus a few reads, and the Pump fee-recipient lookup is cached for 6h. Check real usage in the Helius dashboard during the first week and set a usage alert there.

## 0. Your encrypted vault (this computer)

Keep every secret in one encrypted file: Helius keys, the watchdog RPC URL, the webhook, and optionally the deploy keypair. You type them into hidden prompts, so they never land in chats, files or shell history.
```bash
cd keeper
node scripts/vault.ts init        # choose a passphrase (≥ 12 chars) — write it down OFFLINE
node scripts/vault.ts setup       # Helius keeper/publisher keys, watchdog RPC, alert webhook
node scripts/vault.ts check       # live test of every key
node scripts/vault.ts list        # names + masked values
node scripts/vault.ts server-env keeper    # prints /etc/tokenomics/keeper.env, filled in, to paste on the server
node scripts/vault.ts run --role launch --keypair DEPLOY -- node scripts/launch.ts preflight --config launch.config.json
```
- **Commit guard:** after cloning, run `git config core.hooksPath .githooks` once. A pre-commit check then refuses any commit containing a private key, an RPC API key or a webhook token.
- **Encryption:** AES-256-GCM with a key derived from your passphrase by scrypt. The file is `~/.config/ormythia/vault.enc`, readable only by you. A wrong passphrase or any tampering is detected.
- **Recovery:** if the passphrase is lost, the vault can't be recovered. Back up the file, and separately keep offline backups of keypairs.
- **Keypairs:** `import-keypair DEPLOY ~/.config/solana/id.json` stores the deploy key encrypted. `run --keypair DEPLOY` writes it only to a RAM-backed temp file for that one command and deletes it afterwards. Once the vault holds the deploy key and you have an offline backup, you can remove the plaintext `id.json`.

## 1. Helius (you sign up; keys never go in git)

1. Create an account at helius.dev and choose the **Developer** plan.
2. In the dashboard, create **two API keys**: `keeper` and `publisher`. Separate keys let you revoke one without stopping the other.
3. After step 2 below (once the servers exist), set each key's **Access Control → Allowed IPs** to its server's public IP. A leaked key is then useless anywhere else. Helius calls skipping this a common mistake.
4. Each RPC URL looks like `https://mainnet.helius-rpc.com/?api-key=<KEY>`. It only ever goes into `/etc/tokenomics/*.env` on the server, which is root-owned and readable only by that bot's user.

The bots use Helius's `getPriorityFeeEstimate` automatically on a Helius URL. The level comes from `PRIORITY_LEVEL`, default `High`. The fee is capped by `PRIORITY_MAX_LAMPORTS_PER_TX` (`keeper/src/fees.ts`); on other RPCs a fixed fee is used.

**Backrun rebates (keeper, on by default):** `HELIUS_REBATES=on` in `keeper.env` adds `rebate-address=<keeper wallet>` to the keeper's Helius URL. Helius then runs a post-trade backrun auction on each swap and pays **50% of the arbitrage profit our trade creates** to the keeper wallet in SOL, in the same block. This applies to mainnet single transactions only; Helius states "only post-trade backruns - no frontrunning allowed". Our swaps keep their on-chain min-out, 1%-of-pool and oracle checks, so a bad fill is refused either way. The arbitrage also pushes the price back toward the oracle median, so buybacks can resume sooner. Rebates top up the keeper's gas. Its balance is capped: above `KEEPER_SWEEP_ABOVE_SOL` (5) the pipeline's last step sends everything down to `KEEPER_KEEP_SOL` (2) into the revenue PDA, where it is split like any revenue. Each run logs `keeper X SOL (+Y since last run: rebates − fees)` in `journalctl -u tokenomics-pipeline`. Set `HELIUS_REBATES=off` to opt out, or `HELIUS_REBATE_ADDRESS=<address>` to send rebates elsewhere.

**Watchdog RPC:** use an independent provider's free tier (any reputable Solana RPC), so a problem at Helius can't hide a problem on-chain. Every 5 minutes it uses about 350k calls/month.

## 2. Servers

1. **Provider account** (e.g. DigitalOcean): turn on **2FA**. Under *Settings → Security → SSH keys*, add this computer's server-login key: `~/.ssh/id_ed25519_ormythia_servers.pub` for the keeper server, and a separate `~/.ssh/id_ed25519_ormythia_publisher.pub` for the publisher server, so each can be revoked on its own.
2. **Create two servers**, also called droplets:
   - Ubuntu **24.04 LTS**, Basic, **2 GB RAM**, region **New York or Virginia** (US-East)
   - authentication: **SSH key only**, picking that key
   - names `ormythia-keeper` and `ormythia-publisher`
   - turn on the provider's free monitoring
3. **Short names on this computer.** Add to `~/.ssh/config`, using your servers' IPs:
   ```
   Host ormythia-keeper
     HostName <keeper server IP>
     User root
     IdentityFile ~/.ssh/id_ed25519_ormythia_servers
     IdentitiesOnly yes
   Host ormythia-publisher
     HostName <publisher server IP>
     User root
     IdentityFile ~/.ssh/id_ed25519_ormythia_publisher
     IdentitiesOnly yes
   ```
   Test with `ssh ormythia-keeper` (answer `yes` to the first fingerprint question) and type `exit`.
4. **Install** the bots' software on each server. It's read first, then run:
   ```bash
   REF=<full commit hash you reviewed, e.g. from `git rev-parse HEAD`>
   ssh ormythia-keeper "curl -fsSL https://raw.githubusercontent.com/ormythiadev/Ormythia-Tokenomics-Engine/$REF/keeper/ops/server/install.sh -o install.sh && REF=$REF bash install.sh keeper"
   ssh ormythia-publisher "curl -fsSL https://raw.githubusercontent.com/ormythiadev/Ormythia-Tokenomics-Engine/$REF/keeper/ops/server/install.sh -o install.sh && REF=$REF bash install.sh publisher watchdog"
   ```
   `REF` pins both the installer and the code to exactly the commit you reviewed.
   It turns on security updates, sets a firewall that allows SSH only (the bots only connect outward), and installs Node 26 and the code at `/opt/tokenomics`. It creates the locked-down users `tk-keeper` / `tk-publisher` / `tk-watchdog` and sandboxed systemd timers. The timers stay **off** until the settings are filled in.
5. **Send each bot its key and settings from your vault.** They go straight through SSH: nothing is written to this computer or shown on screen.
   ```bash
   cd keeper
   node scripts/vault.ts server-push keeper ormythia-keeper
   node scripts/vault.ts server-push publisher ormythia-publisher
   node scripts/vault.ts server-push watchdog ormythia-publisher
   ```
   Then re-run the installer on each server. It gives each key to its bot's user, and the installer's own key generation is skipped because a key is now present.
   ```bash
   ssh ormythia-keeper "REF=$REF bash install.sh keeper"
   ssh ormythia-publisher "REF=$REF bash install.sh publisher"
   ssh <watchdog host> "REF=$REF bash install.sh watchdog"     # separate server recommended (row C above)
   ```
6. **Lock the Helius keys:** in the Helius dashboard, set the *keeper* key's **Allowed IPs** to the keeper server's IP and the *publisher* key's to the publisher server's IP. The *launch* key stays usable from your own computer.

## 3. Fund

Your bot addresses are in `node scripts/vault.ts list`, and already in `launch.config.json`. Fund the keeper with ≥ 2 SOL and the publisher with ≥ 0.5 SOL before launch; `launch.ts preflight` checks this. The watchdog needs its alert webhook (`ALERT_WEBHOOK_URL`, its timer stays off without it); also create a free healthchecks.io check and set `HEARTBEAT_URL`, so you're told if the watchdog itself stops. Later, run `node scripts/vault.ts set ALERT_WEBHOOK_URL`, then repeat step 5.

## 4. Check before turning on

```bash
ssh -t ormythia-keeper tk-run keeper rpc-check.ts
ssh -t ormythia-publisher tk-run publisher rpc-check.ts
```
This is read-only. It checks the RPC answers on mainnet and is in sync, shows its latency, and checks that the Helius priority-fee estimate works and what it will cost. It also checks the wallet has SOL and, after `init`, that the on-chain config lists this wallet as keeper or publisher.

## 5. Turn on (launch Step 5, after `launch.ts init` / `treasury` / `handover`)

Fill in the launch values from this computer, then re-run the installer. It enables the timers only when no `<…>` placeholders remain:
```bash
cd keeper
node scripts/vault.ts server-push keeper ormythia-keeper --set TOKEN_MINT=<mint>
node scripts/vault.ts server-push publisher ormythia-publisher --set TOKEN_MINT=<mint> --set SQUADS_VAULT=<vault>
node scripts/vault.ts server-push watchdog ormythia-publisher --set TOKEN_MINT=<mint> --set EXPECTED_MULTISIG=<vault> --set MULTISIG=<multisig> --set GUARDIAN_MULTISIG=<guardian multisig> --set EXPECTED_GUARDIAN=<guardian vault> --set LAUNCH_TS=<unix time of the coin's launch> --set REQUIRED_EXCLUDED=<the exchange/team wallets from exclude.json, comma-separated>
ssh ormythia-keeper "REF=$REF bash install.sh keeper" && ssh ormythia-publisher "REF=$REF bash install.sh publisher watchdog"
ssh ormythia-keeper "systemctl list-timers 'tokenomics-*'"
ssh ormythia-keeper journalctl -u tokenomics-pipeline -f     # watch the first few minutes (Ctrl-C to stop)
```
Before graduation the pipeline only cranks fees and splits revenue; oracle, buyback and LP report "not graduated" and skip. After graduation it needs 10 oracle samples (about 10 minutes) before the first buyback.

## Day-to-day

- **Hourly holder SOL** (automatic on server B). `tokenomics-hourly.timer` runs `hourly.ts` at :03 each hour: it pays every hourly root whose 1h veto has passed, then publishes the hour that just ended. Its data files are pinned to IPFS with your Pinata key (`vault.ts set ENV_PUBLISHER_PINATA_JWT`, then `server-push publisher`). Pushing payouts costs about 5,000–25,000 lamports per holder paid.
- **Gas self-balancing.** Neither bot needs manual top-ups once running:
  - **Keeper:** Helius backrun rebates flow in, and anything above 5 SOL is swept into the revenue PDA (down to 2 SOL).
  - **Both bots:** each hourly SOL root tops the keeper back up toward 2 SOL and the publisher toward 0.5 SOL. This is at most 0.05 SOL each per hour, from the rewards SOL, listed in the data file and capped by the watchdog. Closed reward roots also refund their rent to the publisher.
  - **Starting balances:** fund the keeper with ~2 SOL and the publisher with ~0.5 SOL at launch. The watchdog still alerts if either drops below `MIN_KEEPER_SOL` / `MIN_PUBLISHER_SOL`.
- **Daily airdrop** (automatic on server B). `tokenomics-daily.timer` runs `daily.ts` at :20 each hour. It pays every daily root whose 4h veto has passed (so wallets receive tokens within ~1h after the veto ends), and when the game website's signed connects feed has a new day (`CONNECTS_FEED_URL`, `CONNECTS_FEED_SIGNER` in `publisher.env`), it airdrops **100%** of the airdrop vault's free tokens to that day's connected holders. Until `CONNECTS_FEED_URL` is set it only pushes claims. Wallets can also self-claim with their proof; the on-chain bitmap prevents double payment.
- **Weekly game tokens** (publisher, by hand on server B), only once the game's weekly payouts are built (FEEDS.md). Until then the tokens just accumulate in the rewards vault; nothing pays them out. Each weekly root then distributes 100% of them:
  ```bash
  tk-run publisher weekly.ts --game-feed https://<game backend>/feeds/game/latest --publish --auto-upload
  tk-run publisher push-claims.ts --file data/weekly/weekly-<epoch>.json     # after the 24h veto window
  ```
- **Update the code:** `sudo REF=<full commit hash> bash install.sh <roles>` installs exactly that reviewed commit (without `REF` it takes the tip of `main`). Running timers pick up the new code on their next run.
- **Excluded wallets:** `/var/lib/tokenomics/publisher/data/exclude.json` (created as `[]`) lists wallets that never earn rewards or airdrops: exchanges, team and market-maker wallets. It must stay a valid JSON array — a missing or broken file stops the reward jobs instead of silently paying those wallets.
- **Alerts you may get:**
  - `KEEPER WALLET LOW`: top up the keeper.
  - `KEEPER PIPELINE STALLED`: no oracle sample for over 10 minutes after graduation. Check `systemctl status tokenomics-pipeline.timer` and `journalctl -u tokenomics-pipeline`.
  - `revenue PDA … not being split`: the crank is stuck.
  - `<unit> failed`: a bot crashed or timed out.
  - Plus every on-chain check described in `LAUNCH.md`.
- **Lost or stolen server or key:**
  - Rotate the Helius key in its dashboard.
  - Switch the stolen key off at once with the guardian (`launch.ts guardian-disable --role keeper|publisher`).
  - Make a new bot key in the vault (`vault.ts set KEYPAIR_PUBLISHER` with a fresh keypair, or remove it and re-run `vault.ts bootstrap`), install a fresh server and `server-push` it.
  - Register the new key on-chain through the main multisig: `launch.ts set-roles-propose --publisher <new key>` → approve → `set-roles-execute` (48h time lock).
  - A stolen keeper key can only make bounded swaps into fixed vaults. A stolen publisher key is limited by the payout caps and veto windows (see `LAUNCH.md` → "Protecting the reward and airdrop vaults").
- **Tuning:** `PRIORITY_LEVEL` (`Medium` is cheaper, `VeryHigh` lands faster when the network is congested) and `PRIORITY_MAX_LAMPORTS_PER_TX` in `keeper.env`. The watchdog thresholds `MIN_KEEPER_SOL`, `MAX_ORACLE_AGE_SECS` and `REVENUE_STALL_SOL` are in `watchdog.env`.
