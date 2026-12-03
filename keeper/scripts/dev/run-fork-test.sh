#!/usr/bin/env bash
# Runs the graduated-coin mainnet-fork suite (fork-test.ts) and the 2-of-3 multisig check (fork-multisig.ts) signed by the DEPLOY key from your
# encrypted vault (asks for the passphrase; the key exists only in a RAM temp file for this run).
# Start the fork validator first (see the clone list in fork-test.ts); this refuses non-local RPCs.
set -euo pipefail
cd "$(dirname "$0")/../.."
exec node scripts/vault.ts run --keypair DEPLOY -- sh -c '
  export RPC_URL=http://127.0.0.1:18899 TOKEN_MINT=${TOKEN_MINT:-HzJoYBpLAVqJ9waeVZkBgDj9RCKtxd3gDYb1kC5ipump} MIN_SPLIT_LAMPORTS=1
  export KEEPER=$(solana-keygen pubkey "$KEYPAIR") PUBLISHER=$(solana-keygen pubkey "$KEYPAIR")
  # the fork faucet funds whatever --mint was; make sure the deploy wallet has test SOL
  solana airdrop -u "$RPC_URL" 1000 "$KEEPER" >/dev/null 2>&1 || true
  node scripts/dev/fork-test.ts 2>&1 | grep -v bindings | grep -E "PASS|FAIL|CHECKS|Error"
  # 2-of-3 launch multisig against the real Squads program (needs SQDS4… cloned into the fork)
  node scripts/dev/fork-multisig.ts 2>&1 | grep -v bindings | grep -E "PASS|FAIL|CHECKS|Error"'
