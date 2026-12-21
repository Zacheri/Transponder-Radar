# Wave 27-A/B — Map Detail (LOD) & Masked Patchwork — Implementation Plan

**Goal:** Give raster basemaps a user-controlled render-detail cap with optional eager high-res warming, and rebuild the patchwork views as a metadata-masked compositor: per-strip sensor choice from CMR granule metadata (HR-24h→LR-24h→previous day, newest-wins for patch-latest), gap-free, no downgrade-overwrite, with a provenance sidecar and honest stale labeling.

**Architecture:** All new intelligence is server-side (granule index, policy, WASM compositor in `server/`), the client only caps raster source `maxzoom` and sends one debounced warm-aim frame — the browser keeps talking only to the local server (spec R10). Today's whole-tile routers stay as the fallback when the granule index or codecs are unavailable.

**Tech Stack:** TypeScript (Fastify server, MapLibre client), Rust→WASM (new `rust/codecs`, pure-Rust `image` crate), no new npm packages, Vitest, existing tile-cache/traffic/journal seams.

**Spec:** `docs/superpowers/specs/2026-12-21-patchwork-stitching-lod-design.md` (W27-A + W27-B sections govern this plan; C/D ship their own plans afterward).

**Conventions:** Gate after EVERY commit: `npm test` → `npm run typecheck` → `npm run build` (accepted maplibre chunk warning). TDD RED→GREEN. Never stage `package.json`/`package-lock.json` (foreign harness dirt). Never `git add -A` (memory #64). Branch `wave-27-patchwork-lod` from current `main`; finished work committed AND pushed per repo convention.

---

### Task 1: LOD config keys + settings UI

**Files:**
- Create: `src/data/lod-cfg.ts`, `test/lod-cfg.test.ts`
- Modify: `src/ui/settings.ts` (Map tab rows + exported labels + opts), `src/ui/quicksettings.ts` (mirror rows + `QuickSettingsPatch`), `test/settings-modal.test.ts`, `test/quicksettings.test.ts`

**Interfaces:**
- Produces: `MAP_LOD_MAX = 6`; `loadMapLod(s)/saveMapLod(s,n)` (integers 0–6; corrupt/out-of-range → 0 — sanitize-not-clamp, same idiom as `sanitizeIconScale`); `loadLodStream(s)/saveLodStream(s,on)` (only literal `"0"` = off, default ON); `loadLodDeep(s)/saveLodDeep(s,on)` (only literal `"1"` = on, default OFF); all never-throw, `StorageLike` imported from `src/data/icon-colors.ts` (same pattern as `airframe-cfg.ts`).
- Settings opts additions (threaded like `iconScaleInitial/setIconScale`): `mapLodInitial: number`, `setMapLod(n: number)`, `lodStreamOn: boolean`, `setLodStream(on: boolean)`, `lodDeepOn: boolean`, `setLodDeep(on: boolean)`.
- `QuickSettingsPatch` gains `mapLod?: number; lodStream?: boolean; lodDeep?: boolean`.
- Exported labels from settings.ts (quicksettings imports, house no-drift rule): `MAP_LOD_LABEL = "Map detail"`, `LOD_STREAM_LABEL = "Stream at this detail"`, `LOD_DEEP_LABEL = "Pre-warm deeper zooms"`, `LOD_RASTER_NOTE = "Vector basemaps always render at full detail."`

UI: below the "Icon size" slider in the Map tab — a `settings-row` slider (min 0, max `MAP_LOD_MAX`, step 1, value from `opts.mapLodInitial`, `span.settings-value` shows `"+N stages coarse"` for N>0, `"Full detail"` at 0; `input` event → `setMapLod`), then two checkbox rows in the labels-only pattern (`change` → sinks), the deep checkbox rendered only while `lodStream` is off (hide + ignore otherwise), and a `settings-note` span with `LOD_RASTER_NOTE`. Quicksettings mirrors all three rows through `sync()`.

**Tests** (`test/lod-cfg.test.ts`, mirroring `test/airframe-cfg.test.ts`): round-trips; corrupt/`"abc"`/`"-3"`/`"7"`/`"2.5"`/`"Infinity"` → 0; storage throwing → defaults; `"0"`/`"1"` semantics for both booleans. Settings/quicksettings suites: rows exist with correct initial values from opts, input/change events call the sinks with parsed values, `sync()` patch updates both surfaces display-only (same pattern as the icon-scale pins from wave 25/25b, incl. the disabled-state pins are NOT applicable — these rows are never projection-gated).

No main.ts wiring yet (Task 2).

### Task 2: Render-stage cap across raster sources

**Files:**
- Modify: `src/map/basemap.ts`, `src/main.ts`, `test/basemap.test.ts`, `test/style-validation.test.ts`

**Interfaces:**
- Produces in `basemap.ts`:
```ts
export const MIN_RENDER_ZOOM = 1;
/** cap = stages of detail given up; 0 = today. undefined natural = z22 (carto). */
export function capSourceZoom(natural: number | undefined, cap: number): number {
  return Math.max(MIN_RENDER_ZOOM, (natural ?? 22) - Math.max(0, cap | 0));
}
```
- `SatelliteStackOpts` gains `lodCap?: number` (undefined ≡ 0); `satelliteSource()` applies `capSourceZoom` to every raster branch (gibs 9, cloudless 14, esri 19, usgs 19, patch-latest 9, patch-best 19); `cartoStyle(key, lodCap?)` adds `maxzoom: capSourceZoom(undefined, lodCap)` to the carto source; `labelsSource(key, lodCap?)` likewise (wave-22 blend stack); `applyBasemap` threads `opts.lodCap` through.
- Consumes Task 1 keys: main.ts boot reads `lodCfg = { lod: loadMapLod(s), stream: loadLodStream(s), deep: loadLodDeep(s) }` before first style build.

main.ts: `function changeMapLod(n: number) { saveMapLod(store, n); lodCfg.lod = n; rebuildBasemap(); mirrorMapRows({ mapLod: n }); }` where `rebuildBasemap()` re-runs the SAME sanctioned `applyBasemap(...)` path the date-commit uses (never `setTiles` — banned class, AGENTS); `setLodStream/setLodDeep` persist + update `lodCfg` and, on stream ON→OFF, fire one immediate warm-aim (Task 3); no rebuild needed (cap unchanged). Zooming never rebuilds: over-zoom past source maxzoom is default maplibre behavior, which is exactly the cap rendering.

**Tests:** `capSourceZoom` table (0/1/6/99 × 9/19/undefined); `satelliteSource` per choice asserts `maxzoom === capSourceZoom(natural, k)`; `cartoStyle` carries `maxzoom`; `style-validation.test.ts`: one style fixture case with `lodCap: 2` validates through `validateStyleMin`; main-level: existing basemap boot tests still pass unchanged at default (byte-identical: cap 0 must NOT add a `maxzoom` key to carto — assert `maxzoom === undefined` at cap 0 so the pre-existing zero-config shape stays pinned).

### Task 3: Warm queue (`tile.warm` frame + server-side eager fetch)

**Files:**
- Modify: `server/hub.ts` (message union + validator), `server/index.ts` (case), `server/tilecache.ts` (warm API + tally), `src/data/ws.ts` (sender), `src/main.ts` (aim + debounce), `test/tilecache.test.ts`, `test/integration.test.ts`, `test/hub.test.ts` (or the file that hosts `parseClientMessage` tests)

**Interfaces:**
- WS client→server frame: `{ type: "tile.warm", source: string, date?: string, ranges: { z: number, x0: number, x1: number, y0: number, y1: number }[] }` — hub validates: `typeof source === "string" && /^[a-z0-9-]{1,32}$/.test(source)`, optional DATE_RE date, `ranges` array length ≤ 2, each integer with `0 ≤ z ≤ 19`, `x0 ≤ x1`, `y0 ≤ y1`, `(x1−x0+1)·(y1−y0+1) ≤ 24` per range; anything else → drop frame (existing drop-silently idiom).
- `TileCache` gains `warm(source: string, date: string | undefined, ranges: WarmRange[]): Promise<{ fetched: number; cached: number; refused: number }>` — fire-and-forget callers, awaited in tests.
- `TileCacheStatus` gains `warms: { fetched: number; cached: number; refused: number; today: number }` (UTC-day rolled like the adsb budgets; hard day cap `WARM_DAY_CAP = 2000`).

server/tilecache.ts `warm()`: flatten coords (skip past `WARM_DAY_CAP` → refused), concurrency-2 sequential queue over the EXISTING `tile()` pipeline per coord (so validation/placeholder-refusal/young-TTL/store/LRU all apply unchanged), `traffic.count("in", …)` rides `tile()`'s existing call, `writtenAt`/index maintained by `tile()`. For router sources (patch-latest/patch-best) warm resolves through whatever `routeTile`/`stitchTile` serves that coord (Task 7 keeps this automatic because warm calls `tile()`). Return the tally; add it to `status()`/`statusPayload` (client has no consumer yet — pinned in integration only).

main.ts client: `sendWarmAim()` — when `lodCfg.stream === false` AND basemap is a raster choice (not openfreemap): compute viewport bounds → tile ranges for zoom levels `min(natural, ceil(viewportZoom) + 1) .. min(natural, ceil(viewportZoom) + 1 + (lodCfg.deep ? 1 : 0))`, dropping ranges over 24 tiles (drop frame, next moveend retries); send via `ws.ts` `sendTileWarm(...)` (new sender next to `sendAisTile`). Debounce: reuse the `moveend` 1 s handler pattern (main.ts L1663 block) — separate timer key, same idiom; fire once on stream-OFF toggle and on basemap/date change; NOT while `replay.rewound` or `document.hidden` (same active-gates as sat-recheck).

**Tests:** tilecache: warm fetches each coord once (stub upstream counts), second warm = `cached` not `fetched`, placeholder-class bodies refused-not-stored, day-cap refuses after `WARM_DAY_CAP`, tally in `status()`. hub validator table (bad source names / >2 ranges / >24 tiles / non-integer z all dropped; minimal frame passes). integration: frame over real WS produces warm activity observable in status (stub upstream like existing tile tests).

### Task 4: Granule index (`server/gibs-granules.ts`)

**Files:**
- Create: `server/gibs-granules.ts`, `test/gibs-granules.test.ts`, fixtures `test/fixtures/cmr/{vj109,myd09}-<date>.json`
- Modify: `server/index.ts` (construct + thread into tilecache opts; add `data/granules/` path), `test/fixtures/` (two recorded CMR payloads — record once from CMR live like the FAA fixtures, never casually re-record)

**Interfaces:**
```ts
export interface Granule { id: string; startMs: number; stopMs: number; polygon: number[] } // flat [lon,lat,…], closed ring
export type GranuleSensor = "gibs" | "gibs-aqua" | "gibs-noaa20";
export interface GranuleIndex {
  /** Disk-cached; null when nothing usable is available. Young days refresh every refreshMs. */
  day(sensor: GranuleSensor, date: string): Promise<Granule[] | null>;
  invalidate(date: string): void;           // rides /tiles/refresh of any gibs product
  stats(): { days: number; lastError: string | null };
}
export function createGranuleIndex(opts: {
  dir: string; refreshMs?: number /* 600_000 */; fetchImpl?: typeof fetch;
  traffic?: TrafficCounter; journal?: { write(source: string, raw: string): void };
  now?: () => number; log?: (m: string) => void;
}): GranuleIndex;
```

CMR query (facts pinned in `docs/superpowers/research/per-granule-gibs-feasibility.md`, §9 of discovery): `https://cmr.earthdata.nasa.gov/search/granules.umm_json?short_name=…&version=…&temporal=<date>T00:00:00Z,<date+1>T00:00:00Z&page_size=2000&sort_key[]=-start_date`. Collection map: `gibs`→`MOD09`/`6.1NRT`, `gibs-aqua`→`MYD09`/`6.1NRT`, `gibs-noaa20`→`VJ109_NRT`/`2`. Response parse (defensive — rule: any missing field skips THAT granule, never the day): `Items[].Meta.GranuleUR`, `Items[].TemporalExtent.RangeDateTime.DateTimeBegin/DateTimeEnd`, first polygon from `Items[].SpatialExtent.HorizontalSpatialDomain.Geometry.Boundaries[0].Points` else `BoundingRectangles[0]` (converted to a closed ring), skip granules without a polygon. One page ≤161 granules/day (measured) — no pagination loop; if `Meta.hits > items.length`, log + keep first page (recorded in stats).

Caching: `data/granules/<sensor>/<date>.json` = `{ at, granules }`; hit rules — day older than `FULL_RES_AGE`-style maturity (older than 36 h): immutable cache, one read, never refetch; young: refetch when `at` older than `refreshMs` (injected `now`); fetch failure → serve stale file + `lastError`; nothing on disk + fetch failed → `null` (callers fall back to today's router). `traffic.count("in", bytes)` on every CMR body; `journal?.write("cmr", text)`. `invalidate(date)` deletes that date's files for all sensors + drops in-memory entries.

**Tests** (fixture-driven, injected `fetchImpl` + clock): parses both recorded fixtures into N granules with sane `startMs` and closed rings; one-page cap + hits-mismatch log; young refetch interval; old day never refetches; fetch throw → stale file served; total failure → null; `invalidate` clears + forces refetch; traffic/journal counts pinned; malformed items skipped without failing the day.

### Task 5: Policy engine (`server/patch-stitch.ts`, pure)

**Files:**
- Create: `server/patch-stitch.ts`, `test/patch-stitch.test.ts`
- Consumes: Task 4 `Granule`/`GranuleSensor` types.

**Interfaces:**
```ts
export const HR_SENSORS: readonly GranuleSensor[] = ["gibs", "gibs-aqua"];
export const DAY_MS = 86_400_000;
export interface SensorDay { source: GranuleSensor; date: string; tier: "hr" | "lr";
  usable: boolean;                       // composite published (confirmed or probe-real)
  granules: Granule[] | null }           // null = index unavailable → composite-level candidate
export interface Paint { source: GranuleSensor; date: string; granuleId?: string; startMs: number }
export interface TilePlan {
  /** per pixel-block winner; blocks = SUBGRID × SUBGRID row-major over the tile */
  SUBGRID: 16;
  cells: (Paint | null)[];
  fallback: Paint | null;                // whole-tile stale pick (cells all null)
  stale: boolean;                        // any region came from beyond the window/day set
}
export function planTile(a: {
  view: "patch-latest" | "patch-best"; now: number;
  tile: { z: number; x: number; y: number };
  todays: SensorDay[];                   // newest window candidates (≤ rolling 24 h)
  prevDay: SensorDay[];                  // the previous calendar UTC day, same shape
  stale?: SensorDay[];                   // newest-confirmed fallback set (may be empty)
}): TilePlan;
export function pointInPolygon(lon: number, lat: number, flat: number[]): boolean;
export function tileLonLat(z: number, x: number, y: number): { west: number; east: number; north: number; south: number };
```

Policy per block center (lon/lat):
- **patch-best:** candidates = covering granules (point-in-polygon) from usable HR sensor-days with `granule.startMs` within `now − 24h`; pick max `startMs`, ties by array order (HR list order: `gibs-aqua, gibs, gibs-noaa20` — publication priority). No HR → same over LR within 24 h. None → repeat over `prevDay` (calendar day, tier order unchanged, NO 24 h cut inside prevDay). Still none → `stale` set: pick best by (tier desc, latest day) across everything, mark `stale: true`. A usable sensor-day whose `granules` is `null` (index down) counts as covering-everything with `startMs = date's 23:59 UTC` (whole composite as one candidate — graceful index failure).
- **patch-latest:** candidates = covering granules from ALL usable sensor-days (HR and LR alike, no tier preference, `now − 24h` window) → max `startMs` wins per section; no window hit → prevDay same rule → stale as above.
- Invariants pinned by tests: every cell gets either a covering candidate, the whole-composite proxy, or null→fallback (no gap constructible); a lower (tier,time) candidate NEVER wins a section a higher one covers (no downgrade-overwrite); 24 h boundary inclusive; prevDay used only when window set leaves the cell empty; `stale` only from `stale` set.
- `pointInPolygon`: ray-cast, inclusive edge via epsilon, lon/lat planar (no dateline crossing inside one tile ≤ z9: pin with a test near ±180 using tile at z4 straddling — unwrap block centers to the polygon's lon range; record the ruling in a comment).

Tests: synthetic granule grids (two HR strips overlapping mid-tile + an LR strip covering a hole), fixed `now`, asserting cell-by-cell expected winner ids; both views × window edges (24 h ±1 s) × prevDay handoff × stale path; index-null proxy; the dateline tile; 10k randomized points against a hand-checked 4×4 case (seeded PRNG, deterministic).

### Task 6: WASM image codecs (`rust/codecs` + `server/patch-codecs.ts`)

**Files:**
- Create: `rust/codecs/Cargo.toml`, `rust/codecs/src/lib.rs`, `rust/codecs/src/bin/gen_fixtures.rs`, `server/patch-codecs.ts`, `test/patch-codecs.test.ts`, fixtures `test/fixtures/codecs/{small.jpg,small.png}` (generated, committed, ≤ 5 kB each)
- Modify: `scripts/build-wasm.sh` (third build + `cp` to `server/patch_codecs.wasm`), `package.json` (script text only if it enumerates — keep `build:wasm` name), `.gitignore` if wasm patterns need it (they do not — artifacts are committed).

Rust crate (first NON-zero-dep kernel — spec ruling allows pure-Rust crates): `[dependencies] image = { version = "10", default-features = false, features = ["jpeg", "png"] }`; same `[profile.release]` block as the siblings (`opt-level=3, lto=true, panic="abort", strip=true`); `crate-type=["cdylib","bin"]` so `gen_fixtures` builds natively only (gate the bin `[[bin]] required-features` — simplest: keep the bin out of the wasm target by building it with `cargo run --manifest-path` on host arch; wasm32 build ignores it when `crate-type` list is passed via `--target` — if cargo complains, split gen_fixtures to `rust/codecs-tools/` separate crate; task note).

ABI (exported, wasm32, single linear memory, bump allocator with explicit reset — airframes convention, no dlmalloc):
```
reset()                    // rewind arena
dec(ptr,len) -> out        // 0 on failure; out u32: [w,h][RGBA w*h*4]
dec_len() -> u32           // byte length of last out block
enc(ptr_rgba,len,w,h,q)    // q 1..100 -> out (0 on failure)
enc_len() -> u32
```
Node loader `server/patch-codecs.ts`: `loadPatchCodecs(wasmPath?: string): PatchCodecs | null` — `fs.readFileSync(new URL("./patch_codecs.wasm", import.meta.url))` default, `WebAssembly.Instance` sync, export validation like `bindAirframesKernel` (missing export → `null` + one `console.warn`); `decode(body: Uint8Array): { w: number; h: number; rgba: Uint8Array } | null` (sniff magic bytes `FF D8` jpg / `89 50 4E 47` png, anything else null); `encodeRgba(img, q): Uint8Array | null`. Every method catches → null (callers degrade). No parity JS reference exists for JPEG (no npm rule) — the degrade path IS the fallback (Task 7 mirrors whole tiles when codecs are null); test the contract, not pixels: fixtures decode to expected dims with nonzero variance; encode(decode(x)) decodes to dims-equal, mean |Δ| < 6 per channel; `reset()` between calls; garbage bodies → null; throwing instance (truncated bytes) → whole loader null + one warn (spy).

### Task 7: Stitching compositor in the tile cache

**Files:**
- Modify: `server/tilecache.ts` (stitch path replacing `routeTile` for patch sources when live), `test/tilecache-patch.test.ts` (extend), plus `test/patch-stitch-e2e.test.ts` (new)
- Consumes: Task 4 `GranuleIndex`, Task 5 `planTile`, Task 6 `PatchCodecs`.

`TileCacheOpts` gains `patch?: { index: GranuleIndex; codecs: () => PatchCodecs | null; quality?: number /* 80 */ }`. `tile()`'s router branch becomes `if (src.router) return patch ? stitchTile(...) : routeTile(...)`. `stitchTile(view, z, x, y)`:
1. Build `todays` from the gibs products (usable = `confirmed.has` or (young and not refused today and today-probe cached real — reuse existing `refLog`/`confirmed` truth; NO new network truth) + `index.day(sensor, date)` for today and previous day; `stale` set from `confirmed` pairs walking back ≤ 7 d.
2. `plan = planTile(...)`. If `plan.cells.every(c => same (source,date)) && !plan.stale` → **mirror**: `tile(source, date, z, x, y)` and store those bytes under the patch id (exactly today's `routeTile` win path — byte-identical to current patch-latest behavior for uniform tiles; pinned).
3. Else fetch each distinct underlying via `tile(...)` (cache path, all existing guardrails), `codecs().decode` each body → RGBA; for each distinct Paint region compute the winning granule polygon ∩ tile bounds (Sutherland–Hodgman clip — new pure helper `clipPolygon` in `patch-stitch.ts`, tested); scanline-fill a 256×256 region mask; composite RGBA over by regions (whole composite candidate = full mask). Encode q80, store under patch id, `traffic` already counted on the underlying fetches.
4. Sidecar: write `patchmap` JSON beside the tile (`<id>.patch.json` under the same dated/static dir): `{ v: 1, tile: [z,x,y], stale, cells: [{ source, date, granuleId, startMs } per region index ], polys: [ [x0,y0,…] normalized tile-local ], cellOf: [regionIdx | -1 per 16×16 cell] }` — small (few hundred bytes), `Cache-Control: public, max-age=86400` (or no-cache when young, mirroring the tile's rule).
5. Codecs null OR any decode null → fall through to `routeTile` (today's behavior; `routes.codecFail++` in `status().routes`, extended to `{ attempts, hits, misses, stitched, mirrored, codecFail }`).
6. New route `registerTileRoutes`: `GET /tiles/patchmap/:view/:z/:x/:yfile` → sidecar bytes (same validation shape as tile route; 404 when absent).
7. `status().patch = { staleDate: string | null }` — set when a stitch used the `stale` set or plan.stale, cleared when the newest day's stitch is fresh; simple last-value, documented.

Tests (extend `tilecache-patch.test.ts` stub style + new e2e file): uniform-tile mirror byte-identical to pre-wave routeTile result; two-strip tile stitches (assert output > 2048 B, `status().routes.stitched === 1`, sidecar written + routed with correct regions); LR fills HR gap fixture; stale path labels; codecs-null → mirror-route + codecFail tally; granules all null (index down) → uniform whole-composite picks still stitch/mirror; placeholder bodies never stored as regions.

### Task 8: Stale label + re-check cadence wiring

**Files:**
- Modify: `server/index.ts` (`statusPayload` → `tiles.patch`), `src/data/ws.ts` (status type), `src/ui/settings.ts` + `src/ui/quicksettings.ts` (date-row note for patch views), `src/main.ts` (patch views now count as satellite-active for `sat-recheck`: `active: () => isSatelliteChoice(basemapChoice) && …`), `test/settings-modal.test.ts`, `test/integration.test.ts`

Behavior: when the effective basemap is a patchwork view and the status frame carries `tiles.patch.staleDate`, the satellite DATE row's note reads `stale — <date>` (new exported label `PATCH_STALE_NOTE(date)` in settings.ts, quicksettings imports); absent/null → no note. `sat-recheck` gate widens from `basemapChoice === "gibs"` to `isSatelliteChoice(basemapChoice)` so patch views revalidate on the existing 10-min cadence (interval control itself is W27-C). Date row visibility gating for patch views: the row already renders for gibs choices only — extend its enable-gate to `isSatelliteChoice` but the date INPUT stays disabled for patch views (the server picks the day; label only — comment says so).

Tests: settings row note on/off from `setStats` frames with/without `patch.staleDate` (and legacy frames without `tiles` — `??`-guarded); integration: status frame carries `patch` field; main: sat-recheck active for `patch-latest` (exported seam or spy on `createSatRecheck` opts as existing tests do).

### Task 9: Browser case + docs sweep

**Files:**
- Create: `scripts/browser-verify/cases/patchwork.ts`, `scripts/browser-verify/pages/patchwork.page.ts`
- Modify: `scripts/browser-verify/run.ts` (`CASES` += patchwork, `{ ...patchwork, timeoutMs: 240_000 }`), `AGENTS.md`

Case (env-gated like satellite: Node-side CMR/GIBS reachability probe first, SKIP-all with a clear reason when unreachable): for `patch-best` and `patch-latest` pick 3 z2/z4 tiles via the local proxy; assert every tile 200 + `> 2048 B`; assert the patchmap sidecar for each: `v:1`, ≥ 1 region, every cell maps to a region, `stale` flag legal, region times within their claimed date; assert no cell empty when `stale` false; page module boots a globe style over the patch source and asserts `opaqueFrac ≥ 0.95` per tile box (satellite.page pattern). Docs sweep in `AGENTS.md`: patchwork section rewrite (policy engine, granule index, codecs, warm queue, sidecar route, new keys `radar.mapLod`/`radar.mapLodStreaming`/`radar.mapLodDeepWarm`, status `warms`/`patch`/extended `routes`, new WS frame `tile.warm`, CMR+granule traffic edges); Commands table note that satellite/patchwork cases are environment-gated.

Then the FINAL gate sequence + `npm run verify:browser air3d app sizeorder patchwork` (patchwork may SKIP on this network — record which). Commit docs+case; then final whole-branch review (fresh reviewer child) before merge; user eyeball gate: slider behavior on Esri/GIBS, eager-warm cache warmth (second zoom-in lands instantly offline), patch views gap-free with visible strip seams at sensor boundaries, patchmap sanity at `http://localhost:2001/tiles/patchmap/patch-best/2/1/1.json`.

---

## Sequencing & dependencies

1 → 2 → 3 (A lands; shippable) → 4 → 5 → 6 → 7 → 8 → 9 (B lands; shippable). Tasks 4–6 are independent of 1–3 and of each other (pure server-side); 7 consumes 4+5+6. W27-C (high-bandwidth granule imagery + quality select + re-check slider) and W27-D (hover/tap patch legend) get their own plans after B merges, per spec.

## Risks & notes

- CMR/GIBS reachability: dev network currently blocks GIBS (CMR answered). Tasks 4–7 are stub-fixture-tested (offline gates); live verification rides the environment-gated browser case — same discipline as the satellite saga.
- Stitch cost per cold tile: ≤ 4 underlying tile reads (distinct sensor-days per tile is bounded by strips crossing it) + 2 decode + 1 encode of 256² — WASM, sub-50 ms expected; warm queue reuses the identical path so eager mode hides it too.
- Mask fidelity: per-pixel scanline masks of clipped granule polygons — seams land on real swath geometry, not the 16×16 planning grid (grid chooses winners; polygons paint edges).
- The `staleDate` status is deliberately coarse (last stitch's truth) — the label is informational; hover legend (D) carries per-region truth.
