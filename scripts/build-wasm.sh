#!/bin/sh
# Build the wasm kernels and drop the artifacts where the loaders fetch them.
# The committed copies at src/map/*_kernel.wasm let users without Rust run
# the kernels; rebuild them here after touching a crate.
set -eu

cd "$(dirname "$0")/.."
cargo build --release --target wasm32-unknown-unknown --manifest-path rust/air3d/Cargo.toml
cp rust/air3d/target/wasm32-unknown-unknown/release/air3d.wasm src/map/air3d_kernel.wasm
wc -c < src/map/air3d_kernel.wasm | xargs echo "air3d_kernel.wasm bytes:"

cargo build --release --target wasm32-unknown-unknown --manifest-path rust/airframes/Cargo.toml
cp rust/airframes/target/wasm32-unknown-unknown/release/airframes.wasm src/map/airframes_kernel.wasm
wc -c < src/map/airframes_kernel.wasm | xargs echo "airframes_kernel.wasm bytes:"

cargo build --release --target wasm32-unknown-unknown --manifest-path rust/codecs/Cargo.toml
cp rust/codecs/target/wasm32-unknown-unknown/release/codecs.wasm server/patch_codecs.wasm
wc -c < server/patch_codecs.wasm | xargs echo "patch_codecs.wasm bytes:"

# Codec fixtures are generated, not built: regenerate with
#   cargo run --release --manifest-path rust/codecs/Cargo.toml \
#     --features fixtures -- test/fixtures/codecs
