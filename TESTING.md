# Testing

This guide covers the test suites and checks run by the repository's GitHub
Actions workflow in [.github/workflows/ci.yml](.github/workflows/ci.yml).
CI runs on pushes to `main` and on every pull request (the `pull_request`
trigger has no branch filter). The workflow does not filter by changed paths,
so all jobs run for each pull request.
 
## Prerequisites

- Node.js 24 (see [`.nvmrc`](.nvmrc), the version CI uses via
  `node-version-file`). npm 11+ for the frontend (`npm install -g npm@11` —
  its lockfile needs npm 11's resolver, which is why CI force-installs it
  before `npm ci`) and npm 10+ for the backend (no upgrade needed; Node 24's
  bundled npm already satisfies this).
- Rust 1.92.0, pinned in [`rust-toolchain.toml`](rust-toolchain.toml). CI
  installs that exact toolchain with the `wasm32v1-none` target and the
  `rustfmt` and `clippy` components. `cargo-audit` runs on the current
  `stable` toolchain (`cargo +stable`), because its minimum supported Rust
  version can be newer than the contracts' pin.
- Stellar CLI 25.2.0 for the optimized contract build and size check.
- Chromium for running the frontend browser tests locally.

Install JavaScript dependencies with `npm ci` from the relevant package
directory. The frontend and backend each have their own `package-lock.json`.

## Frontend

From `frontend/`:

```sh
npm ci
npx tsc --noEmit
npm run check:i18n
npm run lint
npm test
npm run build
```

`npm run check:i18n` checks that the translation message keys in
`frontend/messages/` stay in parity. `npm test` runs Vitest tests in jsdom.
`npm run lint` runs ESLint using the flat config in
[`frontend/eslint.config.mjs`](frontend/eslint.config.mjs); CI runs it as its
own step, after the type check and translation parity check and before the
test/build steps. To run the Playwright end-to-end suite, install Chromium
once and then run:

```sh
npx playwright install chromium
npm run test:e2e
```

Playwright starts a Next.js development server on plain HTTP at
`http://localhost:3000` and a fixture API on `http://127.0.0.1:4400` for
server-side creator lookups. Keep both ports free before running the suite.
The Playwright configuration sets `NEXT_PUBLIC_E2E=true` for its Next.js
server to enable the mock wallet. `PLAYWRIGHT_BASE_URL` changes the URL the
tests open. CI installs Chromium with its system dependencies using
`npx playwright install --with-deps chromium` before running the same
`npm run test:e2e` command.

For errors you see when testing manually against the Stellar testnet (wallet
network, Friendbot funding, trustlines, contract errors), see
[`docs/testnet-troubleshooting.md`](docs/testnet-troubleshooting.md).

## Backend

From `backend/`:

```sh
npm ci
npm run lint
npm run build
npx prisma migrate deploy
# Drift check: compare committed migrations with schema.prisma. CI creates a
# fresh `prisma_shadow` database for this step.
npx prisma migrate diff \
  --from-migrations prisma/migrations \
  --to-schema-datamodel prisma/schema.prisma \
  --shadow-database-url "postgresql://postgres:postgres@localhost:5432/prisma_shadow?schema=public" \
  --exit-code
NODE_ENV=test npx prisma db seed
NODE_ENV=test npx prisma db seed
npm test
npm run test:integration
```

Apply migrations, run the drift check, seed and run integration tests against
a local PostgreSQL database. CI starts a `postgres:16` service container and
sets
`DATABASE_URL=postgresql://postgres:postgres@localhost:5432/supportme?schema=public`
for all of its steps. The drift check needs a separate empty `prisma_shadow`
database (`createdb prisma_shadow` locally). The two seed runs smoke-test
seed idempotency. `npm test` runs Jest tests, including HTTP route tests using
Supertest, with Prisma mocked, and enforces a minimum coverage threshold for
`src/` (see `backend/jest.config.js`). `npm run test:integration` runs the
Postgres integration suites (donations, subscriptions, goal races, withdrawals,
account export/delete, the creator wallet unique index and money constraints;
see [backend/README.md](backend/README.md#postgres-integration-tests)). `npm run lint` runs ESLint using the flat config in
[`backend/eslint.config.mjs`](backend/eslint.config.mjs), including the
type-aware `@typescript-eslint/no-floating-promises` rule (an un-awaited,
uncaught promise in an Express route handler or the subscription executor's
background loop is a real bug: a dropped request or a silently-missed
charge). CI runs it as its own step, right after installing dependencies. The
build runs `prisma generate` followed by the TypeScript compiler.

## Contracts

The workspace uses the 1.92.0 toolchain from
[`rust-toolchain.toml`](rust-toolchain.toml). Run contract unit tests from the
repository root (CI uses `--locked`):

```sh
cargo test --workspace --locked
```

Check formatting and lint with Clippy, both of which CI runs as their own
steps (`rustfmt` and `clippy` components are installed alongside the
toolchain):

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
```

`cargo fmt --all` (without `--check`) applies the formatting a failing check
expects. A Clippy warning fails the build (`-D warnings`); fix it, or if it's
a deliberate false positive, suppress it with a scoped `#[allow(clippy::...)]`
directly above the specific line along with a one-line reason comment, not a
blanket module- or crate-level allow.

### Contract build and WASM size budget

CI builds the deployable artifacts with the Stellar CLI's optimized build and
then enforces a 65,536-byte limit on each WASM file:

```sh
rustup target add wasm32v1-none
cargo install --locked stellar-cli --version 25.2.0   # skip if already installed
stellar contract build --optimize --locked

MAX_SIZE=65536
REGISTRY_SIZE=$(wc -c < target/wasm32v1-none/release/creator_registry.wasm | tr -d ' ')
DONATION_SIZE=$(wc -c < target/wasm32v1-none/release/donation.wasm | tr -d ' ')
echo "creator_registry.wasm: $REGISTRY_SIZE bytes (limit: $MAX_SIZE bytes)"
echo "donation.wasm: $DONATION_SIZE bytes (limit: $MAX_SIZE bytes)"
if [ "$REGISTRY_SIZE" -gt "$MAX_SIZE" ] || [ "$DONATION_SIZE" -gt "$MAX_SIZE" ]; then
  echo "Error: Contract WASM artifact exceeds size budget of $MAX_SIZE bytes!"
  exit 1
fi
```

Do not use `cargo build --workspace --target wasm32v1-none --release` as the
release check: the raw build is larger than the size budget. The optimized
`stellar contract build` output above is the artifact CI validates.

### Security advisory scan

CI installs and runs `cargo-audit` on the current stable toolchain, not on
the project's 1.92.0 pin:

```sh
rustup toolchain install stable --profile minimal
cargo +stable install cargo-audit --locked
cargo +stable audit
```

The Cargo workspace includes the donation and creator-registry contracts, as
well as shared contract code.

## Testnet Integration Tests

SupportMe includes an end-to-end integration test suite that exercises the full
on-chain lifecycle against a live Soroban RPC on Stellar Testnet:

- Funds fresh donor, creator, and executor accounts via Friendbot.
- Deploys and initializes fresh instances of `creator-registry` and `donation` contracts.
- Exercises creator registration, one-time XLM donation, SAC allowance approval, recurring subscription creation, charging subscription by authorized executor, and subscription cancellation.
- Ingests on-chain events via `server.getEvents` and feeds them through `SorobanEventListener.processEvent` to validate event decoding.

### Running Locally

Prerequisites:

- Contracts compiled to optimized WASM: `stellar contract build --optimize --locked`
- Stellar CLI installed: `stellar --version`
- Backend dependencies installed: `cd backend && npm ci`

Run the integration suite from the `backend/` directory:

```sh
cd backend
npm run test:testnet
```

Optionally specify pre-deployed contracts or a custom RPC endpoint:

```sh
DONATION_CONTRACT_ID=<id> CREATOR_REGISTRY_CONTRACT_ID=<id> npm run test:testnet
```

### Scheduled CI

A dedicated GitHub Actions workflow ([.github/workflows/testnet-integration.yml](.github/workflows/testnet-integration.yml))
runs nightly and on manual `workflow_dispatch`. It includes automatic retries to account for transient testnet network flakiness.

## What CI Runs

For every push to `main` and every pull request, the workflow runs the jobs
below. See the [README CI/CD section](README.md#cicd) for a summary. These
local commands mirror each job:

| CI job | What it checks | Local command |
| --- | --- | --- |
| `env-example-drift` | `frontend/.env.example` and `backend/.env.example` share the same contract IDs | `node scripts/check-env-example-drift.js` |
| `docs-index` | Every Markdown file under `docs/` is linked from `docs/README.md` | `node scripts/check-docs-index.js` |
| `contracts` | Formatting, locked unit tests, locked Clippy, optimized WASM build, 65,536-byte size budget and `cargo audit` | Commands in [Contracts](#contracts) |
| `backend` | Lint, build, migrations, migration/schema drift, seed twice, Jest tests and Postgres integration tests | Commands in [Backend](#backend) |
| `frontend` | Type check, translation parity, lint, Vitest tests and production build | Commands in [Frontend](#frontend) |
| `e2e` | Playwright Chromium suite against the Next.js app | `npx playwright install --with-deps chromium && npm run test:e2e` in `frontend/` |
| `dependency-review` | Pull requests only: flags new high-severity (or above) vulnerable dependency changes | GitHub's [Dependency Review Action](https://github.com/actions/dependency-review-action) — no local equivalent |
| `type-drift` | Contract event structs in Rust match `docs/architecture/contract-events.md` and their off-chain mirrors; contract error enums match `frontend/lib/contract.ts` | `make check-drift` (runs `node scripts/check-contract-types.mjs` and `node scripts/check-contract-error-drift.mjs`) |
| `test-all` | Aggregate gate: passes when every job above succeeded or was skipped | No local command |

Notes:

- **Dependency Review** is diff-based: it does not fail on vulnerabilities
  that already exist on `main` in either `frontend/` or `backend/`'s current
  dependency tree (see `npm audit` below).
- **Type drift** runs `scripts/check-contract-types.mjs`, which parses
  the real `#[contractevent]` structs in `contracts/donation/src/lib.rs` and
  `contracts/creator-registry/src/lib.rs` and compares them field by field with
  `docs/architecture/contract-events.md`, the backend event listener and
  `eventBus` interface, the frontend SSE payload types, and the shared
  `contracttype` mirrors in `contracts/common`. A second step,
  `scripts/check-contract-error-drift.mjs`, checks the error enums against
  `frontend/lib/contract.ts`. Run both locally with `make check-drift`.
- **Contracts** installs the exact 1.92.0 toolchain from
  [`rust-toolchain.toml`](rust-toolchain.toml); see
  [Contract build and WASM size budget](#contract-build-and-wasm-size-budget)
  for the optimized build and size gate.
- **Backend** uses a live `postgres:16` service container for migrations,
  drift, seeding and integration tests; see [Backend](#backend).
- **Frontend** installs npm 11 before `npm ci` and runs `npm run check:i18n`
  before linting, testing and building.

Dependabot (see [`.github/dependabot.yml`](.github/dependabot.yml)) opens
weekly update pull requests for `frontend/`, `backend/`, the contracts Cargo
workspace, and the GitHub Actions workflows themselves; minor/patch updates
within each ecosystem are grouped into a single pull request rather than one
per dependency. `npm audit --audit-level=high` currently reports pre-existing
high/critical findings in both `frontend/` and `backend/`'s dependency trees
(transitive dependencies, not anything this repository's own code depends on
directly); that is why CI uses the diff-based Dependency Review Action above
instead of a flat `npm audit` step, which would fail on every pull request
today regardless of its content. Resolving those pre-existing findings is
tracked separately from linting/CI setup.

## Coverage Expectations

The backend enforces a minimum coverage threshold (statements, branches,
functions and lines for `src/`) through `npm test`, so CI fails on a regression;
there is no enforced percentage for the frontend or contracts. The Playwright project covers Chromium only, and its fixtures mock the
wallet and backend boundaries; it does not validate live wallet-provider,
backend deployment, or testnet behavior.

Add or update tests for the behavior a pull request changes. Cover successful
and rejected inputs or operations where relevant, and include important edge
states such as validation failures, authorization failures, empty data, and
network errors. Prefer focused Vitest/Testing Library tests for frontend
interactions, Jest/Supertest tests for backend routes and services, and Rust
unit tests for contract behavior. Use Playwright when a change affects a
complete browser workflow; it complements rather than replaces focused tests.
Do not skip or weaken a test to make a change pass. Beyond the backend
threshold no per-change percentage is expected; tests should exercise the new behavior and its
meaningful failure cases.
