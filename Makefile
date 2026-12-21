.PHONY: all build build-contracts test lint deploy-testnet setup-tokens check-tokens check-drift format clean

all: build

build: build-contracts

build-contracts:
	cargo build --workspace --target wasm32v1-none --release

test:
	cargo test --workspace

lint:
	cargo clippy --workspace --all-targets -- -D warnings

deploy-testnet:
	bash scripts/deploy-testnet.sh

setup-tokens:
	bash scripts/testnet-setup-tokens.sh

# Requires frontend dependencies installed: cd frontend && npm ci
check-tokens:
	node scripts/check-token-allowlist.mjs

# Contract/off-chain drift checks, the same two commands as CI's type-drift job.
check-drift:
	node scripts/check-contract-types.mjs
	node scripts/check-contract-error-drift.mjs

format:
	cargo fmt --all

clean:
	cargo clean
