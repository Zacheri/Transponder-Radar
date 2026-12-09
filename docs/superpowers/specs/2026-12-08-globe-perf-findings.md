# Globe perf findings (ticket T7) — research, 2026-12-08/09

RESEARCH ONLY. Question: globe mode is noticeably more resource-intensive than
flat — where does it go, what can we cut, in what order. No source changed.

## Method & confidence

- Code read: `src/map/air3d.ts`, `src/map/air3d-wiring.ts`, `src/map/motion.ts`,
  `src/data/features.ts`, `src/data/coalesce.ts`, `src/map/regions.ts`,
  `src/main.ts` (refresh/motion-tick seams), `src/map/layers.ts`.
- Library forensics: maplibre-gl **5.24.1** — the installed bundle is minified,
  but `dist/maplibre-gl.js.map` carries full `sourcesContent`; all
  `maplibre-gl@5.24.1 src/...` line citations below were read from that
  (regenerate: unzip sources from the map with a 3-line node script).
- Measured (throwaway, nothing committed): headless Chrome (system Chrome +
  SwiftShader, same launch as `npm run verify:browser`) on the vite dev origin,
  importing the app's **real modules** through Vite's transform
  (`/tmp/…/globe-bench/bench.mjs`), 10k synthetic craft, matrices synthetic.
  Pure-JS numbers transfer to the user's browser roughly; GPU numbers do not
  (none taken). Also Node benches of maplibre's exact projection math chains
  (`chains.mjs`): globe 98.9 ns/pt vs mercator 21.8 ns/pt (≈4.5×).
- NOT measured: no synthetic-1k-craft injection into the live app (the store
  and socket are module-internal, no hook — injection would mean changing
  source, out of scope). Instead the actual hot functions were benched
  directly, which is the sharper instrument for where CPU goes. Frame-time
  deltas in the real app are on the user's list at the bottom.

## Measured hot paths (10k craft, median of 25–40 iters, headless Chrome)

| path (globe-only unless noted) | ms | fires |
|---|---|---|
| `buildAir3dBuffers` with per-craft camera probe (the bake) | **14.4** | every `setCraft` render (≥5 Hz w/ motion) + every zoom-change frame |
| same bake, nominal scale only (no probe) | 7.1 | — probe is ≈half the bake |
| `projectCraftToScreen` ×10k (one `rebuildProjected` pass) | **1.6** | **every render frame** while air-3d lives |
| same, mercator math | 0.5 | n/a (layer absent on flat) |
| turn/pitch EMA tick + prunes (`rebuildData` bookkeeping) | 1.5 | per data frame |
| `buildFeatureCollection` (motion on) | 3.0 | shared, both projections, 5 Hz |
| wiring `feed()` map (objects + spreads) | 0.8 | per `setCraft` |
| `ensureAtlas` name-set diff | 0.1 | per `setCraft` |

Globe-only air-3d CPU ≈ 17 ms per data frame (0.8 + 1.5 + 14.4 + uploads) at
25+ MB/s of Float32Array garbage, plus 1.6 ms + ~30k array allocs on every
render frame. Flat pays none of this — the wiring is globe-gated
(`src/map/air3d-wiring.ts:115`) and `feed()` early-returns with no layer
(`src/map/air3d-wiring.ts:173`).

## Why globe is heavier — ranked, with evidence

1. **air-3d per-data-frame rebuild (ours).** Every 200 ms motion tick
   (`src/main.ts:703-706` → `refresh()` `src/main.ts:542-588` → `air3d.feed`
   `src/main.ts:565` → `setCraft` sets `dataDirty`
   `src/map/air3d.ts:1318-1322`) re-bakes: turn update + two 10k Set/prunes
   (`src/map/air3d.ts:1035-1040`), `buildAir3dBuffers`
   (`src/map/air3d.ts:480-560` — `parseHex` regex **per craft**
   `:505`,`:541`; `new Float64Array` `attitudeMatrix` per quad `:528`→`:107`;
   fresh `uvs` array per quad `:540`; **`cameraMetersPerPx` per craft `:533`
   = 5 full `projectCraftToScreen` calls + a `{...c}` spread per probe
   `:694-695`**), then 5 × `bufferData` re-uploads (~2.4 MB at 10k craft,
   `src/map/air3d.ts:1049-1053`). 14.4 ms measured. Also re-bakes **every
   frame during zoom animations** (`nominalMpp !== lastMpp`
   `src/map/air3d.ts:1178`, `worldMetersPerPx` is zoom-continuous).
2. **`rebuildProjected` every render frame (ours).** `src/map/air3d.ts:1230`
   → `:1233-1259`: all 10k craft through the shader mirror each frame
   (`transformVec4` returns a fresh array per call `:608-615`), gated on
   nothing — not pointer presence, not camera motion. 1.6 ms + GC per frame
   at 60 Hz camera; flat: zero (no layer).
3. **maplibre symbol placement gets ~4.5× more expensive per point (library,
   both projections run it — globe just pays more).**
   - Placement re-runs at least every fade window while rendering
     (`maplibre-gl@5.24.1 src/style/style.ts:1850` +
     `src/symbol/placement.ts:1268-1277`), and our 200 ms `setData` churns
     new geojson buckets → `layerBucketsChanged` → **forced** placement,
     which is deliberately NOT time-sliced
     (`src/style/pauseable_placement.ts:97-100`, `src/style/style.ts:1848`).
   - Every collision projection goes through
     `GlobeTransform.projectTileCoordinates`
     (`src/geo/projection/vertical_perspective_transform.ts:424-445`):
     `projectTileCoordinatesToSphere` — atan + exp + 3 trig + a
     `Float64Array(3)` — plus matrix + occlusion dot + `new Point`
     (`src/geo/projection/globe_utils.ts:53-75`; maplibre's own comment calls
     it "a hot path for symbol placement"). Mercator's counterpart is a pure
     matrix multiply (`src/geo/projection/mercator_transform.ts:776-790`),
     and collision gets an explicit mercator-only fast path that globe
     opts out of (`vertical_perspective_transform.ts:999-1001` returns
     `undefined`; consumer `src/symbol/collision_index.ts:440-447`).
   - We place ~3–4 pts per craft per pass (one layer each: icon box, label
     box + point circles, sublabel box). Measured delta ≈ 2.3–3.1 ms per
     placement pass at 10k craft, on top of identical grid/collision work;
     worst frames land on the forced placements (every motion tick).
   - Verified NOT the cause: `icon-rotation-alignment:"map"`
     (`src/map/layers.ts:23`) doesn't set `rotateWithMap` in placement — that
     reads `text-rotation-alignment` only
     (`src/symbol/placement.ts:432`), which our layers leave `auto` → all
     three layers take the box fast path. `icon-rotate`
     (`src/map/layers.ts:22`) is baked at worker layout, no per-frame cost.
     `symbol-placement`/`symbol-z-order` are left default (point / auto) —
     no global re-sort exists here.
4. **More tiles per `setData` and per camera change on globe (library).**
   Globe coveringTiles enumerates the visible hemisphere (frustum + horizon
   recursion, `src/geo/projection/covering_tiles.ts`,
   `globe_covering_tiles_details_provider.ts`) — at overview zooms far more
   tiles than the mercator window. Each visible tile costs a
   `getProjectionData` **per layer per frame on globe** (computed on both
   sub-transforms then selected, `src/geo/projection/globe_transform.ts:288-297`),
   and each 200 ms geojson `setData` re-slices/re-buckets every visible tile
   in workers. Tile-count multiplier hits us at the motion-tick cadence.
   (Qualitative — tile counts not captured headlessly.)
5. **GPU-only globe passes (library, unavoidable on 5.24.1).** Every globe
   frame draws the **tile depth pre-pass** before the first translucent layer
   (`src/render/painter.ts:581-588`, `_renderTilesDepthBuffer` `:324-346` —
   includes a second full `coveringTiles()` call; our craft layers are
   translucent so it always fires) plus the **atmosphere** pass
   (`:600-602`); every visible tile mesh is subdivided (granularity per zoom,
   `src/geo/projection/vertical_perspective_projection.ts:125`,
   `src/render/subdivision_granularity_settings.ts:36-39`) and every vertex
   of every layer — including the raster basemap — runs `projectToSphere`
   GPU-side (`#ifdef GLOBE` in all shipped shaders; symbol icon vertex shader
   additionally double-projects under `u_rotate_symbol`). GPU cost was not
   measured here; it is part of the user's felt delta.
6. **Minor / shared:** `feed()` 0.8 ms; `ensureAtlas` diff 0.1 ms;
   `buildFeatureCollection` + counts + HUD 5 Hz (`src/main.ts:548-575`,
   shared with flat); region-walls fill-extrusions (top of the style,
   `src/map/regions.ts:125`) are subdivided on globe but tiny; the motion
   tick (`src/map/motion.ts:38-64`) has no `document.hidden` gate — it burns
   the whole pipeline behind a hidden tab, and on globe the whole pipeline is
   the expensive one.

Already ruled out from the ticket's candidate list: **“throttle air-3d buffer
rebuilds to rAF coalescing instead of per-upsert” — already done.** Store
writes go through `createCoalescedRun` (rAF, latest-wins,
`src/data/coalesce.ts:10-55`, wired `src/main.ts:591`), and the bake itself is
dirty-flag gated inside `render` (`src/map/air3d.ts:1178`). The win is in the
per-bake and per-frame *cost*, not the trigger frequency.

## Candidate optimizations

Win estimates are per-event at 10k craft from the benches above; “Hz” is what
actually fires in the app today (motion on = 5 Hz data, 60 Hz render).

| # | Change | Est. win | Risk | 5.24.1-safe | Rust/WASM-separable |
|---|---|---|---|---|---|
| 1 | **Cache `cameraMetersPerPx`** in a Map keyed by quantized lat/lon bucket (~0.25°) stamped with the camera-matrix/zoom version, rebuilt when either changes (closure at `src/map/air3d.ts:1165-1171`, probe `:674-716`). Probe is 7.3 of the 14.4 ms bake | bake 14.4→~8 ms | sub-px size drift for neighbors near the limb between buckets | yes (pure, ours) | **yes — top WASM candidate** (pure f(craft, camera)) |
| 2 | **Cull before the per-craft math, tier A**: reorder `buildAir3dBuffers` so the base projection runs BEFORE `attitudeMatrix`/`k`/probe (currently attitude at `:526-528` precedes the probe at `:533`, no cull anywhere); far-side (w≤0) / off-view craft skip the 4 probe extras and attitude matrix, bake at nominal | bake −2–4 ms (≈half the globe is back-side) | none behaviorally (back-side craft don't draw; depth-test occludes them anyway) | yes | yes |
| 3 | **Skip `rebuildProjected` when pointer idle** (last pointer event > ~1 s; run one synchronous pass on click before `hitTest`, `src/map/air3d.ts:1230-1259`, `:723-746`) | 1.6 ms + ~30k allocs every render frame incl. all camera frames | click after idle pays one 1.6 ms pass (fine); hover needs the pass armed on `mousemove` — one staleness flag, keep it honest | yes | yes (mirror is pure) |
| 4 | **minzoom on label layers**: `craft-labels` minzoom 4–5, `craft-sublabels` minzoom 8 (mirrors their opacity ramps, `src/map/layers.ts:44,62`). **Verified minzoom skips placement** (`pauseable_placement.ts:101-108`); `visibility:none` and `text-opacity` do NOT (no check anywhere in the placement loop — confirmed) | overview-zoom placement cost ÷≈3 incl. every forced placement frame (2 of 3 layers gone below threshold) | label pop at the threshold (style-standard; pick on the existing ramp zooms) | yes (pure style spec) | n/a (style change) |
| 5 | **Reuse buffers**: preallocate the five Float32Arrays grow-only in the layer and have `buildAir3dBuffers` take them as outs; GL side `bufferData`→`bufferSubData` into persistent max-sized buffers (`src/map/air3d.ts:1021-1025,1049-1053`); kill per-craft allocs (`attitudeMatrix` `:107`, `uvs` `:540`, `parseHex` regex `:505/:541` — cache parsed color per icon/color) | mean ms ~flat; removes ~2.4 MB + ~40k objects per data frame of GC churn → fewer GC spikes mid-interaction | low (ours, stub-bounded tests already catch OOB class) | yes | yes (typed-array in/out — ideal WASM shape) |
| 6 | **Analytic px/meter instead of 4 corner probes** in `cameraMetersPerPx` (`src/map/air3d.ts:688-715`): derive scale from the projection's own w (perspective scaling is 1/w — one projection instead of five) | probe 7.3→~1.5 ms (compounds with #1: bake ~8→~7) | limb corners were the reason for the 4-probe max (comment `:688-693`) — must re-check the sizeorder case before trusting | yes | yes — pure math, second-best WASM first target |
| 7 | **Motion-tick idle on hidden tab** (`document.hidden` → skip `refreshRun.request`, `src/main.ts:703-706` / `src/map/motion.ts:51`) + re-apply on visibilitychange | full 5 Hz pipeline (3.0+0.8+17+uploads ms) stops when tab hidden, both projections | none (nothing renders hidden) | yes | n/a |
| 8 | Cull-at-bake, tier B: skip off-view craft from the buffers entirely (compacted draw) | bake −5–8 ms AND smaller uploads AND less GPU | camera-dependent data — panning must re-bake (14 ms) or newly-revealed craft draw until the next data frame; interacts with zoom-gate `:1178` and the Firefox raster crash history (no source churn — keep) | yes but fiddly | partially |
| 9 | Cut motion tick to 10 Hz only while globe air-3d is on | halves air-3d data-frame CPU at 5 Hz cost: motion smoothness halves (200→100 ms) — user-visible trade | low, product call | yes | n/a |
| 10 | Library-side: disable globe depth pre-pass / atmosphere for this app | real per-frame GPU win (#5 cause) | requires patching/forking maplibre — 5.24.1 exposes **no** option for either | **no** (as-shipped) | n/a |

Per-frame placement cost itself (cause 3) is not tunable from the app beyond
#4 (fewer symbols placed); the projection cost per symbol is maplibre-internal.

## Recommended first experiment set (cheap → measurable)

1. **#1 + #2 together (probe cache + probe-before-math reorder)** — one
   afternoon in `buildAir3dBuffers`/the bake closure; measurable with the
   throwaway bench (expect 14.4 → ~8–9 ms) and `npm run verify:browser
   air3d,sizeorder,orient` for pixel/size regressions; then user A/Bs globe
   pan/zoom feel.
2. **#4 (label/sublabel minzoom)** — 2-line style change; profile attribution
   before/after on the user's machine (placement flame-chart share at overview
   zoom, incl. the 5 Hz forced placements should visibly shrink); `app` +
   `sizeorder` harness cases for regressions.
3. **#3 (idle hit-mirror)** — small, self-contained; verifies the last
   always-on per-frame globe-only pass goes away in a Performance trace
   during pure camera panning.

All three are ours, spec-safe, and leave the library untouched.

## Needs user-in-browser measurement

- Mercator↔globe **frame-time delta** idle / pan / zoom at real craft counts
  (rAF delta histogram or Performance panel) — settles the GPU share (depth
  pre-pass + atmosphere + subdivided raster) that SwiftShader can't tell us.
- Whether globe frames show a `_renderTilesDepthBuffer` draw every frame
  (frame capture / Spector) and its cost share.
- Long-frame attribution at `air3d.ts:1178` during zoom animations (the
  per-frame 14 ms bake claim at real craft counts).
- 200 ms-cadence long frames matching `pauseablePlacement` (confirms the
  forced-placement theory; should shrink after experiment #4).
- Icon-size parity + Z-fight spot check after #1/#2 (visual, plus the
  sizeorder harness at dpr 2).
- Actual FPS/thermal delta with air-3d ON vs OFF on globe (isolates our layer
  vs the library globe path).
