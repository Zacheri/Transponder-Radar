# Wave 13 — section walls, offline tile cache, AIS-section tile aiming

Spec: 2026-11-28. Contracts: `ML_Docs/research/w13-contracts.md`. Rulings follow the
user's "walls up to airliner ceiling" request, "tiles kept offline once streamed", and
the deferred "tags drive data" seed.

## §A — Section walls (client)

New layer `region-walls` (fill-extrusion) fed by the ~~SAME `regions-src`
features~~ **a dedicated `region-walls-src` source** — **Erratum (shipped):**
holed ring polygons injected into the shared `regions-src` would donut the
flat `region-fill` (MapLibre fill honours inner rings), so the holed walls
geometry rides its own source:

- Geometry: each region becomes a **ring polygon** (outer box, inner inset hole) so the
  extrusion is four translucent walls with an open top — not a solid slab. Inner inset =
  2% of the short edge, floor 0.002°; if the inset would invert the box, fall back to the
  full footprint (a tiny region renders as a thin solid prism).
- Paint: `fill-extrusion-height` 11 000 m (typical airliner ceiling — standing ruling),
  `fill-extrusion-color` from the existing per-feature `color` property,
  `fill-extrusion-opacity` 0.5. No height toggle, no per-region height: walls are always
  on (invisible at pitch 0, so there is nothing to reach for).
- Ring math is a pure exported helper in `src/data/regions.ts` (`wallRing(b): number[][][]`)
  — unit-testable; the layer def lives in `src/map/regions.ts` beside `regionDefs` and is
  inserted directly after `region-outline` (same beforeId chain, below `craft-icons`);
  `setRegionData`/`writeOrQueue` unchanged (source swap carries walls automatically).
- Renders identically on mercator and globe (v5.24.1 supports fill-extrusion on both);
  validateStyleMin case extended to the new layer on both basemap shapes.

## §B — Offline tile cache (server)

The browser stops talking to the tile CDN; everything flows through the local server.

- Route `GET /tiles/{z}/{x}/{y}.png` in a new `server/tilecache.ts`
  (`createTileCache({ dir, fetchImpl?, key?, maxBytes?, log? })`, never-throw
  `status()`, same shape as every other server module):
  - cache hit → bytes from `data/tiles/{z}/{x}/{y}.png` with
    `Cache-Control: public, max-age=86400`;
  - miss → fetch upstream `https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png?key=…`,
    store, serve. Upstream failure with no entry → 502 (maplibre retries on its own).
  - **eviction**: byte-cap LRU copied from `HistoryRecorder.evict()` — atime-based
    touch-on-hit, delete-oldest to fit. Cap `TILE_CACHE_MAX_BYTES`, default 500 MB
    (env-tunable; no UI setting — this one lives in `.env`).
  - validation before anything else: integer `z≤19`, `0≤x,y<2^z`, else 400. No key →
    every request 503 (the OpenFreeMap fallback basemap never hits `/tiles`).
- **Probe moves server-side**: `GET /tiles/probe` runs the existing two-tile
  byte-compare with the server's key and answers 200 (real tiles) / 502 (placeholder or
  no key). `src/map/basemap.ts` `probeCarto` becomes a fetch of `/tiles/probe`;
  `cartoStyle(key)` becomes `cartoStyle()` with tiles at `/tiles/{z}/{x}/{y}.png`
  (no subdomains, `maxzoom` unchanged). `VITE_CARTO_API_KEY` retires from the browser —
  the key never ships to the client (dev: add `/tiles` to the vite proxy list).
- **Erratum (shipped 2026-11-28 fix wave) — sticky probe:** `/tiles/probe`
  distinguishes a **definitive placeholder** (502 `{ok:false}` — upstream
  answered with placeholder bytes, or no key) from a **network failure**
  (503 `{ok:false, network:true}` — upstream fetch threw or answered
  non-2xx). The client persists the last definitive choice under
  `radar.basemap` (`"carto"|"openfreemap"`, `src/data/basemap-cfg.ts`) and
  `resolveBasemap` replays it on 503/throw (default carto, persisting
  nothing) — so an offline reload keeps the carto choice and renders from
  the tile cache instead of fetching a doomed OpenFreeMap style.
- Offline behavior (spec-level): once a viewport's tiles are cached, reloads and repeats
  render without internet; a never-seen tile with no internet shows the background color
  until connectivity returns. `statusPayload` gains `tiles: { state, bytes, files }`
  (state: ready|downloading|failed|off) surfaced nowhere in the HUD — status-only.

## §C — AIS-section tile aiming (wire + server)

Drawn AIS sections steer the aiscast fill subscription: the client already owns regions
in localStorage; the server never sees them, so a new client frame:

- `{type:"ais.sections", b: RegionBox[]}` — sent on every change AND every socket open
  (the `ais.tile`/`zones.config` lifecycle, last-writer-wins, ≤6 boxes). Hub validates
  shape (array of well-formed boxes; anything else drops the whole frame).
- Server home-slot precedence in the aiscast `boxesProvider`:
  **largest-area AIS section (clamped to ±80°) > parked `homeRegion` > none** — one slot
  only; follow-tile unaffected; `composeTiles` budget ≤2 unchanged. The existing
  `secondary.boxes` wire already paints whatever is actually subscribed, so the aimed
  tile is self-announcing on the map.
- The settings-drawer park control is untouched (its tile simply yields while any AIS
  section exists — the drawn section rect is the visible truth).
- ADS-B sections never affect AIS (kinds are disjoint at the source: only
  `kind === "ais"` boxes ship).

## §D — Testing

- §A: pure ring math (inset, floor, degenerate fallback), style validation with the
  extrusion layer, beforeId ordering pin.
- §B: route matrix (hit/miss/invalid/no-key/upstream-502), eviction to cap (oldest-atime
  first), probe 200/502 byte-compare against stub fetch, traversal rejection. All
  offline (stub `fetchImpl`) per repo convention.
- §C: frame validator matrix, boxesProvider precedence incl. equal-area tie (first by
  arrival), frame-replay-on-open client send test, no regression to `ais.tile`/home path.
- Gate per task: `npm test` → `npm run typecheck` → `npm run build`.

## §E — Rulings

1. Walls always on, fixed 11 km ceiling — cost if wrong: one settings control later.
   **Amended 2026-11-29: user raised the wall height to 50 km** (`fill-extrusion-height`
   50000) — visible from continental zooms; still a constant, still no control.
2. Ring (open-top) extrusion, not slab — walls read as walls from outside and above.
3. Server-side cache over service worker — works in every browser, matches the repo's
   offline-first data/ idiom, and keeps the Carto key off the client entirely.
4. Tile cache cap is env-only (no drawer field) — it's infrastructure, not a preference.
5. Largest AIS section wins the home slot (deterministic, redraw-order-free); home park
   stays as fallback rather than being deleted — cheaper to keep, still meaningful.
6. Probe server-side: one fewer secret in the browser bundle; `VITE_CARTO_API_KEY`
   becomes unused (left in `.env.example` with a note).
