# Scripts

Every script in this directory, what it does, and how it runs. If you add a
script here, add a row to this table and wire it into CI or the Makefile, or
mark it manual.

| Script | What it does | How it runs |
| --- | --- | --- |
| `check-env-example-drift.js` | Asserts `frontend/.env.example` and `backend/.env.example` agree on the Soroban contract IDs they share. | CI (`env-example-drift` job), or `node scripts/check-env-example-drift.js` |
| `check-contract-types.mjs` | The contract type-drift check: parses the Soroban contract event structs and compares them field by field against `docs/architecture/contract-events.md`, the backend event listener and event bus, and the frontend SSE payload types. This is the authoritative event check; it covers everything the old event-drift script checked and more. | CI (`type-drift` job), or `node scripts/check-contract-types.mjs` |
| `check-token-allowlist.mjs` | Validates that every token in `frontend/lib/assets.ts` has its Stellar Asset Contract ID allowlisted in the deployed donation contract. Needs a donation contract ID (`NEXT_PUBLIC_DONATION_CONTRACT_ID` or `deployments/testnet.json`) and network access to the Soroban RPC. | Manual: `make check-tokens` |
| `deploy-testnet.sh` | Builds the contracts, deploys them to testnet, initialises them, registers the executor, and writes `deployments/testnet.json`. | Manual: `make deploy-testnet` (see `docs/contract-deploy-workflow.md`) |
| `testnet-setup-tokens.sh` | Resolves or deploys the Stellar Asset Contracts for native XLM and the configured USDC/USDT issuers, then allowlists them on the donation contract. Run after `deploy-testnet.sh`. | Manual: `make setup-tokens` |
