#!/bin/sh
# Gate maintainer or developer, on the target build host, without sudo.
set -eu
cd "$(dirname "$0")/.."
root=$(pwd)
# The two engines are our own libraries, pinned by exact version: the Dostoevsky gateway (Rust) by the commit
# below, Ephemeral (Go) in engines/go.mod. Cargo takes the gateway's one outside crate from the versions and
# checksums in that commit's Cargo.lock; every Go module must match engines/go.sum or the build stops. Needs
# network access to GitHub, crates.io and the Go module proxy.
DOSTOEVSKY_REV=ada4863b8536e614ca08b1dd4e5318a39114f4fb
RUST_VERSION=1.97.0
# cargo install --git does not read the repository's rust-toolchain.toml. A rustup launcher follows the
# variable; a toolchain put directly on PATH must itself be this version.
export RUSTUP_TOOLCHAIN=$RUST_VERSION
command -v cargo >/dev/null || { echo "build-engines: cargo (Rust $RUST_VERSION) is required" >&2; exit 1; }
case "$(rustc --version)" in
  "rustc $RUST_VERSION "*) ;;
  *) echo "build-engines: Rust $RUST_VERSION is required, found $(rustc --version)" >&2; exit 1 ;;
esac
mkdir -p engine-bin
# Two builds of one commit must give the same bytes: fixed target directory, no build paths in the binary.
rust_out=$root/engines/rust-build
rm -rf "$rust_out"
cargo_home=${CARGO_HOME:-$HOME/.cargo}
# Cargo splits RUSTFLAGS at spaces, which a path may hold. The encoded form separates arguments with the unit
# separator instead, and replaces any flags the caller exported.
sep=$(printf '\037')
flags="--remap-path-prefix=$cargo_home=/cargo$sep--remap-path-prefix=$rust_out=/target"
# Static on Linux, so the release does not depend on the C library of the host that built it.
[ "$(uname -s)" != Linux ] || flags="$flags$sep-C${sep}target-feature=+crt-static"
host=$(rustc -vV | sed -n 's/^host: //p')
CARGO_ENCODED_RUSTFLAGS="$flags" CARGO_TARGET_DIR="$rust_out/target" cargo install --locked --quiet --target "$host" \
  --git https://github.com/rodriveracom/dostoevsky --rev "$DOSTOEVSKY_REV" \
  --root "$rust_out/root" --bin dostoevsky-gateway dostoevsky-cli
install -m 0755 "$rust_out/root/bin/dostoevsky-gateway" engine-bin/dostoevsky-gateway
rm -rf "$rust_out"
cd engines
export CGO_ENABLED=0 GOTOOLCHAIN=local GOWORK=off GOFLAGS=-mod=readonly
go mod download
go mod verify
go build -trimpath -buildvcs=false -o "$root/engine-bin/ephemeral" github.com/rodriveracom/ephemeral/cmd/ephemeral
