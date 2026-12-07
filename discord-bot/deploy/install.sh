#!/usr/bin/env bash
# Run on the server (as a sudo user) from the uploaded bot folder: installs to /opt, systemd service, env file.
# The env file gets ALERT_WEBHOOK_URL from the tokenomics watchdog config on this same server; the Discord token
# and airdrop admin token are added separately (never printed).
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
sudo id -u ormy-bot >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin ormy-bot
sudo mkdir -p /opt/ormythia-discord-bot /etc/ormythia
sudo rsync -a --delete --exclude node_modules --exclude data --exclude deploy "$SRC"/ /opt/ormythia-discord-bot/
cd /opt/ormythia-discord-bot && sudo npm ci --omit=dev --silent
ENVF=/etc/ormythia/discord-bot.env
sudo touch "$ENVF" && sudo chmod 640 "$ENVF" && sudo chown root:ormy-bot "$ENVF"
if ! sudo grep -q '^ALERT_WEBHOOK_URL=' "$ENVF"; then
  sudo sh -c "grep -h '^ALERT_WEBHOOK_URL=' /etc/tokenomics/watchdog.env >> $ENVF"
fi
for kv in "EVENT_START=2026-12-07T00:00:00Z" "EVENT_END=2026-12-18T00:00:00Z" "AIRDROP_SITE=https://airdrop.ormythia.fun"; do
  sudo grep -q "^${kv%%=*}=" "$ENVF" || echo "$kv" | sudo tee -a "$ENVF" >/dev/null
done
sudo cp "$SRC/deploy/ormythia-discord-bot.service" /etc/systemd/system/
sudo systemctl daemon-reload
if sudo grep -q '^DISCORD_TOKEN=.' "$ENVF"; then sudo systemctl enable --now ormythia-discord-bot && sudo systemctl restart ormythia-discord-bot && echo "bot running"; else echo "installed — add DISCORD_TOKEN to $ENVF, then: sudo systemctl enable --now ormythia-discord-bot"; fi
