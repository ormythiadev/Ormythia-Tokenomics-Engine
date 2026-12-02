# Hosting the bots on Railway

The same bots as [HOSTING.md](HOSTING.md) (VPS + systemd), packaged for Railway: one Docker image (`/Dockerfile`), three services, each running `keeper/scripts/daemon.ts` with a different `ROLE`. Railway's own cron can't run more often than every 5 minutes, so each service is an always-on scheduler. It runs the keeper pipeline every minute (at :05 s), the publisher snapshot hourly, and the watchdog every 5 minutes. A job that crashes or times out posts to `ALERT_WEBHOOK_URL`.

| Service | `ROLE` | Variables (from your vault) | Volume |
|---|---|---|---|
| `keeper` | keeper | `RPC_URL` (Helius keeper key + rebates), `KEYPAIR_JSON` (keeper key) | `/data` |
| `publisher` | publisher | `RPC_URL` (Helius publisher key), `KEYPAIR_JSON` (publisher key) | `/data` (snapshots for the weekly roots) |
| `watchdog` | watchdog | `RPC_URL` (your independent provider), `KEYPAIR=ephemeral` | `/data` |

## Plan: Pro if you can
- **Pro** ($20/mo, includes $20 of usage) adds **static outbound IPs**. That lets you lock each Helius key to its Railway service in the Helius dashboard, so a leaked key is useless elsewhere. Three small services should fit inside the included usage.
- **Hobby** ($5/mo, includes $5 of usage, then about $10/GB-RAM-month and $20/vCPU-month) works too, but **without IP locking**. The Helius keys are then protected only by staying secret, which sealed variables help with. Expect roughly $8–15/mo all in. Check the usage page after the first week.

## Steps

1. **Accounts:** turn on **2FA on GitHub and on Railway**. Anyone who can push to this repo's `main` or edit the Railway project can run code next to your bot keys.
2. **Project:** railway.com → New Project → *Deploy from GitHub repo* → `ormythiadev/Ormythia-Tokenomics-Engine`. Railway finds `/Dockerfile` automatically. Rename the service to `keeper`. Add two more services from the same repo: `publisher` and `watchdog`. For each service:
   - **Settings → Region:** US East (Virginia).
   - **Settings → Deploy:** restart policy *Always*. Branch: `main`.
   - **Add a volume** (⌘K → Volume, or right-click the service) mounted at **`/data`**.
   - Don't deploy yet.
3. **Variables from your vault.** This needs the Railway CLI on this computer: `npm i -g @railway/cli`, then `railway login`, then `railway link` and pick the project. Then from `keeper/`:
   ```bash
   node scripts/vault.ts railway-set keeper --service keeper
   node scripts/vault.ts railway-set publisher --service publisher
   node scripts/vault.ts railway-set watchdog --service watchdog
   ```
   Each command asks for your vault passphrase. Secrets go to Railway through stdin, so they never appear on screen, in shell history or in the process list. Without the CLI, use `node scripts/vault.ts railway-env <role> --show`, paste the output into the service's **Variables → Raw Editor**, then clear the terminal.
4. **Seal the secrets:** in each service's Variables, use the ⋮ menu → **Seal** on `RPC_URL`, `KEYPAIR_JSON` and `ALERT_WEBHOOK_URL`. After that they can't be read back from the UI or API.
5. **Static IPs (Pro):**
   - In the `keeper` and `publisher` services, go to **Settings → Networking → Enable Static IPs**, then redeploy.
   - In the Helius dashboard, add each service's IPs to that key's **Allowed IPs**.
   - The watchdog doesn't use Helius.
   - Your Helius *launch* key stays unlocked for your own computer.
6. **Launch day** (after `launch.ts init`):
   - Set `TOKEN_MINT` on all three services.
   - Set `EXPECTED_MULTISIG` and `MULTISIG` on the watchdog.
   - Then **Deploy**.
   - Logs: *Deployments → View logs*. Look for `scheduler up: pipeline`, then one `✔ oracle … ✔ crank … ✔ balance` block a minute.
7. **Before launch, optional:** set `RUN_ON_START=1` on the watchdog so it checks once right after each deploy.

## Day to day

- **Code updates:** pushing to `main` redeploys all three services. The scheduler lets a running job finish before the old container stops. To control deploys yourself, turn off auto-deploy in each service's settings and click Deploy.
- **Weekly / daily rewards** run inside the publisher service, because the snapshot data lives on its volume. Open a shell in the running service (Railway's *Shell* / `railway ssh --service publisher`; check the current Railway docs for the exact command). Then follow `LAUNCH.md` Step 5, running from `/data`:
  ```bash
  cd /data && node /app/keeper/scripts/weekly.ts --events data/events.jsonl --activity data/activity-week.json
  ```
- **Alerts:** add a Discord webhook later with `node scripts/vault.ts set ALERT_WEBHOOK_URL`, then re-run `railway-set` for each service and re-seal.
- **Rotating a key:**
  - Stolen bot key: create a new one with `vault.ts new-keypair KEEPER2`, update the service's `KEYPAIR_JSON`, and rotate it on-chain with a multisig `set_roles` proposal (48h time lock).
  - Leaked Helius key: revoke it in the Helius dashboard and set a new one.
- **Same checks as the VPS setup:** the watchdog alerts on low bot balances, a stalled pipeline, unsplit revenue, and every on-chain check in `LAUNCH.md`.
