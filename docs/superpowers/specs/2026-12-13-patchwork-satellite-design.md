# Patchwork satellite basemaps — design (wave 24)

## Problem

Each satellite feed has gaps that differ per (product, date, region): GIBS
products regress or 404 per instrument; Esri/USGS/cloudless cover different
zoom ranges and geographies and each has offline/missing tiles. Users see
holes. Goal: two new basemap choices that patch the globe automatically from
the feeds we already proxy (`server/tilecache.ts` source registry).

## Modes (user rulings, 2026-12-13)

- **`patchwork-latest`** — newest *verified* imagery. Per tile, the freshest
  (product, date) that is CONFIRMED REAL for that tile, walking: today →
  yesterday → … over `SAT_PRODUCT_ORDER` (aqua, noaa20, terra). Only
  GIBS-family sources qualify (only they carry a verified publication
  date — Esri's composite age is unknowable; using it here would lie about
  freshness). Naturally degrades to whatever day passes verification.
- **`patchwork-best`** — highest resolution per tile, any feed. Per-tile
  priority (first source that serves a real tile at that z/x/y wins):
  1. `esri` (street level ~2 m, global mosaic)
  2. `usgs` (30 cm, US-only — upstream 404 outside US = cheap miss)
  3. `cloudless` (10 m mosaic, z≤14)
  4. `gibs*` latest confirmed day (fallback — fills the dark/ocean holes
     Esri's cloud-free mosaic never will not have, and everything outside
     Esri's coverage)
- Seams: **natural** (no feathering). Different sensors differ in color;
  that is honest and per user ruling.

## Architecture ruling

Patchwork is a **server-side router**, not a client hack: a new source
namespace `patch-latest` / `patch-best` registered in the tile source
registry, whose fetch is "try the route list in order until one answers a
real body; store the winner under the patch key". Consequences:

- One request per tile from the client (no client-side probe storms); the
  client's date/product pickers stay untouched.
- The disk cache stays the single cache (patch keys are just another source
  directory); LRU, caps, placeholder refusal, confirm sentinels all apply
  unchanged.
- A patch tile's bytes are the winner's bytes verbatim; provenance lives in
  a sidecar (`<dir>/<z>/<x>/<y>.src`, one line: route id + date when dated)
  — used by the status/debug surface and the attribution readout, never by
  the renderer.

### Server (`server/tilecache.ts`)

- `TileSource` gains nothing; the router composes EXISTING sources. New
  optional source field `router: (keyCtx) => Promise<UpstreamHit|null>` —
  the tile() pipeline gains one branch: `source.router ? await route(...) :
  existing path`. Router candidates each run the existing fetch+validation
  (placeholder rules included: a placeholder body is a MISS for routing,
  not a store), first real body wins and is stored under the patch key.
- `patch-best` candidate order is Z-DEPENDENT: esri/usgs at z ≤ their max,
  cloudless ≤ 14, gibs dated at z ≤ 9 — a z3 tile asks esri first (its z3
  exists), etc. Misses are cached NEGATIVE briefly? No: misses are not
  cached (same as today's 502 path); the sidecar only records successes.
  Cost control: a route attempt costs ≤1 upstream fetch per candidate, and
  only on patch-key cache misses (disk hits never route).
- `patch-latest` candidate list is DATE-WALK based: for d in today..-7, for
  p in aqua,noaa20,terra → candidate `gibs-p/d/...`. To avoid a probe storm
  per tile: consult the EXISTING per-(product,date) verdict cache
  (in-memory confirmedDates + the .confirmed sentinels) — a confirmed
  (p,d) heads the list; a (p,d) known missing/black (server-probed this
  day) is skipped for the whole day (same in-memory refusal map
  placeholdersRefused uses); unknown pairs try live and learn.
- Route budget per tile: stop at first success; hard cap 6 candidate
  fetches per tile (then 502 as usual). All attempts counted in
  `status().tiles.routes` (`{attempts, hits, misses}`).

### Client

- `radar.basemap` ∈ … | `patch-latest` | `patch-best`. Both join
  `SATELLITE_CHOICES` (blend labels + probe short-circuit apply; the date
  row is GIBS-only per existing rule — patch-latest shows no date row and
  its date/product controls stay disabled with a "chooses automatically"
  hint; patch-best likewise).
- Style: raster template `/tiles/patch-<mode>/{z}/{x}/{y}.jpg` — dated
  routes are server-internal, so the client template is undated (like
  esri/usgs), z ≤ 19, raster-fade-duration 0 (the crash-class guard,
  applies to all satellite styles).
- Attribution: "Patchwork — Imagery © Esri, Maxar, Earthstar Geographics;
  NASA GIBS; USGS; EOX Sentinel-2 (CC BY-NC-SA)" — honest union while the
  per-tile provenance sidecar remains debug-only.
- Quick-settings + Settings modal pickers gain the two options; the
  blend/product/date gating reuses `isSatelliteChoice` (they join the
  family set).
- The satellite watchdog/recheck: patch modes CANNOT rot the way a single
  GIBS date can (they re-route per uncached tile; confirmed tiles are
  permanent by design) — patch tiles deliberately behave like matured
  days: a patch tile once stored serves forever (its routing was verified
  at store time). The young-day recheck and error watchdog stay GIBS-only;
  patch modes are their own self-heal (a broken patch tile is only ever
  re-served because we chose it once — acceptable per the same data-savings
  ruling that confirmed dates brought).

### Probe/health surface

- `GET /tiles/probe` gains nothing; the existing two-tile byte-compare is
  per-source. Patch sources never need keys → always "real" once routing
  works; a route-exhausted boot falls back like any 502 field would —
  acceptable: at least one candidate is near-universally real.

## Out of scope

- True blend modes (v6 wave). Client-side per-tile routing. Provenance UI
  (sidecar exists for a future "what am I looking at?" popup). Archiving
  patch imagery (it IS the cache).

## Tests

- router unit: candidate order per z, placeholder=miss, cap 6, sidecar
  written only on success, LRU/cap untouched, dated misses (404) advance
  the walk, patch keys never collide with source keys.
- patch-latest date walk: confirmed pair tried first; refused pairs skipped;
  all-refused → 502.
- client: choices join family set (blend gating, probe short-circuit),
  pickers disabled-hinted, styles raster-fade 0.
- live sanity (manual, this session): curl /tiles/patch-best/… over NYC
  (esri wins), mid-Pacific (gibs wins), London (esri), US z12 (usgs
  eligible — pinned order decides: esri first by ruling "resolution
  per tile: esri/usgs are comparable over US; keep esri first for
  consistency, usgs as its redundancy"), and /tiles/patch-latest over the
  dark-east-coast day (NOAA20 fills while Aqua dark).
