# Patchwork stitching & basemap LOD — roadmap (2026-12-21)

Captures the user's wave-27 brief (verbatim requirements from the 2026-12-21
eyeball session) plus forward-compatibility constraints for the patch-hover
feature. This is a ROADMAP, not an approved design: the stitching wave opens
with its own spec conversation, and its first tasks must verify the data
feasibility assumptions in §3. Current shipped behavior: `patch-latest` /
`patch-best` router sources (spec 2026-12-13) pick ONE (feed, date) per tile —
whole-tile switching, which is exactly what this roadmap retires.

## 1. Stitch policy (user requirements)

Two patchwork views exist and BOTH must end gap-free:

- **patch-best (highest resolution first — the default posture of every
  patchwork view: "each view should default to displaying the highest
  resolution versions of the map(s)"):** per region,
  1. today's highest-resolution (HR — currently the MODIS family) scan;
  2. gaps of (1) filled with the most recent SAME-calendar-day HR feeds that
     cover the blank spots (e.g. Aqua when Terra has an unscanned swath);
  3. remaining gaps filled with the lower-resolution (LR — currently VIIRS
     NOAA20) feeds;
  4. remaining gaps filled from the PREVIOUS day only — never earlier;
  5. repeat 1–4 (HR-first within the day) for that previous day.
- **patch-latest (newest verified scan wins everywhere):** every section of
  the map is filled by the MOST RECENT scan covering it, regardless of feed —
  a newer MODIS strip beats NOAA for its area, a newer NOAA strip beats MODIS
  for its area. Recency is the only order.

Invariants (both views):
- **No gaps** — every addressable tile region resolves to real imagery or the
  documented refusal path (all feeds placeholder/missing).
- **No downgrade-overwrite** — no part of a more-preferred scan is ever
  overridden by a less-preferred scan. Formally: per region, candidate scans
  sort by (preference class, scan timestamp desc) and the FIRST scan covering
  the region paints it; preference class per view = (feed resolution tier) for
  patch-best, (nothing — timestamp only) for patch-latest.
- Cutting and stitching must be robust on EVERY feed fetch (partial
  publishes, late granules, placeholder refusals, product ingest gaps).

## 2. Per-section (per-scan-strip) timestamps — the hard prerequisite

Today the app only knows (product, UTC-day): GIBS daily composites carry no
time dimension in the tile URL, and the placeholder/probe machinery
(validated 2026-12-04..09) reasons per whole day. The policy above needs
**per-strip geometry + acquisition time** so "the newest strip over this
pixel" is answerable per tile.

Design direction (to VERIFY, not assume, in the spec wave):

- NASA's CMR (`cmr.earthdata.nasa.gov`) indexes the per-granule source
  imagery behind the GIBS composites: each granule = one orbit strip with a
  time range and a spatial coverage polygon; GIBS itself also publishes
  per-granule true-color layers (single-granule products, e.g. the
  Bands321 family) in the same WMTS grid. First task of the wave: live-probe
  (a) CMR granule metadata availability/latency/cadence for
  MODIS_Terra/Aqua/VIIRS_NOAA20 true color, (b) whether per-granule imagery
  is served at the zooms we render (composites stop at z9; per-granule layers
  may cap lower — stitching at z≤5–7 may be the honest envelope), (c) the
  request/traffic cost against spec R10 (all fetches stay server-side,
  journaled, cached; the browser still never talks to NASA).
- If per-granule imagery proves too coarse/expensive, the fallback within
  the same policy: keep composite tiles and stitch AT THE EDGE (composite of
  today where feed A scanned, composite-B strip where B scanned and A didn't)
  using granule METADATA only for the coverage/recency decision — less
  precise than per-pixel newest but honors "no downgrade-overwrite" at
  strip resolution. The spec must decide explicitly which envelope ships.

Server shape: the patch router (`server/tilecache.ts` patch-latest/patch-best
candidates) becomes a **compositor**: given (z,x,y,view), consult a granule
index (time + coverage, refreshed on a schedule, cached like everything
else), select per-region source scans, fetch/composite the rasters
(JPEG decode, mask by coverage polygon, paint in preference order), store the
result under the patch key — and record **provenance** (which scan painted
which part) alongside it. The 6-candidate fetch cap becomes a per-region
coverage walk with its own budget.

## 3. Patch hover/tap reveal (future UI — requirements + constraints)

User's stated future feature: hovering (or tapping) a patch in a patchwork
view plays a small rising animation, outlines that patch in a distinct
color, other patches reveal their own feed colors (same feed ⇒ same color),
and a small legend appears beside it naming feed source + scan time.

Requirements on the seam, which TODAY's architecture must not foreclose:

- **Per-region provenance must be queryable**: for tile (z,x,y) under view
  V, answer "which (feed, scan, time) painted each patch". The compositor
  (§2) must therefore WRITE a provenance sidecar at stitch time (the router
  already knows its candidate walk — persist the winner map, e.g.
  `GET /tiles/patchmap/<view>/<z>/<x>/<y>` JSON), not merely mirror bytes.
- **Stable patch identity**: each painted region needs a stable id
  (granule id, or (feed, date, strip-index)) so hover highlights one patch,
  not a tile grid artifact.
- **The map must show provenance as an overlay, not a re-style**: hover
  reveals patch boundaries + colors — implementable as a client vector layer
  fed by the provenance sidecar (same pattern as `ais-tile-outline` /
  `hotzone-fill`), so no maplibre change is needed. Do NOT bake source colors
  into the raster.
- **Interaction today is coarse** (whole-tile at best): keep the patch
  polygon geometry in the sidecar (client never re-derives from pixels);
  touch = same reveal, dismissed by tap-elsewhere.

If §2 ships the compositor as described, this UI is additive. The thing that
WOULD make it hard is today's one-tile-one-source assumption — retiring it is
the point of §2, so the two must be designed together.

## 4. Map detail-level (LOD) slider — settings feature

Requirement: a slider (quick settings AND Settings modal, same shared-row
pattern as icon size) that controls **how many detail stages the basemap
renders across** — effectively how early (zoomed-out) the map switches to a
lower-resolution stage. Defaults = today's behavior. Minimum setting = zero
LOD: always render the highest-resolution stage available for the source,
overzooming when the viewport exceeds the source's published max zoom.

Implementation shape (small, but pin these in the spec): per-basemap-source
effective maxzoom/minscale (maplibre `raster-maxzoom`, source `maxzoom`, or
the tile-zoom selection in the proxy for our `/tiles` sources); the slider
writes one stored key (e.g. `radar.mapLod`, never-throw, sanitize-not-clamp,
one writer in main — house rules); every basemap (carto, openfreemap, gibs
products, esri, usgs, cloudless, both patchwork modes) must honor it, and the
satellite sources' z≤9 caps mean "highest resolution" = highest AVAILABLE,
overzoomed — never a 404 walk. Cost note for the spec: zero-LOD raises
per-tile pixel counts (overzoomed high-z tiles fetched at low zoom) — cache
caps and traffic counters already exist; the slider needs the same honest
traffic story as everything else.

## 5. Sequencing

1. **Wave 27-A (spec + feasibility):** §3 probes (CMR + per-granule GIBS,
   live, recorded); decide the stitching envelope; full spec + plan; audit
   `tilecache.ts`/`tilewatch`/sat-probe seams against §3's constraints.
2. **Wave 27-B (stitcher):** granule index + compositor + provenance
   sidecar; patch-latest (pure-recency) lands first (simplest order),
   patch-best (tier policy) next; `verify:browser satellite*` re-run bar +
   new stitcher-specific checks (gap-free invariant, no-downgrade property,
   provenance round-trip).
3. **Wave 27-C (UI):** hover/tap patch reveal + legend; LOD slider ships
   independently (no dependency on A/B — it can land first if the user
   wants it sooner).
