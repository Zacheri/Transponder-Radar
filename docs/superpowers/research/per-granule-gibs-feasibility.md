# Per-granule (per-orbit-strip) satellite true-color behind GIBS — feasibility facts

Measured **2026-12-21 ≈ 19:05–19:55 UTC** from this network (GIBS and CMR both
reachable on the first probe — the 2026-12-17/19 unreachability did not recur;
no retries needed). Every claim below is a recorded request unless marked
**UNVERIFIED**. This is a research record, not a design doc.

Key endpoints (verified working):

- `https://gibs.earthdata.nasa.gov/wmts/epsg{4326,3857}/best/1.0.0/WMTSCapabilities.xml`
  → 200, 5,950,432 B / 6,475,327 B, 1337 layers each. The `…/default/1.0.0/…`
  spelling 404s (the `best` path segment is required for capabilities).
- `https://gibs.earthdata.nasa.gov/wmts/epsg{4326,3857}/best/1.0.0/{layer}/default/{TileMatrixSet}/{BBox}/{TimeRange}.xml`
  — DescribeDomains (per-layer full time list).
- `https://cmr.earthdata.nasa.gov/search/{collections,granules}.umm_json` — CMR.

---

## A. CMR granule metadata

### A0. Collection identity — the GIBS layer names are NOT CMR collections

`collections.umm_json?short_name=MODIS_Terra_CorrectedReflectance_TrueColor`
(and the Aqua/NOAA20/`*_Granule` spellings): `{"hits": 0}` — no CMR collection
carries a GIBS layer name. GIBS renders these from **source science products**
(the catalog page links them; recorded:
<https://nasa-gibs.github.io/gibs-api-docs/available-visualizations/>).
The per-granule metadata that matches the GIBS imagery is in the L2 swath
surface-reflectance collections (all verified via
`collections.umm_json?short_name=…&page_size=3`):

| GIBS layer | source granule collection (CMR ShortName / Version) | notes |
|---|---|---|
| `VIIRS_NOAA20_CorrectedReflectance_TrueColor(_Granule)` | **VJ109_NRT / 2** (NRT, LANCEMODIS provider) and VJ109 / 2 (STD) | VIIRS/JPSS1 Atm-Corr Surface Reflectance 6-Min L2 Swath 375m/750m |
| `MODIS_Aqua_CorrectedReflectance_TrueColor` | **MYD09 / 6.1NRT** (NRT) and MYD09 / 6.1 (STD) | 5-Min L2 Swath 250m/500m/1km |
| `MODIS_Terra_CorrectedReflectance_TrueColor` | MOD09 / 6.1NRT — **0 granules total**; MOD09 / 6.1 (STD) — last granule **2026-12-01T13:30Z** | Terra ingest dead in both paths as of the measurement (cause UNVERIFIED) |
| `VIIRS_SNPP_…` (both layers) | VNP09 / 2 — last granule **2026-11-02T13:54Z** | SNPP→GIBS pipeline stopped ~Nov 2 (matches the GIBS layer's frozen Default) |

Granule search takes `version` (not `version_id`):
`granules.umm_json?...&version_id=2` → `{"errors":["Parameter [version_id] was not recognized."]}`.

### A1. Temporal + spatial filtering — yes

All on `granules.umm_json`, combined in one request (measured, VJ109_NRT v2,
2026-12-20 UTC day):

- temporal only `temporal=2026-12-20T00:00:00Z,2026-12-21T00:00:00Z` → **hits=146**
- + `bounding_box=-40,-20,20,60` (W,S,E,N) → **hits=19**
- + `polygon=-40,-20,20,-20,20,60,-40,60,-40,-20` (flat lon,lat list) → **hits=20**

### A2. Per-granule time + coverage geometry — yes (sample verbatim, trimmed)

`granules.umm_json?short_name=VJ109_NRT&version=2&sort_key[]=-start_date&page_size=1`
(retrieved 19:22Z):

```json
{ "meta": { "concept-id": "G4469855440-LANCEMODIS",
            "revision-date": "2026-12-21T18:53:25.692Z" },
  "umm": { "TemporalExtent": { "RangeDateTime": {
             "BeginningDateTime": "2026-12-21T15:30:00.000Z",
             "EndingDateTime":   "2026-12-21T15:36:00.000Z" } },
    "SpatialExtent": { "HorizontalSpatialDomain": { "Geometry": { "GPolygons": [
      { "Boundary": { "Points": [
          {"Longitude": -67.523903, "Latitude": 54.224751},
          {"Longitude": -16.402828, "Latitude": 61.877838},
          {"Longitude":   7.023231, "Latitude": 81.591217},
          {"Longitude": -103.944923,"Latitude": 66.67112},
          {"Longitude": -67.523903, "Latitude": 54.224751} ]}} ]}}},
    "DataGranule": { "Identifiers": [ { "Identifier":
        "VJ109_NRT.A2026355.1530.002.2026355185044.hdf" } ],
      "ProductionDateTime": "2026-12-21T18:50:44.000Z",
      "ArchiveAndDistributionInformation": [ { "SizeInBytes": 34049852 } ] },
    "ProviderDates": [ { "Date": "2026-12-21T18:53:21.730Z", "Type": "Insert" },
                       { "Date": "2026-12-28T18:53:20.550Z", "Type": "Delete" } ] } }
```

- Acquisition **range** (6-min granule): ✓. Coverage geometry: ✓ — a closed
  **5-point GPolygon** (4 swath corners + repeat), i.e. a planar quadrilateral
  in lon/lat, NOT the true curved swath edge (fine at z3–z7, coarse up close).
- The producer granule id's `A2026355.1530` = UTC day + **start HHMM** — the
  same clock the GIBS granule-layer TIME uses (verified in B2).
- MYD09 6.1NRT latest (`sort_key[]=-start_date`, 19:47Z):
  `MYD09.A2026355.1755.061…NRT.hdf`, `2026-12-21T17:55 .. 18:00Z`, 5-pt GPolygon,
  revision-date `2026-12-21T19:12:29Z`.
- Granules are deleted from the NRT collections (`ProviderDates Type=Delete`,
  7 days out in the sample) — both NRT windows measured as **≈7-day rolling**
  (VJ109_NRT 1,022 total / 146 per day = 7.0; MYD09 NRT 1,135 / 161 = 7.0).
  Historical granules live in the STD collections (MOD09 v6.1: 1,526,421
  granules; VJ109 STD 3 granules on 12-20 vs 146 NRT — backfill is days late).

### A3. Counts/day and latency into CMR (measured, day = 2026-12-20 UTC)

| collection | granules that day | order |
|---|---|---|
| VJ109_NRT 2 | 146 | ~150/day (6-min granules; polar-only coverage gaps) |
| MYD09 6.1NRT | 161 | ~160/day (5-min granules) |
| VJ109 2 (STD) | 3 | backfill, ~days late |
| MYD09 6.1 / MOD09 6.1 (STD) | 0 | STD lags ≥ 1 day (MOD09 stopped 12-01) |

Latency to CMR (acq end → CMR revision): VJ109_NRT sample 15:36Z→18:53Z
= **~3.3 h**; MYD09 NRT sample 18:00Z→19:12Z = **~1.2 h**. (GIBS-imagery latency
is separate — see B5.)

### A4. Per-day full-day query cost

One request: full-day UMM-JSON with default fields = **295,991 B** (VJ109_NRT,
146 granules) / **324,432 B** (MYD09, 161) — fits one page. CMR cap:
`page_size must be a number between 0 and 2000` (verbatim error), so even a
busy day is a single call; deeper pagination mechanics **UNVERIFIED** (not
needed at these counts). Bbox/polygon pre-filtering cuts it further (146→19).

---

## B. Per-granule IMAGERY in GIBS WMTS

### B1. Which single-granule true-color layers actually exist

GetCapabilities (both EPSG:4326 and :3857, 1337 layers) contains **zero**
`Bands321` identifiers and **zero** MODIS `*_Granule` identifiers. Direct tile
fetches confirm retirement —
`/wmts/epsg3857/best/MODIS_Terra_CorrectedReflectance_Bands321/default/2024-01-01T18:00:00Z/GoogleMapsCompatible_Level9/4/5/8.png`
→ HTTP 400, body:
`<Exception exceptionCode="InvalidParameterValue" locator="LAYER"><ExceptionText>LAYER does not exist</ExceptionText></Exception>`
(Aqua_Bands321 likewise 400; `allData/…` spellings not tried — the layer is not
in the capabilities document, which is the service's own list.)

What DOES exist (verbatim identifiers):

- `VIIRS_NOAA20_CorrectedReflectance_TrueColor_Granule` — **live**
- `VIIRS_SNPP_CorrectedReflectance_TrueColor_Granule` — **frozen at 2026-11-02**
- (band variants `VIIRS_{NOAA20,SNPP}_CorrectedReflectance_Bands{M11-I2-I1,M3-I3-M11}_Granule`)
- No NOAA-21 granule layer (only the `VIIRS_NOAA21_…_TrueColor` composite),
  and **no MCD/MYD single-granule true-color analogue exists**.

→ The only live per-granule true-color imagery behind GIBS today is
**VIIRS on NOAA-20 (JPSS1)**.

### B2. WMTS service + TIME semantics (recorded probes, epsg3857)

Layer block (capabilities, verbatim trimmed):

```xml
<ows:Identifier>VIIRS_NOAA20_CorrectedReflectance_TrueColor_Granule</ows:Identifier>
<Dimension><ows:Identifier>Time</ows:Identifier><ows:UOM>ISO8601</ows:UOM>
  <Default>2026-12-21T15:24:00Z</Default><Current>false</Current>
  <Value>2026-09-22T15:24:00Z/2026-12-21T15:24:00Z/PT6M</Value></Dimension>
<Format>image/png</Format>
template='.../wmts/epsg3857/best/VIIRS_NOAA20_CorrectedReflectance_TrueColor_Granule/default/{Time}/{TileMatrixSet}/{TileMatrix}/{TileRow}/{TileCol}.png'
```

TileMatrixSet `GoogleMapsCompatible_Level9` (same as the composites), format
**png** (composites are jpeg). TIME = granule **start** time, PT6M grid,
`YYYY-MM-DDTHH:MM:SSZ`, equal to the CMR granule `BeginningDateTime` (crossed
against VJ109_NRT granules):

| probe (BASE = `…/VIIRS_NOAA20_CorrectedReflectance_TrueColor_Granule/default/…/GoogleMapsCompatible_Level9`) | result |
|---|---|
| `/2026-12-21T15:24:00Z/…/4/4/6.png` (in-swath) | 200 image/png **85,184 B** |
| `/2026-12-21T15:24:00Z/…/5/8/12.png` (edge) | 200 **1,988 B** |
| `/2026-12-21T15:24:00Z/…/4/5/8.png` (out of swath) | 200 **334 B** (transparent stub) |
| `/2026-12-21T15:30:00Z/…/4/4/6.png` (next granule, not yet ingested) | **404** |
| `/2026-12-21T15:31:00Z/…` (off the 6-min grid) | **404** — WMTS does NOT snap |
| `/2026-12-21T16:24:00Z/…` (DescribeDomains grid end, nominal) | **404** |
| `/2026-12-20T22:36:00Z/…/4/6/4.png` | **404** (TIME exists ≠ tile exists — granule was elsewhere) |

WMS GetMap with the same TIME returns imagery too (bbox −60,55,−10,75 @
TIME 15:24Z → 200 PNG 130,697 B) but accepts any TIME — off-grid/absent times
answer 200 with a 1,010 B *empty* image (no error, snapping behavior
**UNVERIFIED/inconsistent**). Use WMTS.

### B3. Max zoom

`GoogleMapsCompatible_Level9` = zoom 0–9, **identical ceiling to the z9
composites** (epsg4326: `250m`, 9 levels). No penalty vs the app's z0–z9 render
range; no headroom beyond it either.

### B4. Tile byte sizes (the granule layer is PNG, composites JPEG)

Measured for one granule (TIME 2026-12-21T15:24Z, N-Atlantic/high-lat), ALL
tiles intersecting its CMR bbox:

| zoom | bbox tiles fetched | real (>400 B) | real median | real max | total bytes |
|---|---|---|---|---|---|
| z4 | 30 requested (all HTTP 200) | 6 | 59,441 B | 145,115 B | 394,094 B |
| z5 | 99 requested (all HTTP 200) | 12 | 69,849 B | 165,795 B | 851,645 B |

Empty tiles are a uniform 334 B. Composite control (same tiles/day, NOAA20
TrueColor z5): 1,665–19,823 B, ~9.6 kB average — **granule tiles are ~7× the
bytes** of composite tiles.

### B5. Ingest latency + retention (granule layer)

- Capabilities `Default` (newest TIME) = `2026-12-21T15:24:00Z` read at ~19:08Z
  → **≥3 h 44 m**; the 15:30Z-start granule was still 404 at ~19:30Z. GIBS docs
  state LANCE-sourced visualizations appear "within 3.5 hours of observation"
  (recorded from available-visualizations page) — measurement agrees.
- Rolling imagery window: capabilities `Value` spans exactly **90 days**
  (`2026-09-22T15:24:00Z/2026-12-21T15:24:00Z/PT6M`); DescribeDomains `all/all`
  returns the same window. Older than ~90 d: **no granule imagery** (and NRT
  CMR metadata is deleted ~7 d out; STD CMR remains).
- TIME discovery: the capabilities Value is a *nominal PT6M grid* — its end
  (16:24) 404s while 15:24 serves. **GIBS does not list which granules are
  actually present**; enumerate via CMR (A1/A2) and treat 404 as "elsewhere".
- SNPP granule layer Default `2026-11-02T15:18:00Z` (frozen ~7 weeks, matches
  VNP09 CMR stop) — treat as dead.

### C. Composite layer timing (publication/finality hints)

- GetCapabilities exposes only `<Default>` + `P1D` `<Value>` ranges — **no
  publication timestamp, no finality flag** on any of the three composites.
  Terra's Default (`2026-12-02`) and empty recent domain vs Aqua/NOAA20
  defaults `2026-12-22` — i.e. **tomorrow's date exists while today is still
  filling** (Aqua/NOAA20 DescribeDomains 12-19→12-23 → `2026-12-19/2026-12-22/P1D`;
  Terra → `<Domain></Domain><Size>0`), the progressive-publish behavior the app
  already probes around. So: `Default` = "newest bucket GIBS serves", NOT
  "finished day". The existing strict placeholder/no-data probe stays the only
  reliable finality signal. **UNVERIFIED:** any way to know a composite day is
  final short of that probing (none found in docs or capabilities).
- Granule layer Default advancing IS a per-granule publication clock (one
  granule granularity).

---

## D. Verdict — stitching envelope at the app's zoom ranges

**Per-day WAN byte estimates** (whole globe at z5, one sensor-day; derived from
the measured counts/sizes in A3/B4, arithmetic shown):

| route | math | ≈ bytes/day |
|---|---|---|
| Composite fetch + CMR metadata masking (NOAA20) | 1,024 tiles × 9.6 kB (z5 mean of 5 measured) + 296 kB CMR | **≈ 10 MB** |
| same at z4 | 256 × 10–20 kB (measured z4 sample 20,029 B) + 296 kB | ≈ 3–5 MB |
| Granule imagery, full day (NOAA20) | 146 granules × (12 real z5 × ~70 kB + 87 stubs × 334 B) — upper bound: real-tile counts came from full-bbox sweeps, polar bboxes inflate | **≈ 125 MB** (≥ ~10× composite) |

At the app's actual viewport sizes the same ratio holds (same tile counts,
~7× bytes/tile, plus stub 404/334 B probing and one CMR query per day).

| | granule-tile stitching | composite + metadata masking |
|---|---|---|
| Sensors with imagery | **NOAA-20 only** (SNPP frozen 11-02; MODIS per-granule TC not served today — Bands321 absent from caps, tile fetch 400 "LAYER does not exist"; no NOAA-21 granule layer) | Aqua + NOAA-20 (Terra dead as of 12-21 for BOTH) |
| Latency | ≥ ~3.7 h (B5) | composite publish (≈ NRT 3.5 h) — strip *metadata* ~1.2–3.3 h (A3) |
| History | 90-day rolling imagery window; older → nothing | daily composites back to mission start |
| Pixels per strip | real per-granule true color, z9 max | daily composite pixels; only the *boundaries* are per-granule |
| Boundary shape | implicit (each TIME's own tiles) | 4-corner lon/lat quads (A2) — coarse near swath curvature, adequate z3–z7 |
| Discovery | CMR query per day/bbox (~300 kB, ≤1 call); 404s mean "granule elsewhere" | same CMR query |
| Bytes @ z5 | ~125 MB/day/globe | ~10 MB/day/globe |
| TIME format | exact `YYYY-MM-DDTHH:MM:SSZ` start on the PT6M grid; off-grid = 404 | `YYYY-MM-DD` |
| Where it fails | any MODIS/SNPP/NOAA-21 need; anything >90 d or <~4 h old; byte budget at z7+; Terra/Aqua dead-or-absent | never fresher than the daily composite; strip selection is metadata-only; Terra (dead) |

**Conclusion the evidence supports:** at the app's envelope (render z0–z9,
typical z3–z7, single-user viewport), full per-pixel-per-strip granule stitching
is only viable for NOAA-20 VIIRS, costs ≥ ~10× the composite bandwidth, and buys
≤~4 h fresher per-strip pixels that expire after 90 days — while the two MODIS
sources the app uses today have **no per-granule imagery in GIBS at all**.
Metadata-only masking (composite tiles + CMR GPolygons, 1 call/day ≈ 300 kB)
runs on 2 of the 3 sensors with no imagery-byte penalty and matches the
existing tilecache/probe architecture; true per-strip *pixels* would add the
NOAA20 granule layer strictly as an extra candidate in the wave-24 patchwork
router, never as the spine.
