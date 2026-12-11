#!/bin/sh
# Build the air-3d wasm bake kernel and drop the artifact where the loader
# fetches it. The committed copy at src/map/air3d_kernel.wasm lets users
# without Rust run the kernel; rebuild it here after touching the crate.
set -eu

cd "$(dirname "$0")/.."
cargo build --release --target wasm32-unknown-unknown --manifest-path rust/air3d/Cargo.toml
cp rust/air3d/target/wasm32-unknown-unknown/release/air3d.wasm src/map/air3d_kernel.wasm
wc -c < src/map/air3d_kernel.wasm | xargs echo "air3d_kernel.wasm bytes:"
