# Wave 15 — 3D aircraft: altitude-placed icons with leader lines (globe)

Spec: 2026-12-01. Feasibility: `ML_Docs/research/elevation-rendering.md` — MapLibre
5.24.1 has no native z (geojson-vt drops it; no model layer), but the custom-layer
vertex prelude provides `projectTileFor3D(pos, elevation)` — radial meters-above-sphere
on globe — which is exactly "true vertical". Hybrid CPU-offset symbols are rejected
(no pitch-aware icon-offset; leader lines would hug the sphere).

Bundle-verified contract corrections (2026-12-02 contracts survey,
`ML_Docs/research/w15-contracts.md` — all quotes against the installed 5.24.1 dist):

- `render(gl, options)` receives exactly `{farZ, nearZ, fov, modelViewProjectionMatrix,
  projectionMatrix, shaderData:{variantName, vertexShaderPrelude, define},
  defaultProjectionData}`. No `sourceData`, no `programVariables` (v6-era). Our
  shaders prepend `#version 300 es` and include the provided prelude;
  `projectTileFor3D` is **GLSL inside `vertexShaderPrelude`** (globe variant:
  `spherePos*(1.0+elevation/6371008.8)`), not a JS method. Compile both mercator +
  globe variants (compile under both `variantName`s — a morph would otherwise
  crash on a missing program).
- `renderingMode:"3d"` gets real depth (LEQUAL ReadWrite, shared with
  fill-extrusion), and globe occlusion comes FREE: the painter runs a one-shot
  globe-surface depth prepass (`_renderTilesDepthBuffer`) before the first 3D
  layer. Side effect: 2D layers drawn after ours are depth-disabled (harmless).
- `addLayer` custom layers skip style-spec validation (id/render/renderingMode
  only) and `getStyle()` silently drops them — so `validateStyleMin` REJECTS
  `type:"custom"`: style-validation tests must exclude `air-3d`.
  `setProjection` doesn't touch layers — the layer survives the morph.
- MVP is world-space 0..1 mercator (no camera-relative pitfall). No JS
  elevation projection helper exists: the hit test mirrors the prelude math in
  JS × `defaultProjectionData.mainMatrix`, then `transform.clipSpaceToPixelsMatrix`.

## §A — Architecture (one custom layer, honest division of labor)

`src/map/air3d.ts` — a MapLibre custom layer `air-3d` (renderingMode `"3d"`),
inserted with the same bottom-of-chain rule as basemaps is NOT: it belongs between
the overlay rects and `craft-icons`… **ruling**: it replaces nothing — when 3D is
on, the flat `craft-icons` **air subset hides** (filter
`["!=",["get","domain"],"air"]` — features carry `domain`, there is no `air`
property) and the custom layer draws air craft; vessels stay native. Anchor:
`addLayer(air3d, "craft-icons")` — stays above `flight-trail`, preserving the
basemap bottom-anchor invariant.

Per-frame draws (2 draw calls, world-space, rebuilt only on data tick — camera
moves cost nothing):
1. **Leader lines**: ground fix → altitude point, thin (1.5 px), color = the craft's
   domain color at 70 % alpha, altitude from `Craft.altitude` (baro; honest about
   null → craft renders at ground with a 0-length stub, never skipped).
2. **Icon quads at altitude**: the same silhouettes via a **texture atlas** built
   from the exact `map.getImage(...)` rasters already registered (family + pack
   icons); atlas covers BOTH raster sizes (96 px pack rasters, 48 px family SVGs).
   No icon-registration events exist (survey §5.2 — the registrars are
   promise-returning `ensure()` calls, no ready signal; `styleimagemissing` is
   the inverse): the honest hook is the **settled data seam** — `setCraft()`
   diffs the referenced icon-name set and rebuilds the atlas lazily when names
   are missing.

Camera-relative work: the layer uses the shader's 3D projection; occlusion behind
the globe comes free from the depth buffer + horizon plane (verify in-browser).

## §B — Interaction parity

- **Click/hover**: `queryRenderedFeatures` is blind to custom layers. Screen-space
  hit test: on click/mousemove, project each *visible airborne* craft's ALTITUDE
  position with the cached MVP (rebuild on `render`) and pick nearest within the
  icon radius (≤ 24 px), ground-position tiebreak. Feeds the existing selection/
  hover paths in `main.ts` behind the same callbacks — panel, trails, traffic
  stay geo-true by construction (they read the store, not the map).
- Cursor/pointer parity for hover; the armed-region drawer's early-returns apply.

## §C — Controls + motion semantics

- Settings → Display: **"3D altitude view"** checkbox (`radar.air3d`, default
  **off**) + **vertical exaggeration** row: "Auto" checkbox (default on —
  scale-proportional so FL350 is ~visible at any zoom, per research the true
  scale is ≈2 px at z5) with manual slider 1–20× under it; both disabled
  honestly while projection is mercator (this is a **globe-only** feature —
  the user's standing ruling that altitude mapping belongs to globe mode).
- Toggle on/off = add/remove the custom layer + flip the `craft-icons` air filter
  — one idempotent `applyAir3d(on)`; projection morphs re-apply (survives
  style.load guards).
- Smooth motion keeps working: the tick already rebuilds features at 5 Hz — the
  3D layer consumes the SAME effective positions (its data source is the last
  built air feature collection + altitude from the store), so glide continues.
- Rewind/playback: history snapshots carry altitude (verified in research) —
  replay frames feed the layer like live frames; while rewound the layer paints
  the replayed altitudes.
- Craft cap: if the store exceeds 25 000 airborne (never happens today, guard
  anyway), altitude lift applies to the nearest-N to camera… **ruled out as
  YAGNI**: draw all; perf evidence says 20 k lines + quads is noise.

## §D — Performance budget + degradation

Budget: < 2 ms/frame custom draw on M-series at 20 k craft; data rebuild ≤ 3 ms
at the 200 ms tick (typed-array writes, no per-frame allocation churn). If
`render()` throws (context loss), the layer disables itself with one log line and
restores flat icons (self-disable posture like the motion tick).

## §E — Testing

Node-side (pure, no WebGL): the vertex/quad builder (craft list + camera-free
inputs → Float32 buffers) incl. null-altitude, sea exclusion, atlas UVs; the hit
test (screen-space math with a synthetic MVP incl. tie-break + radius); filter
flip logic; persistence + disabled-state matrix. In-browser (user): sphere
correctness, occlusion, pick feel, FPS at load, motion smoothness, rewind.

## §F — Rulings

1. Globe-only; mercator shows flat icons even when the toggle is on (control
   disabled with a "switch to globe" hint).
2. Altitude = the feature `altitude` property — **geo-preferred, baro-fallback,
   in FEET** (normalize.ts); the 3D layer converts feet→meters (×0.3048) for
   `projectTileFor3D`; null → ground, honest.
3. Custom layer draws air icons (atlas) — the alternative (lines only, icons
   stay at ground) fails the user's explicit ask, so it's the fallback only if
   atlas hooking balloons the wave.
4. `craft-icons` air subset hides while 3D is on (single source of truth for
   air icon hit-testing while 3D is on = our screen-space test).
5. Exaggeration defaults to Auto (scale-proportional); manual override exists
   because data-lovers will want 20×.
6. GOES/other backlog unaffected.

## Shipped deviations (2026-12-02)

Where the implementation landed vs the plan's text above (all reviewed in):

- **R1 shipped lazier**: programs compile per `variantName` at that
  variant's FIRST render (and draw in that same frame — no frame ever draws
  with a missing program), rather than eagerly compiling both variants at
  the first render. The morph contract holds either way.
- **"QUADS" ships as `gl.TRIANGLES`**: WebGL2 has no QUADS primitive; a
  quad is two triangles (6 vertices from `QUAD_CORNERS`, BL-BR-TR /
  BL-TR-TL).
- **`buildAir3dBuffers` gained a third optional `atlas` param**
  (`Pick<AtlasLayout, "size" | "uv">`): omitted → lines-only buffers (an
  icon name with no atlas cell drops its quad but keeps its leader line).
- **Self-disable keeps the stored toggle ON** (plan R5's "restores flat
  icons" refined): the dead layer is torn down and flat icons restore
  immediately, the checkbox mirrors reality via `setAir3dChecked`, and
  NOTHING persists — `radar.air3d` keeps its ON wish, so a reload retries
  3D and one click revives it here (settings = wish, restore = reality).
- The CPU hit-test mirror (`projectCraftToScreen`) mirrors the **pure
  globe** shader path only. While a globe↔fallback morph runs the shader
  blends the two projections (`u_projection_transition` mid), so hit
  positions can transiently diverge from drawn positions for the ~300 ms
  transition — accepted (review M1): the divergence is transient and the
  layer is globe-only; the mirror implements exactly the settled-globe
  contract.
- Auto-exaggeration **seeds the manual slider at 5** when flipping off Auto
  (the slider displays 5 while Auto is on; the flip passes the slider's
  displayed value to `setAir3dExag`, so a prior manual value survives an
  Auto round-trip).
- **Labels hide the air subset with the icons** (final review M-2 ruling):
  while 3D is live the `craft-labels`/`craft-sublabels` layers carry the
  same air-hide predicate composed on top of their kind filter — ground-
  anchored air label text under a lifted silhouette is a visible artifact.
  §F ruling 4 only named `craft-icons`; §F has no ruling 7 (a comment that
  cited one was removed).
