.PHONY: dev dev-web dev-receiver dev-edge dev-cli build build-receiver build-cli test lint clean

# Development
dev:
	mprocs --config mprocs-dev.yaml

dev-web:
	pnpm --filter web dev

dev-receiver:
	@set -a && . ./.env.local && set +a && export MAIL_INGEST_ADDR="$${MAIL_INGEST_ADDR:-127.0.0.1:3002}" && cd apps/receiver-rs && $$HOME/.cargo/bin/cargo run

dev-edge:
	@sh apps/edge-rs/dev.sh

dev-cli:
	cd apps/cli-rs && cargo run -- $(ARGS)

# Build
build:
	mkdir -p dist
	pnpm build
	cd apps/receiver-rs && $$HOME/.cargo/bin/cargo build --release && cp target/release/webhooks-receiver ../../dist/receiver
	cd apps/cli-rs && cargo build --release && cp target/release/whk ../../dist/whk

build-receiver:
	mkdir -p dist
	cd apps/receiver-rs && $$HOME/.cargo/bin/cargo build --release && cp target/release/webhooks-receiver ../../dist/receiver

build-cli:
	cd apps/cli-rs && cargo build --release

# Test
test:
	pnpm test
	cd apps/receiver-rs && $$HOME/.cargo/bin/cargo test
	cd apps/mx-rs && $$HOME/.cargo/bin/cargo test
	cd apps/parser-rs && $$HOME/.cargo/bin/cargo test
	cd crates/tunnel && $$HOME/.cargo/bin/cargo test
	cd apps/edge-rs && $$HOME/.cargo/bin/cargo test
	cd apps/cli-rs && cargo test

# Lint
lint:
	cd apps/receiver-rs && $$HOME/.cargo/bin/cargo clippy -- -D warnings
	cd apps/mx-rs && $$HOME/.cargo/bin/cargo clippy --all-targets -- -D warnings
	cd apps/parser-rs && $$HOME/.cargo/bin/cargo clippy --all-targets -- -D warnings
	cd crates/tunnel && $$HOME/.cargo/bin/cargo clippy --all-targets -- -D warnings
	cd apps/edge-rs && $$HOME/.cargo/bin/cargo clippy --all-targets -- -D warnings
	cd apps/cli-rs && cargo clippy -- -D warnings

# Clean
clean:
	rm -rf dist
	rm -rf apps/web/.next
	rm -rf node_modules
	rm -rf apps/web/node_modules
	rm -rf packages/sdk/node_modules
	rm -rf apps/receiver-rs/target
	rm -rf apps/mx-rs/target
	rm -rf apps/edge-rs/target
	rm -rf crates/tunnel/target
