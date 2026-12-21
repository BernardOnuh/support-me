#!/usr/bin/env bash
set -euo pipefail

# SupportMe Testnet Token Allowlist Setup Script
# Deploys/resolves Stellar Asset Contracts (SACs) for native XLM and configured USDC/USDT issuers,
# then calls add_allowed_token on the donation contract.

NETWORK="${NETWORK:-testnet}"
ADMIN_KEY="${ADMIN_KEY:-admin}"
DEPLOYMENTS_FILE="deployments/testnet.json"

if [ ! -f "$DEPLOYMENTS_FILE" ]; then
  echo "Error: $DEPLOYMENTS_FILE not found. Run deploy-testnet.sh first."
  exit 1
fi

DONATION_ID=$(node -e "const d=require('./$DEPLOYMENTS_FILE'); console.log(d.contracts?.donation?.id || '');")
if [ -z "$DONATION_ID" ]; then
  echo "Error: donation contract id not found in $DEPLOYMENTS_FILE"
  exit 1
fi

# XDR ScVal::LedgerKeyContractInstance (discriminant 20).
CONTRACT_INSTANCE_KEY="AAAAFA=="
USDC_ISSUER="${USDC_ISSUER:-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA}"
USDT_ISSUER="${USDT_ISSUER:-}"
verified_tokens=()

invoke() {
  stellar contract invoke --id "$DONATION_ID" \
    --source-account "$ADMIN_KEY" --network "$NETWORK" "$@"
}

setup_token() {
  local code="$1" asset="$2" issuer="${3:-}"
  local sac read_error allowed
  sac=$(stellar contract id asset --asset "$asset" --network "$NETWORK")
  if [[ ! "$sac" =~ ^C[A-Z2-7]{55}$ ]]; then
    echo "Error: invalid SAC ID for $code: $sac" >&2
    return 1
  fi

  # ID derivation is offline and succeeds even when the SAC is absent.
  if ! read_error=$(stellar contract read --id "$sac" --key-xdr "$CONTRACT_INSTANCE_KEY" \
    --output json --network "$NETWORK" 2>&1 >/dev/null); then
    if [[ "$read_error" != *"no matching contract data entries were found"* ]]; then
      echo "$read_error" >&2
      return 1
    fi
    echo "Deploying $code SAC ($sac)..."
    stellar contract asset deploy --asset "$asset" --source-account "$ADMIN_KEY" --network "$NETWORK"
  fi

  allowed=$(invoke --send=no -- is_token_allowed --token "$sac")
  if [[ "$allowed" == false ]]; then
    invoke -- add_allowed_token --token "$sac"
    allowed=$(invoke --send=no -- is_token_allowed --token "$sac")
  fi
  if [[ "$allowed" != true ]]; then
    echo "Error: $code SAC ($sac) is not verified as allowlisted: $allowed" >&2
    return 1
  fi

  verified_tokens+=("$code" "$issuer" "$sac")
}

setup_token XLM native
setup_token USDC "USDC:$USDC_ISSUER" "$USDC_ISSUER"
if [[ -n "$USDT_ISSUER" ]]; then
  setup_token USDT "USDT:$USDT_ISSUER" "$USDT_ISSUER"
fi

# Publish the manifest only after every configured token has been verified.
manifest_tmp=$(mktemp "${DEPLOYMENTS_FILE}.XXXXXX")
trap 'rm -f "$manifest_tmp"' EXIT
cp -p "$DEPLOYMENTS_FILE" "$manifest_tmp"
node - "$DEPLOYMENTS_FILE" "${verified_tokens[@]}" > "$manifest_tmp" <<'JS'
const fs = require("node:fs");
const [, , path, ...verified] = process.argv;
const deployment = JSON.parse(fs.readFileSync(path, "utf8"));
deployment.tokens = {};
for (let i = 0; i < verified.length; i += 3) {
  const [code, issuer, sacContractId] = verified.slice(i, i + 3);
  deployment.tokens[code] = { code, ...(issuer && { issuer }), sacContractId, allowed: true };
}
console.log(JSON.stringify(deployment, null, 2));
JS
mv "$manifest_tmp" "$DEPLOYMENTS_FILE"

echo "Token setup completed successfully!"
