#!/usr/bin/env bash
# One-shot server setup for the tokenomics bots on a fresh Ubuntu 24.04 VPS (run as root).
#
#   curl -fsSLO https://raw.githubusercontent.com/ormythiadev/Ormythia-Tokenomics-Engine/main/keeper/ops/server/install.sh
#   less install.sh                 # read it first
#   sudo bash install.sh keeper     # roles: keeper | publisher | watchdog (any combination)
#
# What it does (idempotent — safe to re-run, e.g. to update to the latest main):
#   * security updates on, firewall = SSH only (the bots make outbound connections only)
#   * Node.js 26 from NodeSource
#   * code at /opt/tokenomics (root-owned, read-only to the bots), `npm ci --omit=dev`
#   * one locked-down system user per role: tk-keeper / tk-publisher / tk-watchdog
#   * secrets in /etc/tokenomics (env files 0640, keypairs 0400 — readable only by that role)
#   * state in /var/lib/tokenomics/<role>, logs in journald
#   * systemd timers: pipeline every minute (keeper), snapshot every 10 min + hourly SOL rewards + daily airdrop (publisher),
#     watchdog every 5 min — enabled only once that role's env file and key are filled in
set -euo pipefail

REPO="${REPO:-https://github.com/ormythiadev/Ormythia-Tokenomics-Engine.git}"
BRANCH="${BRANCH:-main}"
# REF=<full commit hash>: install exactly that reviewed commit (recommended on the key-holding
# servers) instead of whatever the branch tip is right now.
REF="${REF:-}"
NODE_MAJOR="${NODE_MAJOR:-26}"
APP=/opt/tokenomics
ETC=/etc/tokenomics
VAR=/var/lib/tokenomics

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo bash install.sh <roles>)"; exit 1; }
[ $# -ge 1 ] || { echo "usage: install.sh keeper|publisher|watchdog [...]"; exit 1; }
for r in "$@"; do case "$r" in keeper|publisher|watchdog) ;; *) echo "unknown role: $r"; exit 1;; esac; done

echo "== packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq git curl ca-certificates gnupg ufw unattended-upgrades jq
dpkg-reconfigure -f noninteractive unattended-upgrades

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt "$NODE_MAJOR" ]; then
  echo "== Node.js $NODE_MAJOR (NodeSource apt repo)"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q && apt-get install -yq nodejs
fi
node --version

echo "== firewall (SSH only)"
ufw allow OpenSSH >/dev/null
ufw --force enable >/dev/null
ufw status | head -3

echo "== code → $APP ($BRANCH)"
if [ -d "$APP/.git" ]; then
  git -C "$APP" fetch -q origin "$BRANCH" || { echo "git fetch failed — not deploying stale code"; exit 1; }
  git -C "$APP" checkout -q "$BRANCH" || exit 1
  git -C "$APP" reset -q --hard "origin/$BRANCH" || exit 1
else
  git clone -q --branch "$BRANCH" "$REPO" "$APP"
fi
if [ -n "$REF" ]; then
  case "$REF" in *[!0-9a-f]*) echo "REF must be a full commit hash"; exit 1;; esac
  [ "${#REF}" -eq 40 ] || { echo "REF must be the full 40-character commit hash"; exit 1; }
  git -C "$APP" -c advice.detachedHead=false checkout -q --detach "$REF"
  [ "$(git -C "$APP" rev-parse HEAD)" = "$REF" ] || { echo "could not check out $REF"; exit 1; }
else
  echo "   (tip of $BRANCH — pin a reviewed commit with REF=<full hash> for the key-holding servers)"
fi
(cd "$APP/keeper" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts)
chown -R root:root "$APP" && chmod -R go-w "$APP"
echo "   at commit $(git -C "$APP" rev-parse --short HEAD)"

install -d -m 0755 "$ETC"
install -d -m 0755 "$ETC/keys"
install -m 0644 "$APP/keeper/ops/server/systemd/tokenomics-alert@.service" /etc/systemd/system/
[ -f "$ETC/alert.env" ] || install -m 0640 /dev/null "$ETC/alert.env"
grep -q ALERT_WEBHOOK_URL "$ETC/alert.env" || echo "ALERT_WEBHOOK_URL=" >> "$ETC/alert.env"

# tk-run <role> <script> [args]: run any keeper script by hand exactly like its timer does
# (as that role's user, with its env file, key and state dir) — e.g. the weekly/daily publishing.
cat > /usr/local/bin/tk-run <<'RUN'
#!/usr/bin/env bash
set -euo pipefail
role="$1"; script="$2"; shift 2
case "$role" in keeper|publisher|watchdog) ;; *) echo "usage: tk-run keeper|publisher|watchdog <script.ts> [args]"; exit 1;; esac
exec systemd-run --quiet --pty --wait --collect --uid="tk-$role" --gid="tk-$role" \
  -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes -p PrivateDevices=yes \
  -p ProtectProc=invisible -p ProcSubset=pid -p ProtectKernelTunables=yes -p ProtectKernelModules=yes \
  -p ProtectKernelLogs=yes -p ProtectControlGroups=yes -p RestrictSUIDSGID=yes -p LockPersonality=yes \
  -p "ReadWritePaths=/var/lib/tokenomics/$role" -p "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX" \
  -p SystemCallArchitectures=native -p SystemCallFilter=@system-service -p SystemCallErrorNumber=EPERM -p CapabilityBoundingSet= -p UMask=0077 \
  --property=EnvironmentFile=/etc/tokenomics/$role.env --setenv=DATA_DIR=/var/lib/tokenomics/$role/data \
  --working-directory=/var/lib/tokenomics/$role /usr/bin/node "/opt/tokenomics/keeper/scripts/$script" "$@"
RUN
chmod 0755 /usr/local/bin/tk-run

for role in "$@"; do
  user="tk-$role"
  echo "== role: $role (user $user)"
  id "$user" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir "$VAR/$role" --shell /usr/sbin/nologin "$user"
  install -d -m 0700 -o "$user" -g "$user" "$VAR/$role" "$VAR/$role/data"
  if [ "$role" = publisher ] && [ ! -f "$VAR/$role/data/exclude.json" ]; then
    # wallets that never earn rewards (exchanges, team, market makers): edit this list
    echo '[]' > "$VAR/$role/data/exclude.json"; chown "$user:$user" "$VAR/$role/data/exclude.json"
    echo "   created $VAR/$role/data/exclude.json ([] — add exchange / team wallets)"
  fi
  env_file="$ETC/$role.env"
  [ -f "$env_file" ] || install -m 0640 -o root -g "$user" "$APP/keeper/ops/server/$role.env.example" "$env_file"
  chown root:"$user" "$env_file" && chmod 0640 "$env_file"
  key="$ETC/keys/$role.json"
  if [ "$role" != watchdog ] && [ ! -f "$key" ]; then
    # generate the bot key ON this server (it never travels); back it up offline afterwards
    (cd "$APP/keeper" && node -e 'const {Keypair}=require("@solana/web3.js");process.stdout.write(JSON.stringify([...Keypair.generate().secretKey]))') | (umask 077; cat > "$key")
    chown "$user:$user" "$key"; chmod 0400 "$key"
    echo "   generated $role key: $(cd "$APP/keeper" && node -e 'const {Keypair}=require("@solana/web3.js");const fs=require("fs");console.log(Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.argv[1],"utf8")))).publicKey.toBase58())' "$key")"
    echo "   → put this address in keeper/launch.config.json (bots.$role), fund it, and back up $key offline"
  fi
  if [ "$role" = watchdog ] && [ ! -f "$ETC/keys/watchdog-readonly.json" ]; then
    # the scripts load a keypair even when they never sign: give the watchdog a throwaway one
    (cd "$APP/keeper" && node -e 'const {Keypair}=require("@solana/web3.js");process.stdout.write(JSON.stringify([...Keypair.generate().secretKey]))') | (umask 077; cat > "$ETC/keys/watchdog-readonly.json")
    chown "$user:$user" "$ETC/keys/watchdog-readonly.json"; chmod 0400 "$ETC/keys/watchdog-readonly.json"
  fi
  [ -f "$key" ] && { chown "$user:$user" "$key"; chmod 0400 "$key"; }
  case "$role" in
    keeper) units=(pipeline) ;;
    publisher) units=(snapshot hourly daily) ;;
    watchdog) units=(watchdog) ;;
  esac
  for u in "${units[@]}"; do
    install -m 0644 "$APP/keeper/ops/server/systemd/tokenomics-$u.service" "$APP/keeper/ops/server/systemd/tokenomics-$u.timer" /etc/systemd/system/
  done
  systemctl daemon-reload
  if grep -v '^[[:space:]]*#' "$env_file" | grep -q '<' || { [ "$role" != watchdog ] && [ ! -f "$key" ]; }; then
    echo "   NOT started yet: fill in $env_file, then re-run: sudo bash install.sh $role"
  else
    for u in "${units[@]}"; do systemctl enable --now "tokenomics-$u.timer" >/dev/null; done
    echo "   enabled: ${units[*]/#/tokenomics-} (systemctl list-timers 'tokenomics-*')"
  fi
done

cat <<EOF

Done. Useful commands:
  systemctl list-timers 'tokenomics-*'          # schedules
  journalctl -u tokenomics-pipeline -f          # live keeper log
  tk-run keeper pipeline.ts                     # one manual pipeline run
  tk-run publisher weekly.ts --game-feed <url> --publish --auto-upload   # weekly game-token root (once the game is live)
  sudo bash install.sh <roles>                  # update to the latest $BRANCH and restart
EOF
