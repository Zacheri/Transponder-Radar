# Procedural Aircraft — Wave 25 Design

Date: 2026-12-14
Status: approved in design review; spec pending final review
Companion: wave 26 (cockpit view) is a separate design, seeded at the bottom.

## Problem & intent

Aircraft art today mixes three vendored icon-pack sources (`pw:`/`rk:`/`pd:`)
with 13 hand-drawn family SVGs — visibly different styles, download machinery
(`data/icons/`, setup/repin scripts, IndexedDB raster cache), and the globe
renders aircraft as billboarded 2D art (even in the 3D altitude view). The
user wants:

1. one consistent style on every aircraft, type-accurate from published
   dimensions, generated procedurally (Rust→WASM preferred) with zero
   art downloads;
2. genuinely 3D aircraft on the globe (perspective, bank/pitch visible)
   with the altitude view drawing the same meshes lifted;
3. an icon-size % slider in quick settings;
4. (wave 26, out of scope here) a cockpit view with model-accurate
   instruments driven by live telemetry.

## Rulings made in design review

- **Full replacement** — all aircraft art becomes procedural; the icon-pack
  download machinery is retired entirely. (Rejected: hybrid with pack staying
  primary on the flat map — keeps the mixed-style problem.)
- **Always 3D on the globe** — the moment the map is a globe, air craft are
  geometry; below a pixel-size LOD threshold they drop to raster silhouettes
  of the *same art* so 10k-craft scenes stay cheap. (Rejected: 3D only inside
  the altitude view.)
- **Planform-driven generator (approach A)** — the parametric source of truth
  is the top-view planform; the mesh is swept from it. (Rejected: B full-CAD
  primitives — ~2× authoring, invisible payoff at icon size; C extruded 2D
  outline — wrong side profiles, which the globe view exposes.)
- Colors keep the current pack-era domain language: civil `#4fc3f7`, military
  `#ef5350`, baked into registration names exactly as today
  (`name@hex` color-keyed images, memory #16). A fixed directional light in
  the mesh shader adds shading; fill color is unchanged.
- Sea craft are untouched (kind icons, current pipeline). Helicopters get a
  mast + disc, no spin animation.
- Ships keep today's art entirely — this wave is aircraft-only.

## Architecture

### 1. Parametric type data — `shared/airframes.ts`

`AirframeSpec` (all dimensions in real meters; the generators normalize):

- `family` — one of the existing 13 shape families (narrowbody, widebody,
  turboprop, bizjet, bizheli, piston, heli, fighter, attack, transport,
  tanker_air, isr, milheli), which doubles as the fallback spec
- `spanM`, `lengthM`, `heightM`
- `fuselage` — `{ widthM }` (elliptical section; height from `heightM`)
- `wing` — `{ posFwd, chordRootM, chordTipM, sweepDeg, dihedralDeg }`
  (`posFwd` = quarter-chord position as fraction of `lengthM` from nose;
  span comes from `spanM`)
- `tail` — `{ spanM, chordM, sweepDeg, posAft, dihedralDeg, tTail }`
  (`posAft` = fraction from nose; `tTail` moves the tailplane to the fin top)
- `fin` — `{ heightM, chordM, sweepDeg }`
- `engines` — `{ count, mount: "wing" | "fuselage" | "tail" }` (nacelle
  length/diameter derived from mount + count)
- `rotor?` — `{ diameterM, count }` (present ⟹ rotorcraft generator:
  no wing/tail-plane sweep math, mast + disc + tail rotor)

`AIRFRAME_TABLE: Record<typeKey, AirframeSpec | { family, …overrides }>` —
keyed by the normalized type designator (`B738`, `A21N`, `C172`, …). An entry
either is a complete spec or a family template plus overrides, so authoring a
new type is a handful of numbers. Initial coverage: the ~200 most-flown types
(the set the current pack tables already enumerate) with published dimensions;
anything else resolves to `af:<family>` with its template's typical numbers.

Accuracy culture (accuracy bar, memory #15): every table entry ships with a
per-entry note recording the dimension source, and every new/changed
silhouette gets a vision-subagent eyeball at final size on the catalog page
before shipping (the wave-18/19 crop-verification pattern, applied to
generated art). Wrong art is fixed or the entry is cut — never shipped
quietly.

### 2. Geometry kernel — `rust/airframes` + JS reference

`rust/airframes` is a zero-dep cdylib built with the established pilot
pattern (committed `src/map/airframes_kernel.wasm`, `npm run build:wasm`
builds it alongside the existing air-3d kernel, `test/airframes-wasm.test.ts`
pins JS↔WASM parity via fs + `WebAssembly`). A single f64-row-in call
returns, for one spec:

- **Mesh**: positions, normals, indices (u16) — lofted elliptical fuselage,
  lofted tapered/swept/dihedral wing + tailplane + fin, nacelle cylinders,
  rotor mast + disc; 150–400 triangles; nose along +Y, up +Z, meters.
- **Plan-view polygons**: the same shape's orthographic top view as closed
  2D rings in meters (fuselage, wings, tail, fin, disc) — no mesh, no GL,
  no readback needed to produce the flat-map art.

`shared/airframes.ts` carries a JS reference implementation, permanently:
the kernel loads lazily and any load/alloc failure degrades to JS with one
console line (the `air3d-kernel.ts` loader idiom). Node tests pin mesh
invariants (tri-count bounds, finite verts, mirror symmetry) and plan-view
polygon geometry (span/length match spec within epsilon).

### 3. Resolution & protocol — server change is tiny

`resolveAirIcon` keeps its tables and order (military tokens → FAA model →
family) but emits namespaced **type keys**: `af:B738` when the designator is
in the table path, `af:<family>` otherwise. The `pw:`/`rk:`/`pd:` rule
entries are re-pointed to the corresponding table keys (they already name the
type). Air/sea/family name-uniqueness registry tests survive via the `af:`
namespace. `Craft.icon` and the WS protocol are unchanged in shape.

### 4. Flat path — rasterizer replaces the pack loader

`src/map/airframes-icons.ts` replaces `pack-icons.ts`: on first need for
`(typeKey, color)`, it asks the kernel for the plan-view polygons, fills them
on a 96 px / pixelRatio-2 canvas, and registers a color-keyed MapLibre image
(`af:B738@4fc3f7`) — same registration architecture, cache, and lazy set as
today's pack loader, minus the network. The 13 family SVGs stay in the tree
purely as an emergency net if the kernel ever fails outright; the 10 sea SVGs
stay as primary art.

### 5. Globe path — `air-mesh` replaces air-3d's art

The air-3d custom layer evolves into the globe air renderer (`air-mesh`),
with the plumbing it already has (attitude EMA smoothers, exaggeration, hit
test, trail lift, wiring as sole map-side filter writer):

- **Surface mode** (globe, altitude view off): mesh at the craft's current
  screen position (where the billboard was), oriented to screen with
  bank/pitch applied to the geometry — real perspective, no lift. Label and
  sublabel layers keep showing air craft (nothing is lifted, so today's
  label-hiding rationale doesn't apply); only the `craft-icons` air subset is
  hidden on the globe whenever the mesh path is live (not only when the
  altitude view is on; the §7 hatch is the exception), via the existing
  filter composition.
- **Altitude mode** (globe + `radar.air3d` on): today's behavior — lift ×
  exaggeration, leader lines, flat labels hidden, trail lift — drawing meshes
  instead of atlas billboards.
- Mercator never instantiates the layer; the projection flip re-applies via
  the existing `projectiontransition` hook.

Rendering: meshes build once per visible type and cache as GPU buffers;
the per-frame bake emits **per-type instance tables** (position, attitude
matrix, scale, color) → one instanced draw per type. The per-frame bake stays
JS (small arithmetic); the pilot's adopt-selectively ranking may port it to
Rust later. Depth follows today's convention (test ON / write OFF) and the
`sizeorder` case re-verifies occlusion (memory #68).

LOD is a pure function of the screen size the layer already computes
(`cameraMetersPerPx` × icon-size curve × `iconScale`): at or below **12 px**
a craft switches from mesh to a textured quad fed by the raster silhouette
(same art as the flat icon, packed through the existing atlas machinery).
Picking stays CPU through the existing projected-position cache, radius
scaled by the size curve and `iconScale`.

### 6. Icon-size slider

`radar.iconScale` — 50–200 %, default 100, step 5 (absent/corrupt/throw →
default, the `air3d-cfg.ts` idiom). A row in quick settings AND the Settings
Map tab (mirrored pair, shared labels, main-owned setter, both surfaces
resync from one patch). It multiplies: the flat `icon-size` layout property
(`["*", scale, ["interpolate", …]]` in `layers.ts`), the air-mesh world span,
and the pick radius. Sea icons, labels, and trails are unaffected.

### 7. Escape hatch

Map tab checkbox "Aircraft 3D models" (`radar.airMesh3d`, default on): off
keeps the `air-mesh` layer out of the globe style entirely and composes no
air-hiding filter, so the globe renders air with its raster icons through
`craft-icons` — identical art to the LOD quads, zero mesh cost. This is the
single difference the hatch makes; everything else behaves identically.

### 8. Retirement sweep (lands last)

Out: `server/iconpack.ts`, `server/icons-catalog.ts` pack rendering,
`icons:setup` / `icons:repin`, `IconPack.onReady` hook, `pack-icons.ts`,
`GET /icons/:name` + `/icons/list`, the IndexedDB pack cache, and the
`pw:`/`rk:`/`pd:` pack name machinery in tables/shared types.
In/changed: `GET /icons/catalog` becomes a procedural gallery — every table
type + every family at final size/color, title = type key — served by the
same client rasterizer path; it is the catalog-eyeball surface for the
accuracy bar. `shared/pack-transforms.ts` keeps what the rasterizer reuses,
drops the rest. `data/icons/` becomes dead weight (gitignored; docs stop
mentioning it). `AGENTS.md` sections on the pack are rewritten.

## Error handling

- WASM load/alloc failure → JS reference kernel, one console line (never a
  user-visible change).
- Unknown/garbage `Craft.icon` name, raster failure for one (type, color) →
  family raster; kernel fully down → the 13 family SVGs (emergency net).
- `radar.iconScale` / `radar.airMesh3d` corrupt → defaults, never throw.
- Mesh generation for a bad spec (NaN/≤0 dims) → family template swap-in at
  table-validation time (unit-tested), so nothing reaches the renderer.

## Testing

- **Unit (`npm test`)**: table invariants (every resolver output resolves to
  a spec; every family template valid); `resolveAirIcon` → `af:` keys
  (extends existing registry tests); JS kernel mesh + plan-view invariants;
  JS↔WASM parity fixtures; instance-table bake; LOD threshold fn;
  `iconScale` clamp/persist; style validation for the multiplied `icon-size`
  (no custom layer in the static fixture, same as `air3d.test.ts` pins the
  addLayer contract for the runtime layer).
- **`npm run verify:browser`**: extend the `air3d` case (mesh in surface +
  altitude mode, LOD swap under size threshold, attitude pixel clouds, pick)
  and `app` (projection flip with the always-on layer + air-hidden filters).
- **Gate after every task**: `npm test` → `npm run typecheck` → `npm run
  build`.
- **Accuracy bar**: per-entry source notes + vision-subagent eyeball on the
  catalog per table batch before shipping.
- **Perf bar**: on the wave-23 playback harness, globe playback p95 within
  20 % of the wave-22 baseline (246 ms) at default zooms with the LOD path
  active.

## Rollout (task order inside the wave)

1. `iconScale` slider (independent, lands first, pure existing paths)
2. `shared/airframes.ts` table + JS reference kernel + unit tests
3. WASM kernel + committed artifact + parity tests
4. Flat rasterizer replaces pack loader; catalog page rebuilt (style gets
   eyeballed here, before the globe path exists)
5. `air-mesh` surface mode on the globe + filter composition + picking
6. Altitude mode meshes (air-3d atlas-billboard path removed) + trail lift
   re-point at meshes
7. Retirement sweep + docs/AGENTS.md rewrite + memory updates

Each step passes the full gate; step 4 is the user's first eyeball point.

## Non-goals

Vessels, rotor spin, liveries/paint schemes, 1:1 replica detailing, any
cockpit work (wave 26), new npm packages, changes to the selection panel,
filters, trails data, or WS protocol shape.

## Wave 26 seed (out of scope, recorded for the next design)

Cockpit view: on select, camera to the pilot's seat; procedural instrument
panel per model archetypes (GA steam / glass PFD-ND / military), instruments
driven by the poll cadence (speed, altitude, roll, pitch, heading, vertical
rate). MapLibre's camera has no roll — the wave-26 design starts there.

## Implementation deviations (2026-12-17)

- **Task fold**: Task 8's retirement sweep executed inside Task 5
  (`99e6d93` deleted `server/iconpack.ts`, `src/map/pack-icons.ts`, the
  `icons:setup`/`icons:repin` scripts, `/icons/list` + `/icons/:name`, and
  the IndexedDB pack cache together with the loader swap). Task 8 shipped
  as the residual audit: docs truth, the `isPackIconName`/
  `PACK_NAME_PREFIXES` export deletion (stripping lives only in
  `airframeKeyFromIcon`), and the HUD's dead pack-status row (the status
  frame keeps its `icons` block as a constant `absent`).
- **Kernel fire**: the airframes wasm kernel loads lazily at first raster
  need (the §2 loader idiom, as specced), but it feeds only the flat
  rasterizer; the globe mesh path builds geometry from the JS reference
  `buildAirframe` directly (`meshGeometry()`), so the kernel is never on
  the mesh critical path.
- **Altitude-mode atlas kept**: plan step 6 ("air-3d atlas-billboard path
  removed") did not remove it — the atlas quad pass is the raster LOD half
  in BOTH placements (below 12 px, keys without a spec, or hatch off);
  only its exclusivity ended.
- **Surface-mode labels**: §5 kept `craft-labels`/`craft-sublabels` visible
  on the globe; the implementation hides air on all three craft layers
  whenever the layer is live — surface placement renders top-down icons
  with the same double-draw rationale as the icons.
- **Colors**: §"Rulings" said the domain pair stays; air craft render in
  the KIND's map color (`KINDS[kind].color`, `radar.iconColors` overrides).
  The domain pair survives only in the catalog page (`PACK_COLORS`).
  Mesh instances carry per-instance color rgb (no `@hex` keying).
- **Coverage**: three table-era names stay on family fallback by design
  (`MISSING_BY_DESIGN` in `test/airframes-table.test.ts`): ASK21 (0-engine
  sailplane mesh breaks the 150-tri generator invariant), CH47 (tandem
  rotor unrepresentable in the single-disc rotor spec), V22 fast (tiltrotor
  matches neither template).
- **Spec-field extensions** to `AirframeSpec` beyond §1: `fin.count` (1|2),
  `wing.mount`/`tail.mount` (high/mid/low), `rotodome` (ISR disc),
  `engines.tailAux` (fin-root S-duct pod count).
- **LOD boundary**: §5's letter said "at or below 12 px" a craft switches to
  the quad; the implementation partitions ≥ 12 px → mesh, < 12 px → raster
  (inclusive-to-mesh). Disjoint and total either way — every craft draws
  exactly one art form per frame, no boundary vanish or double-draw; only
  the exact-12 px case picks mesh where the letter said quad.

## User-requested additions (2026-12-18, post-eyeball; for the next wave)

Quoted by the user during the wave-25 eyeball rounds; not in wave-25 scope:

1. **Labels-only mode**: an option in quick settings AND the settings modal
   to hide aircraft icons and show only labels.
2. **Settings modal closes on section drawing**: clicking to add an ADS-B or
   AIS section from the Sections tab must close the settings modal (drawing
   needs the map visible).
3. **World-locked icon size option**: an option in quick + normal settings
   for a fixed-in-3D icon size that changes with zoom, versus the current
   default where icons stay the same screen size regardless of zoom.
4. **Icon-size range to 500%**: expand the icon-size scaler from 50-200% to
   500%, affecting BOTH icon means (the flat icon-size curve and the 3D mesh
   world span / raster LOD sizing).
