# Scripts

Every script in this directory, what it does, and how it is run.
If you add a script here, add a row to this table in the same change.

## Checks run by CI (`.github/workflows/ci.yml`)

| Script | What it checks | Run locally |
| --- | --- | --- |
| `check-env-example-drift.js` | `frontend/.env.example` and `backend/.env.example` agree on the Soroban contract IDs they share, despite using differently-named variables. | `node scripts/check-env-example-drift.js` |
| `check-ci-toolchain-versions.js` | Every workflow `toolchain:` input matches the `channel` in `rust-toolchain.toml`, and every stellar-cli `version:` input matches the tag in its pinned action comment. | `node scripts/check-ci-toolchain-versions.js` |
| `check-contract-event-drift.js` | Every Soroban `#[contractevent]` struct's field names match `docs/architecture/contract-events.md`. | `node scripts/check-contract-event-drift.js` |

All three exit non-zero and print a diagnostic on drift.

## Manual checks (not run by CI)

| Script | What it checks | Run locally |
| --- | --- | --- |
| `check-contract-types.mjs` | The broader contract type-drift check: contract event structs against `docs/architecture/contract-events.md`, the backend event listener and `eventBus` interface, the frontend SSE payload types, and the shared `contracttype` mirrors in `contracts/common`. It overlaps `check-contract-event-drift.js` on the docs comparison and covers the off-chain mirrors that check does not. It is not wired into CI yet; run it by hand after changing contract events or their mirrors, until maintainers decide whether it should replace or join the CI check above. | `node scripts/check-contract-types.mjs` |
| `check-token-allowlist.mjs` | Every token defined in `frontend/lib/assets.ts` has its Stellar Asset Contract (SAC) ID allowlisted in the donation contract. Talks to the Soroban RPC (`SOROBAN_RPC_URL`, default testnet) and needs the donation contract ID from `NEXT_PUBLIC_DONATION_CONTRACT_ID` or `deployments/testnet.json`, so it is a manual, network-dependent check rather than a CI gate. | `make check-tokens` |

## Testnet deployment (manual, via the Makefile)

| Script | What it does | Run locally |
| --- | --- | --- |
| `deploy-testnet.sh` | Builds the contracts, deploys them to testnet, initializes them, registers the executor, and updates `deployments/testnet.json`. Accepts `--fresh-keys`. | `make deploy-testnet` |
| `testnet-setup-tokens.sh` | Deploys/resolves the SACs for native XLM and the configured USDC/USDT issuers, then calls `add_allowed_token` on the donation contract. Run after `deploy-testnet.sh`. | `make setup-tokens` |
