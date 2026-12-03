#!/usr/bin/env bash
# One passphrase, three live checks, all signed by the DEPLOY key from your encrypted vault
# (the key exists only in a RAM temp file for this run):
#   1. mainnet fork  — fork-test.ts against the real PumpSwap/Pump programs (fork must be running)
#   2. devnet        — upgrade buyback_splitter to the current build
#   3. devnet        — verify-devnet.ts end-to-end checks
set -euo pipefail
cd "$(dirname "$0")/../.."
exec node scripts/vault.ts run --keypair DEPLOY -- bash -c '
  set -uo pipefail
  ME=$(solana-keygen pubkey "$KEYPAIR")
  echo "=== 1/3 mainnet fork: graduated-coin suite"
  solana airdrop -u http://127.0.0.1:18899 1000 "$ME" >/dev/null 2>&1 || true
  RPC_URL=http://127.0.0.1:18899 TOKEN_MINT=HzJoYBpLAVqJ9waeVZkBgDj9RCKtxd3gDYb1kC5ipump KEEPER=$ME PUBLISHER=$ME MIN_SPLIT_LAMPORTS=1 \
    node scripts/dev/fork-test.ts 2>&1 | grep -v bindings | grep -E "PASS|FAIL|CHECKS|Error"
  echo "=== 2/3 devnet: upgrade buyback_splitter"
  solana program deploy -u devnet -k "$KEYPAIR" --program-id ../target/deploy/buyback_splitter-keypair.json ../target/deploy/buyback_splitter.so 2>&1 | tail -2
  echo "=== 3/3 devnet: end-to-end verification"
  RPC_URL=https://api.devnet.solana.com TOKEN_MINT=8LWiyyxA83eBBfcUaazSKDa4Qee9L8jefrn3ZAbZfW8M \
    node scripts/dev/verify-devnet.ts 2>&1 | grep -v bindings | grep -E "PASS|FAIL|SKIP|CHECKS|Error"
  echo "=== done"'
