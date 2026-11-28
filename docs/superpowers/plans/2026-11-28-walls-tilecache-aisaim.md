# Wave 13 plan — walls, tile cache, AIS aim (spec: 2026-11-28-walls-tilecache-aisaim-design.md)

Three independent tasks (no shared files), full SDD convention (brief → implementer →
package → reviewer → live gate → ledger).

## T1 — Walls (§A)  [owns: src/data/regions.ts, src/map/regions.ts, test/region-layers.test.ts, test/regions.test.ts]
- Pure `wallRing(b: RegionBox): number[][][]` in `src/data/regions.ts` (ring = outer +
  reversed inset hole; inset = 2% of short edge, floor 0.002°, degenerate → footprint).
- `regionWallsDef()` in `src/map/regions.ts`: fill-extrusion, height 11000, color from
  feature `color`, opacity 0.5; appended after `region-outline` in `addRegionLayers`.
  `setRegionData` emits wall-ring features on a dedicated `region-walls-src` source
  (footprint features stay on `regions-src` for fill/outline) — source swap rides
  `writeOrQueue` like the others.
- Tests: ring math matrix (normal, tiny-degenerate, floor), style validation both
  basemaps incl. the extrusion layer, beforeId pin, paint-through-swap regression.

## T2 — Tile cache (§B)  [owns: server/tilecache.ts, server/config.ts, server/index.ts, server/hub.ts (statusPayload type), src/map/basemap.ts, vite.config.ts, .env.example, shared wiring, test/tilecache.test.ts, test/basemap.test.ts]
- `createTileCache({ dir, fetchImpl?, key?, maxBytes?, log?, now? })`: `get(z,x,y)`
  hit/miss/store, atime-LRU evict-to-cap (HistoryRecorder.evict pattern), `status()`;
  validation order: shape → key → cache → upstream. Upstream
  `https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png?key=`; store only 200
  image bytes.
- Routes `GET /tiles/:z/:x/:y.png` + `GET /tiles/probe` (two-zoom byte-compare, server
  key). `key = config.CARTO_API_KEY ?? config.VITE_CARTO_API_KEY ?? ""` (server/config
  adds the read; no new env requirement — same variable, now server-side).
- `cartoStyle()` → local `/tiles/{z}/{x}/{y}.png`, no key; `probeCarto(fetchImpl)` →
  `fetch("/tiles/probe")`. Vite dev proxy += `/tiles`. Status payload gains
  `tiles: {state,bytes,files}` (optional field; no client consumer yet).
- Tests: full offline stub matrix per §D (hit/miss/evict/traversal/no-key/502/probe).

## T3 — AIS section aim (§C)  [owns: server/hub.ts (frame type+validator), server/index.ts (handler+boxesProvider), src/data/ws.ts (send+mirror), src/main.ts (ais sections send/refresh), test/ais-tiles.test.ts, test/hub.test.ts, test/ws.test.ts, test/integration.test.ts]
- Frame `{type:"ais.sections", b:[[..],[..]]}` ≤6, shape-validated (finite, |lat|≤90,
  |lon|≤180, min≤max) → whole-frame drop on violation; stored verbatim, last-writer-wins,
  cleared by `b: []`.
- boxesProvider: home slot = largest-area section (clamped ±80° via clampCenter path)
  else `homeRegion` else none; follow slot unchanged; `secondary.boxes` wire untouched.
- Client: `sendAisSections(boxes)`; main assembles from `regions` (kind==="ais") via the
  refreshZonesSend pattern — call on boot/commit/remove/socket-open + a dedicated
  `refreshAisSend()`.
- Tests: validator matrix, precedence + equal-area tie = first arrival, clear-on-empty,
  home-fallback regression, client send-on-open/commit.

## T4 — Close: docs (AGENTS.md tile cache + walls + ais.sections + probe move +
VITE key note), papertrail, scoped re-review, push.

Ruling addendum: T2 owns basemap.ts but NOT src/style.css/.env secrets; T3 owns
main.ts ais-send lines only (T1/T2 touch no main.ts) — no overlap by construction.
