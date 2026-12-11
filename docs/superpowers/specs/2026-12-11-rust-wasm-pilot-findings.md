# Rust-WASM pilot findings — air-3d bake kernel (2026-12-11)

## Verdict

**Adopt, selectively.** The pilot kernel is shipped: `rust/air3d` (zero-dependency
cdylib) builds to `src/map/air3d_kernel.wasm` (11.5 kB), loads at air-3d layer
creation, and replaces the per-craft fill loops of `buildAir3dBuffers`
(`src/map/air3d.ts`) whenever present; any failure — missing file, bad bytes,
unexpected exports, allocation refused — falls back to the JS bake with one
console line. The JS implementation stays as the reference, and parity is
pinned by tests, not vibes.

## Measurements (real Chrome, real loader, 10 000 craft)

| Bake path | p50 per bake | diff vs JS |
|---|---|---|
| JS `buildAir3dBuffers` | 5.40 ms | — |
| WASM kernel | **2.00 ms (2.7x)** | **max element diff 0.00** |

Parity is *bit-exact* because inputs cross the boundary as **f64** rows (JS
computes this math in f64 and only rounds when storing; an early f32-input
draft moved high-altitude elevations ~1e-2 m before any math happened).
With wave 22's probe cache the bake already ran ~1.6 ms at 2 k craft; the
kernel keeps that shape and scales better (the fill loop is the part that
grows with count).

Gates: 76 files / 1 929 tests; `npm run typecheck` clean; `npm run build`
hashes the wasm into assets (`vite.config` untouched — the `new URL(…,
import.meta.url)` pattern works in dev and build); `verify:browser air3d`,
`orient`, `sizeorder` all GREEN with the kernel loaded (console shows
`air3d: wasm bake kernel loaded (11536 bytes)`).

## The pattern (repeatable)

1. **Crate**: `rust/air3d/Cargo.toml` (`crate-type = ["cdylib"]`, zero deps) +
   `src/lib.rs`. Exports over linear memory with `#[no_mangle] pub extern "C"`
   — plain i32/f64 args, no structs across the boundary. No wasm-bindgen:
   for a numeric kernel the hand-rolled ABI is ~120 lines total and drags in
   no runtime glue.
2. **Data contract**: one input region of `n` records × STRIDE **f64** words
   (sentinels for nulls), five output regions of f32 written exactly as JS
   `Float32Array` would store them. Null altitude = `-1`, null heading = 0,
   etc. — the f32-vs-f64 rule is THE thing that makes parity exact.
3. **Memory**: `alloc_n(bytes)` bump-allocator inside the module (grows via
   `memory_grow`; offset 0 reserved so 0 is an unambiguous failure answer —
   commit `97f7799`). JS allocates regions per capacity and re-bakes in place;
   capacity growth (doubling) is the only growth.
   *Caution recorded*: a stashed experiment (stash@{0}, "align first") that
   computed `need = start + size − 8` **creates** region overlap by under-
   reserving the tail; do not apply it — the committed ordering is correct.
4. **Loader** (`src/map/air3d-kernel.ts`): fetch + `WebAssembly.instantiate`,
   validate every export, wrap regions as `Float32Array` views; the layer's
   bake seam is `wasmKernel?.bake(...) ?? buildAir3dBuffers(...)` — with the
   kernel absent the JS path is byte-identical to pre-pilot code.
   Load is dynamic-imported only when an air-3d layer is added, and the
   loader is window-guarded so Node unit tests never touch fetch paths.
5. **Parity tests** (`test/air3d-wasm.test.ts`, 12 tests): read the committed
   `.wasm` with fs + `WebAssembly.instantiate` in vitest; bake deterministic
   batches (hemispheres, nulls, far-side, two exaggerations, degenerate
   attitudes) through both paths and compare per element; corrupt bytes and
   missing-file degrade to the JS bake without throwing.
6. **Build**: `npm run build:wasm` (cargo + copy). The artifact is committed
   so no Rust toolchain is needed to run the app; `rust/target/` gitignored.

## What to port next (ranked), and what NOT to

- **Do not bother:** anything that produces JS structures (feature bake —
  4.3 ms/19 k of object churn maplibre must consume anyway), anything I/O
  (network, fs), anything inside maplibre (symbol placement, raster, workers
  — not our code).
- **Candidate 1 — `lerpCrafts` (playback interleave)**: pure, per-render-
  frame, allocates an array of spread objects; WASM would return two f32
  position buffers instead of 19 k objects and remove most of the playback
  GC pressure. Same f64-in contract. Estimated 3–5x, biggest *feel* win.
- **Candidate 2 — hit-test mirror (`rebuildProjected`)**: already idle-gated;
  marginal.
- **Candidate 3 — `trajectories`/trail slicing**: small; only if trails grow.
- **Not now: the server** (Node I/O-bound), and **not a rewrite** — kernels
  are ~100–300 lines each, added where measurement says so, each with a JS
  fallback kept forever.

## Rust for novices (5 lines)

- **cdylib**: a crate compiled to a raw shared library — here: a `.wasm`
  module the browser can load, exporting exactly what you mark.
- **`#[no_mangle] pub extern "C"`**: keep this function's C-style name and
  calling convention so JavaScript can see it (Rust otherwise mangles names).
- **Linear memory**: the wasm module owns one big byte array; everything JS
  and Rust share is an offset into it (that's `buf_ptr`/`alloc_n`).
- **`unsafe`**: blocks where the compiler can't prove memory is sound
  (touching the bump pointer, raw slices). Ported math code keeps it to a
  handful of lines.
- **Why no wasm-bindgen**: it generates JS glue for passing strings/objects;
  a numeric kernel passes numbers only, so the glue would be pure weight.
