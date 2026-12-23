# Wave 27 — map detail (LOD) & patchwork stitching — design

Approved 2026-12-21 over two grilling rounds (user answers recorded in the
session; facts from
`docs/superpowers/research/per-granule-gibs-feasibility.md`). Extends the
2026-12-13 patchwork routers and the 2026-12-21 roadmap
(`2026-12-21-patchwork-stitching-roadmap.md`) into a shipped design. Order:
**A (LOD slider) → B (masked stitching) → C (high-bandwidth granules) →
D (patch hover)**. Each sub-wave lands green on its own; A is independent.

## W27-A — Map detail slider (+ LOD streaming options)

Raster sources only (carto, gibs family, esri, usgs, cloudless, patchwork);
the row carries the honest note "vector basemaps always render at full
detail". Controls in Settings → Map AND quick settings (shared labels,
mirrored patch, house single-writer):

- **"Map detail" slider** (`radar.mapLod`, never-throw/sanitize, default 0):
  a per-raster-source **render-stage cap** in zoom stages. 0 = today's
  behavior (render the highest stage the source publishes for the viewport).
  Cap k renders stage `min(naturalStage, cap)` — i.e. fewer, lower-zoom
  tiles, quartering tile counts per stage.
- **"Stream at this detail" checkbox** (`radar.mapLodStreaming`, default ON):
  ON = the cap also bounds downloads (maplibre won't request past the cap).
  OFF = **eager mode**: the server keeps fetching the natural (highest)
  stage for the aimed viewport + 1-tile margin into the tile cache; the
  slider still controls only what renders; panning/zooming then renders
  from cache instantly. Client sends the aim like `ais.tile`
  (`{type:"mapLod.aim",z,x,y}`-style, debounced, last-writer-wins, memory).
- **"Pre-warm deeper zooms" checkbox** (`radar.mapLodDeepWarm`, default OFF,
  visible when streaming OFF): eager mode additionally warms the next 1–2
  zoom levels for the aimed area. Explicit opt-in: this is the one knob that
  intentionally spends traffic ahead of the user's view.
- Warm queue server-side: budgeted, rides the tile cache's LRU caps +
  traffic counters + raw journaling; refuses silently when the cache is at
  cap. Vectors: no queue, no effect.

## W27-B — metadata-masked patchwork (efficient mode = default)

Replaces today's whole-tile router with a compositor. Backbone decision
(fact-forced): GIBS serves no per-granule true-color imagery for the MODIS
family, so **composite tiles + CMR granule metadata masks** are the spine;
newness is decided per strip from metadata, imagery always comes from the
daily composites through the existing pipeline.

**Granule index.** Per (sensor, UTC day) for gibs/gibs-aqua/gibs-noaa20:
one paged CMR query per day (L2 NRT collections `VJ109_NRT`, `MYD09/6.1`,
`MOD09/6.1` when Terra returns) → granule list of
{start, stop, GPolygon}. Cached on disk, rolling ~7 d (CMR window),
refreshed per interval (W27-C key, default 10 min while open + young).
Failure = keep last index; total outage = today's router behavior (graceful).

**Policy engine (pure, per tile region):**
- **patch-best ("highest resolution")**: sort candidates by
  (tier desc, scan start desc) — tier: HR = MODIS family (Terra+Aqua),
  LR = VIIRS NOAA20; window = **rolling 24 h**. First candidate covering
  the region paints it. HR leaves a gap → LR within 24 h fills; any gap
  remains → previous day under the same rule, **no further**; still gaps →
  newest *confirmed* day the server holds, **explicitly labeled stale** in
  the date row (Settings + quick settings).
- **patch-latest ("absolute newest")**: sort by scan start desc only — a
  newer MODIS strip beats NOAA for its area, a newer NOAA strip beats
  MODIS for its area, per section. No tier preference.
- Invariants (both): **no gaps** (or the labeled fallback); **no
  downgrade-overwrite** (per region the max of the order paints — the
  comparator, never paint order, decides).
- Composite-level decisions reuse confirmed pairs + the placeholder probe
  as finality truth (unchanged); a tile wholly inside one scan's covering
  sensor skips composition entirely (mirror single composite tile — the
  common case stays byte-identical to today's single-source path).

**Compositor** (`server/`): given selected (sensor, day, masks) per tile:
fetch the per-sensor composite tiles through the existing `tile()` pipeline
(validation/placeholder/keys/caching unchanged), decode (WASM codec — new
`rust/codecs` kernel, pure-Rust JPEG/PNG decode + JPEG encode; JS reference
for parity where feasible, degrade = single-source mirror), clip by granule
polygons in tile-local space, paint by region order, encode once, store
under the patch key, write provenance. Hard per-tile upstream caps like
today's 6-candidate walk; tallies in `status().routes` extended
({decoded,stitched,mirrored}).

**Provenance sidecar.** At stitch time, record per tile a coarse
region→{sensor, granuleId|day, start} map (fixed sub-grid, e.g. 8×8 cells
per tile, cells by majority paint) + the strip polygons; served as
`GET /tiles/patchmap/<view>/<z>/<x>/<y>.json`, same TTL/validation as its
tile. This is W27-D's data and the debuggability surface; never baked into
raster.

**Protocol/cache:** composited tiles cache like dated tiles (young TTL
while their window contains an unfinalized day; immutable once all inputs
confirmed). Client keeps ONE source per patchwork view; `sat-recheck`
cadence re-validates; watchdog/self-heal semantics unchanged. CMR + granule
traffic is journaled and counted like every WAN edge (images journaled as
metadata only — ruling: raw-journal stays a JSONL medium).

## W27-C — high-bandwidth mode

- **"Patchwork quality" select** (efficient | high-bandwidth,
  `radar.satPatchQuality`, default efficient) in Map tab + quick settings
  mirror; **"Strip re-check" interval** slider (`radar.satPatchRecheck`,
  1–120 min, default 10) gated to the high-bandwidth mode, active only
  while the tab is open and the served day is young.
- High-bandwidth = B's engine **plus** NOAA-20 per-granule imagery
  (`VIIRS_NOAA20_CorrectedReflectance_TrueColor_Granule`, PNG, z≤9, TIME
  exact on the 6-min grid — CMR starts are authoritative; off-grid 404s
  known) fetched **only** when: day young AND granule newer than the paint
  that would otherwise win AND granule in the aimed viewport+margin AND the
  day's composite NOT yet final (composite-caught-up skip: a final
  composite is definitionally newer than its own granules → zero granule
  fetches on settled days). MODIS granule layers re-probe opportunistically
  at index refresh (cheap capabilities check); if GIBS ever serves them,
  they slot into the same engine — no structural change.
- Budgets: per-UTC-day granule-fetch cap (status-line like the adsb fills'
  `dayCount/dayBudget`), LRU/traffic accounting, pause silently when
  exhausted. Freshness gain documented honestly: ≤ ~4 h over efficient,
  ~10× the imagery bytes.

## W27-D — patch hover / tap legend (after B lands)

Hover (mouse) or tap (touch) a patchwork region: the patch lifts (small
translate+shadow, CSS-transform on a vector overlay is not possible — the
"rise" is an outline glow + slight brightness lift via a paint-composited
overlay layer, final look spec'd when built), outlined in its feed's color;
other patches reveal their own feed colors (same feed ⇒ same color); a
compact legend beside the cursor/patch lists feed source + scan time(s).
Data = the provenance sidecar; overlay = client vector layers
(`patch-outline`/`patch-fill` ghost) in the `ais-tile-outline` idiom;
dismiss on move-away/tap-elsewhere; patchwork modes only.

## Cross-cutting rulings

- R10 holds: browser still never talks to NASA/CMR; all stitching, warming,
  indexing server-side, cached, journaled, counted.
- "24 h" is rolling (user's §598 phrasing supersedes the roadmap's calendar
  day; the "previous day" fallback stays calendar-anchored as stated).
- Terra stays in the HR tier by policy despite the current ingest outage —
  it auto-joins when granules return; no special case.
- New Rust kernels allowed with pure-Rust crates (no C toolchain) as
  separate zero-trap cdylibs with committed artifacts + JS degrade paths,
  following `rust/air3d`/`rust/airframes` precedent.
- Gates unchanged: `npm test` → typecheck → build, plus
  `verify:browser satellite satelliteapp` and new stitcher cases; the two
  satellite cases need a GIBS-reachable network and stay environment-gated.
- Known risks: WASM codec perf on whole-tile stitches (z≤9, small — pilot
  first); CMR outages (last-index fallback); Terra death (policy exercises
  Aqua+NOAA until it returns); eager warming traffic (opt-out default,
  budgeted).

## Wave-27-B shipped deviations & rulings (2026-12-23, at merge)

- **Uniform mirrors follow the PLAN WINNER, not the ladder head.** A uniform
  plan's one region may be won by a fresher sensor than the ladder head
  (patch-latest: fresh NOAA-20 over stale Aqua). The mirror fetches the
  winner; the wave-24 ladder walk fires only as degrade when the winner's
  fetch fails. (Task-7 review Major-1; ruled by the lead.)
- **Sidecar `tb` + read-time pairing law.** Sidecars carry `tb` (tile bytes
  at stitch time); `GET /tiles/patchmap` answers only when the tile exists
  and measures exactly `tb`. A sidecar can never outlive, predate, or
  mismatch its tile — enforced at READ, which made init-scan reconciliation
  and per-coord single-flight unnecessary by construction (deferred items
  closed as "do NOT do").
- **Date-row group widened from gibs-only to the satellite family**: patch
  views show the row label-only (no date writes at all, pinned on both
  surfaces incl. Update-imagery + product select) and carry the
  `stale — <date>` patch note; `isPatchChoice` in basemap-cfg owns the
  sub-family.
- **Seed walk softens like the heal it follows (c620b98).** Boot seeding
  now threads the viewport tile through the probe (wave-22 rule); before
  this, boot seeded a strict-rule day and the 10-min recheck visibly
  "upgraded" the globe minutes later. Three-way agreement (seed / boot
  heal / recheck gate) is a standing invariant.
- **Review-book closeouts:** m17 (X-Radar-Patch-View header) closed as a
  phantom — `git log -S` proves it never existed. m12 (pre-decode image
  dims sniff) downgraded from fast-follow to W27-C: every upstream is a
  fixed https registry host, codec traps self-heal (transient ruling), and
  degrade-to-mirror covers nulls — no untrusted-bytes threat model here.
- **W27-D legend brief inputs (from the shape audit):** mirror/uniform
  tiles have NO provenance by design (legend must render "mosaic/unknown",
  or W27-C records a mirror sidecar — open decision); no per-region
  tier/resolution field (D keeps its own small source→tier table);
  fallback regions are inferred (stale:true + cellOf holes), not flagged.
- **W27-C carry-over list:** patch-view recheck body + watchdog action
  (gate already ticks); IHDR/SOF pre-decode dims sniff;
  `PATCH_LATEST_MAXZOOM` naming debt (it double-duties as the patch-best
  stitch-skip threshold); warm-queue `tile.warm` refusals are live re-
  probes by design — never add a refusal short-circuit.
