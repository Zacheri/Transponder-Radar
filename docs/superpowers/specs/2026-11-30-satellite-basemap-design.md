# Wave 14 — satellite basemaps (GIBS true color + Sentinel cloudless)

Spec: 2026-11-30. Research: `ML_Docs/research/satellite-imagery.md` (primary-source
probes, 2026-11-30). Honest framing: free satellite imagery is *recent*, never live —
GIBS true color lags ≤3.5 h and is dated by URL; Sentinel cloudless is an annual
mosaic. GOES 10-min cloud overlay is explicitly deferred (v2 fun).

## §A — Source-namespaced tile cache (server)

`server/tilecache.ts` generalizes from one upstream to a registry:

- `createTileCache({ dir, sources: Record<string, TileSource>, ... })` where
  `TileSource = { url: (z, x, y, date?) => string; ext: "png" | "jpg"; maxzoom: number;
  cacheDates?: boolean; key?: string }`.
- Route `GET /tiles/:source/:date?/:z/:x/:y.png` (`.jpg` for lossy sources —
  content-type from the source, not sniffed); `carto` keeps answering the legacy
  undated path `/tiles/:z/:x/:y.png` (mapped to source `carto`).
- On-disk layout `data/tiles/<source>/<YYYY-MM-DD|static>/<z>/<x>/<y>.<ext>`;
  **legacy migration: none** — the scan already walks the tree; pre-existing flat
  files (`<z>/<x>/<y>.png`) are adopted into the index as source `carto`, static.
- Validation same order (shape → source-known → key → cache → upstream) plus date
  param strict `YYYY-MM-DD` when `cacheDates`, rejected otherwise. GIBS maxzoom 9
  is enforced server-side (404 above, like a missing tile) and client-side via
  source `maxzoom` so maplibre over-scales instead of requesting 404s.
- `status().bytes/files` unchanged in meaning (all sources); probe route per source:
  `/tiles/probe` stays carto (existing contract), new `/tiles/probe/:source`
  answers 200 when one today/sample tile fetch returns non-placeholder bytes —
  keyless sources (gibs, eox) probe trivially and are never in the sticky-basemap
  definitive/fallback matrix (they're opt-in choices, never the auto default).

## §B — Sources

- `gibs` — NASA GIBS WMTS, `MODIS_Terra_CorrectedReflectance_TrueColor`,
  GoogleMapsCompatible_Level9 (EPSG:3857, 256 px, **z≤9**), URL carries the date
  (`.../default/<DATE>/GoogleMapsCompatible_Level9/<z>/<y>/<x>.jpg` — exact
  template per research doc; row/col order matters), `cacheDates: true`, ext jpg,
  attribution `NASA GIBS`. Client date comes from a new setting (below); server
  never defaults it — a dated request without a date is a 400.
- `cloudless` — EOX Sentinel-2 Cloudless **2025** mosaic
  (`https://s2maps-tiles.eu/wmts/1.0.0/...` template per research doc, z≤14, jpg,
  static path), attribution `Sentinel-2 cloudless © EOX` (CC BY-NC-SA 4.0 — fine,
  this app is non-commercial; keep the string intact).
- Upstream failure semantics identical to carto (502, no poison-caching, unique
  tmp, traffic counts). No new secrets; both sources keyless.

## §C — Client basemap choices (settings + projection-cfg idiom)

- `radar.basemap` grows to `"carto" | "openfreemap" | "gibs" | "cloudless"`.
  The **sticky auto-pick matrix is unchanged** (carto default; definitive
  placeholder → openfreemap persisted; network failure replays) — `gibs`/`cloudless`
  are only reachable by explicit user choice and persist like any explicit choice;
  on any network failure they replay (they're keyless/CDN-broad; cache renders).
- New **Map display** group in settings: basemap select (4 options — the drawer's
  only select joins the stand-down idiom), **Satellite date** (commit-on-enter
  `type=date` + today/←/→ buttons; stored `radar.satelliteDate`, invalid → today;
  only enabled while basemap is gibs), **Satellite blend** slider 0–100 %
  (`radar.satelliteBlend`, default 100 = full satellite). Blend < 100 stacks the
  satellite raster above a carto base at that opacity (dark map underneath keeps
  labels/contrast context and hides night-side black); blend 100 = pure satellite.
- `map.setPaintProperty(satelliteLayerId, "raster-opacity", ...)` — switching
  basemap adds/removes raster sources like carto does today; style-validation
  coverage for the new source/layer shapes. Attribution per active source via
  maplibre AttributionControl (NASA GIBS / EOX strings ship in the control).

### Erratum — fix wave 2026-12-01 (shipped deltas to §C/§F)

- **Bottom-anchor rule**: re-inserted basemap layers anchor at the bottom of
  the overlay chain — first present of `flight-trail` / `hotzone-fill` /
  `ais-tile-outline` / `region-fill`, falling back to `craft-icons` on an
  early (pre-overlay) swap. Anchoring at `craft-icons` landed the new raster
  above every overlay, since all overlays are themselves inserted before
  `craft-icons` (maplibre inserts directly below the beforeId anchor). The
  blend-stack carto base uses the same bottom anchor and stays below the
  satellite layer.
- **Effective-blend clamp**: the apply path uses `cartoAvailable ? blend :
  100` — a stored blend < 100 can never ghost a satellite raster over the
  non-carto base the way a locked drawer readout would lie about (§F4).
- **UTC-date today/max**: satellite "today" is the UTC calendar day (GIBS
  addresses tiles by UTC date); the date input carries `max` = today and the
  day arrows clamp at it.
- **Openfreemap reload on either side**: if *from* or *to* is `openfreemap`,
  the change persists + `location.reload()` — its vector base is not a layer
  applyBasemap can strip, so switching away used to linger under the new
  basemap. The blend slider renders live only on satellite modes (drawer
  honesty, like the date row).

## §D — Timeline interaction (deliberately NOT coupled)

The satellite date is a *setting*, not the craft timeline: scrubbing replay of
traffic must not silently re-fetch a whole year of tiles. We stick with the date
control + arrows (a "sync to timeline cursor" toggle is a one-liner follow-up if
the user asks after seeing it).

## §E — Testing

- Server: route matrix per source (dated/undated, unknown source 404, bad date 400,
  gibs z10 404), legacy flat-file adoption in the scan, probe/:source, cache isolation
  across sources/dates (same z/x/y three ways = three files).
- Client: basemap-cfg new values + migration of old stored values, blend → opacity
  setter, date commit-on-enter reuse, select wiring (gibs adds source + date enabled),
  attribution text.
- Gate per task: tests → typecheck → build.

## §F — Rulings

1. GIBS layer = MODIS-Terra (longest NRT ingest; SNPP flagged unreliable in probes —
   switching the layer name is the only knob, so revisit later).
2. No timeline coupling in v1 (§D) — tile-blast risk; revisit with user feedback.
3. Legacy cache files adopted, not migrated — zero-risk, index-level alias.
4. Blend stack uses carto beneath (not openfreemap) for cache affinity with the
   default basemap; if carto is disabled (no key), blend forces 100 and the slider
   disables honestly.
5. GOES cloud overlay → v2 backlog (spec'd as future in the research doc).

Fix wave 2026-12-01 (details in the §C erratum block):

6. Bottom-anchor rule for basemap swaps: overlays must survive an in-session
   basemap change (see the §C erratum).
7. Blend is effectively 100 whenever carto is unavailable, at every apply
   seam — ruling 4's "forces 100" now holds for the stored value too.
8. Satellite today/max are UTC.
9. openfreemap reloads on either side of a change (was: switching to it only).
