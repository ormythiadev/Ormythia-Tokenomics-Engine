#!/usr/bin/env bash
# verify-devnet.ts signed by the DEPLOY key from your encrypted vault (one passphrase).
set -euo pipefail
cd "$(dirname "$0")/../.."
exec node scripts/vault.ts run --keypair DEPLOY -- bash -c '
  RPC_URL=https://api.devnet.solana.com TOKEN_MINT=8LWiyyxA83eBBfcUaazSKDa4Qee9L8jefrn3ZAbZfW8M \
    node scripts/dev/verify-devnet.ts 2>&1 | grep -v bindings | grep -E "PASS|FAIL|SKIP|CHECKS|Error"'
