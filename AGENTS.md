# AGENTS.md — Transponder Radar

Orientation for agents working in this repo. Full history: git log +
`docs/superpowers/specs/2026-09-27-transponder-map-design.md` (spec) and
`docs/superpowers/plans/2026-09-27-transponder-map.md` (plan, incl. Scope Round 2).

## What this is

Local, single-user web app: live world map of **aircraft** (OpenSky ADS-B) and
**vessels** (aisstream.io AIS) on a dark MapLibre GL map, with per-kind icons,
click-to-open detail panel (FAA type/year/owner for US-registered aircraft),
model-driven aircraft shape-family icons (see Aircraft icons below),
a tabbed settings modal (incl. the kind filters) opened from the
control-row gear, live aircraft poll-rate slider, timeline rewind, a status
HUD, a live traffic monitor panel, a globe/flat projection toggle, a
globe-only 3D aircraft altitude view, and user-drawn ADS-B/AIS map
sections.

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Backend `:2001` (tsx watch) + Vite `:1738` (proxies `/ws`, `/health`, `/icons`) |
| `npm test` | Vitest, `test/**/*.test.ts` — **gate: all pass** |
| `npm run typecheck` | `tsc --noEmit` — **gate: clean** |
| `npm run build` | Vite build — **gate: succeeds** (maplibre-gl >500 kB chunk warning is an accepted exception) |
| `npm run build:wasm` | Rebuild the Rust air-3d bake kernel (cargo) + refresh the committed `src/map/air3d_kernel.wasm` — only needed when `rust/` changes |
| `npm start` | Prod: serves `dist/` + API + WS on `:2001` |
| `npm run icons:setup` | One-shot icon pack download into `data/icons/` (deliberate pre-warm on good Wi‑Fi; normally automatic at first start) |
| `npm run icons:repin` | Re-pin pw/rk to upstream `main` + fresh re-download + name-set diff (deliberate dev action, never automatic) |
| `npm run verify:browser [case…]` | Headless-Chrome WebGL2 verification (system Chrome + SwiftShader via playwright-core; reuses a running `:1738` or spawns vite): gate cases `air3d` (3D layer real-GL render + readPixels), `app` (boots the app; gear/modal, projection toggle under churn), `orient` (attitude pixel clouds), `sizeorder` (icon size parity, Z-fight, far-side occlusion), `satellite` + `satelliteapp` (GIBS globe coverage; real boot picks a non-black date), `texture` (getImage/uniform contracts); advisory `projection`. readPixels on the default framebuffer must run at end-of-render (preserveDrawingBuffer:false otherwise reads undefined). NOT part of `npm test`; the answer to "browser-pending" — run it before shipping custom-layer/GL/style-op changes |

`npm run lint` is broken repo-wide (pre-existing: no eslint config). It is NOT
part of the gate.

The gate is run after every change: `npm test` then `npm run typecheck` then
`npm run build`.

## Secrets — never commit, never echo

All live in `.env` (gitignored). `credentials.json` (OpenSky OAuth2 client) is
in the repo root and gitignored. Values: `AISSTREAM_API_KEY`,
`AISCAST_API_KEY`,
`OPENSKY_CLIENT_ID`, `OPENSKY_CLIENT_SECRET`, `CARTO_API_KEY`
(`VITE_CARTO_API_KEY` is the retired browser-side spelling — still accepted as a
fallback since wave 13, when the key moved fully server-side),
`ADSBLOL_API_KEY` (optional; the adsb.lol fill runs only with this free key).
Since 2026-12-09 four of them (`AISSTREAM_API_KEY`, `AISCAST_API_KEY`,
`CARTO_API_KEY`, `ADSBLOL_API_KEY`) are editable from the Settings Data tab:
`GET /settings/keys` answers presence booleans ONLY — never values, never
lengths (`server/keys.ts`) — and `PUT /settings/keys` rewrites `.env` in
place (unique-tmp + rename, mode 0600, every other line byte-preserved, `""`
clears, unknown names/non-string values/newline-forged values 400, logs the
name only) answering `{saved:true, restartRequired:true}` — dotenv's loaded
config is never rewritten, so the row's note honestly reads "restart
npm run dev to take effect". The OpenSky pair stays with .env/
credentials.json (the Data tab only hints at that).
`.env.example` holds empty secrets plus non-secret defaults (`PORT`,
`OPENSKY_POLL_MS`, `BATCH_MS`, `STALE_MS`, `REMOVE_MS`, `HISTORY_SNAPSHOT_MS`,
`HISTORY_MAX_BYTES`, `FAA_REFRESH_MS`, `TILE_CACHE_MAX_BYTES` — tile cache cap,
default 500 MB, `RAW_JOURNAL_MAX_BYTES` — raw source journal cap, default
2 GB, `ADSBFI_ENABLED` — keyless adsb.fi fill opt-out, `ADSBFILL_POLL_MS`).
When reporting or committing, never
print the secret values.

`data/` (gitignored) is a local runtime cache — `data/faa/` (FAA registry
cache + `enrichment.json`), `data/history/` (timeline snapshots),
`data/sources/` (raw per-source journals). Never
commit it; delete it to reset all cached data.

## Execution conventions (established with the user)

- Continuous execution: make rulings rather than stalling. Log significant
  rulings as `Ruling: <what> — <why> — <cost if wrong>`.
- Finished work is committed AND pushed to `origin` (GitHub).
- If a push fails with `Permission denied (publickey)`, the user must run
  `ssh-add ~/.ssh/id_rsa` (passphrase-protected key; agent doesn't persist).
- User is hands-on: they run `npm run dev` and browser-test after fixes;
  browser-only bugs (WebGL, decoding, rendering) can only be confirmed by them.

## External APIs — verified findings (Oct 2026)

### OpenSky (`server/opensky.ts`, `server/opensky-auth.ts`)

- **Basic auth (username/password) is DEAD** — retired 2026-03-18, and the
  server *silently ignores* the header (requests count as anonymous).
  Auth is OAuth2 client-credentials only:
  `POST https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token`
  (`grant_type=client_credentials` + `client_id`/`client_secret`) → Bearer
  token, 30-min expiry. `opensky-auth.ts` caches it and refreshes 60 s early;
  a 401 forces refresh + one retry.
- **Credit model** (per endpoint family: `/states/*`, `/tracks/*`,
  `/flights/*` have independent buckets):
  - Tiers: anonymous **400 credits/day**; standard (registered + API client)
    **4,000/day**; active feeder 8,000/day; licensed 14,400/hour.
  - `/states/all` cost by bounding-box area: ≤25 sq° = 1, ≤100 = 2, ≤400 = 3,
    **>400 or global = 4**.
  - `X-Rate-Limit-Remaining` header = credits left (captured in `pollOnce`;
    feeds the hot-zone scheduler); exhaustion → 429. 429 handling reads
    `retry-after` first, falls back to `X-Rate-Limit-Retry-After-Seconds`
    (globe poller AND the zone-pause formula), exponential only when neither
    is present (cap 5 min, `BACKOFF_CAP_MS=300000`).
- Practical numbers: standard tier full-globe = 1,000 polls/day (4 credits
  each). Default `OPENSKY_POLL_MS=90000` (960/day, ~3,840 credits) is
  sustainable 24/7; `120000` (720/day) is the old, more conservative default.
  Much shorter intervals exhaust the daily budget.
- Anonymous is also capped at ~10,000 aircraft; authenticated returns the full
  set (11k+ seen).
- Official docs: https://openskynetwork.github.io/opensky-api/rest.html
  (Limitations / API Credits sections). API clients are created at
  https://opensky-network.org/my-opensky/account.

### Carto basemaps (`src/map/basemap.ts`)

- Raster tiles on `basemaps.cartocdn.com` require a free API key
  (https://carto.com/basemaps/apikey) passed as **`?key=`** — `?apiKey=` is
  silently ignored. Since wave 13 the browser never talks to Carto: the server
  proxies tiles through `GET /tiles/{z}/{x}/{y}.png` with an atime-LRU disk
  cache (`data/tiles/`, `TILE_CACHE_MAX_BYTES` cap) —
  revisited areas render offline; the key never ships to the client.
  **Dated sources age** (GIBS re-publishes young dates!): dates newer than
  `now − 3 d` cache with a 2 h TTL (injected-clock `writtenAt`, not fs mtime),
  serve `Cache-Control: no-cache`, refresh-then-adopt upstream's new bytes,
  and serve STALE rather than 502 when the refresh fails; matured days stay
  immutable (`public, max-age=86400`). Placeholder-era tiles froze in the
  cache once and served black forever — never again by construction.
  **Probe-confirmed days (2026-12-07, data savings)**: that 2 h revalidation
  was the app's only repeated-WAN cost, and the CLIENT's strict probe (below —
  the 5-sample rule that vetoes straggler-placeholder and coarse-zoom-half-
  published days, measured live) is what certifies a (product, date) fully
  published. When `makeCachedSatProbe` PRODUCES a `real` verdict (not a cache
  replay) it pings `GET /tiles/confirm/<product>/<date>` (fire-and-forget,
  errors swallowed — the verdict is what matters; never for today's date —
  the intra-day rule at the end of this paragraph). The server records the pair
  in memory + as a 0-byte `.confirmed` sentinel inside the dated dir:
  idempotent, and the sentinel is the ONLY byte that route can ever write
  (source must be a cacheDates source else 404; date strict DATE_RE + realDate
  else 400 — no traversal). `tile()` skips the young-TTL path entirely for
  confirmed dates — disk hit serves forever with `max-age=86400`, a miss
  fetches once and serves forever — the day counts as mature from
  certification on; the writtenAt/revalidation machinery stays for
  unconfirmed dates. The init scan re-reads sentinels (restart survives) but
  never indexes them: the dotfile is invisible to YFILE_RE (LRU can't count
  it) and unaddressable by every tile route (segments pass COORD_RE/DATE_RE).
  `status()` gains `confirmedDates` (no client consumer yet).
  **Intra-day slices — confirm is for FINISHED days and placeholder bytes
  are never cached (2026-12-08)**: GIBS publishes TODAY throughout the UTC
  day (every satellite pass adds slices) and yesterday's composite keeps
  finalizing for hours, so `GET /tiles/confirm` REFUSES `date >= today's UTC
  day` (server's own clock) with 200 `{confirmed:false, reason:"today"}`
  (idempotent-friendly; source/date validation still runs first) — client
  symmetry: `makeCachedSatProbe` never pings for today's date (same strict
  verdict, just uncertified). And NASA's all-black placeholder IS a normal
  200 image: both variants (pure + dithered) measure exactly 1665 B, and a
  growing day's early slices measured 1834–2041 B at z0, while the smallest
  REAL composite ever measured is 5904 B (real z0 11.5–22 kB; a 2711 B dark
  land z4 confirms the cap) — so a dated-source body ≤ **2048 B**
  (`PLACEHOLDER_MAX_BYTES`) is served pass-through with `no-store` and is
  never stored/indexed/`writtenAt`'d, confirmed state included: the
  placeholder→real transition self-heals on the next request whenever the
  slices land. `status().placeholdersRefused` counts refusals; one
  `slices arrive later` log line per (source,date). The init scan also
  **purges** ≤ 2048 B tile files out of dated dirs (pre-rule black residue —
  confirmed dirs included; the z/x walk can never reach the `.confirmed`
  sentinel one level up; `status().placeholdersPurged`). The intra-day
  staleness answer: `GET /tiles/refresh/<source>/<date>` (validation mirrors
  confirm; TODAY is refreshable — that is the point) drops that day's index
  entries + dated dir + writtenAt ages + confirmation (memory + sentinel)
  and answers `{dropped:N}`; no other date is touched. The Settings Map
  tab's date row carries **"Update imagery"** (enabled with the row on gibs
  choices only; a rejected fetch — offline — flashes it disabled for 2 s
  and does nothing else): `main.updateImagery` runs the GET refresh for the
  effective (product,date), removes the `radar.satProbe.<product>:<date>`
  session entries, REBUILDS the source through the sanctioned `applyBasemap`
  path (setTiles stays banned) and re-applies the current hint. Honest copy:
  while the effective date is TODAY and no other hint applies, the date row
  reads "Satellite date (fills in through the day)" — placeholder/no-data/
  switched kinds win over it (`syncDateLabel` precedence, today-note last).
- Keyless/invalid requests return the **"API KEY REQUIRED" placeholder as a
  normal 200 `image/png`** — HTTP status cannot detect failure. The placeholder
  is byte-identical at every coordinate; real tiles differ. `GET /tiles/probe`
  runs that two-tile byte-compare SERVER-side: 200 real / 502 definitive
  placeholder (→ fallback basemap, persisted) / 503 network failure (→ replay
  the persisted basemap choice, `radar.basemap`, default carto — this is what
  makes offline reloads render from cache). Fallback basemap is OpenFreeMap
  dark (`https://tiles.openfreemap.org/styles/dark`, no key). `statusPayload`
  gains optional `tiles: {state,bytes,files}` (no client consumer yet).
- **Satellite basemaps (wave 14)**: the tile cache is a SOURCE registry —
  `GET /tiles/:source/[date/]z/x/y.ext` (carto legacy route unchanged; `gibs` =
  NASA GIBS true color, dated URLs, z≤9, ≤3.5 h NRT lag — since wave 21
  (2026-12-07) in THREE product routes: `gibs` = MODIS_Terra, `gibs-aqua` =
  MODIS_Aqua, `gibs-noaa20` = VIIRS_NOAA20, template clones that differ only
  in the product path segment (same grid/Level9/z≤9/TMS order/jpg), so the
  old Terra disk cache stays valid; `cloudless` = EOX Sentinel-2 cloudless 2025
  mosaic, z≤14, CC BY-NC-SA; `esri` = Esri World Imagery (wave 22: ArcGIS
  MapServer path is {z}/{y}/{x} — ROW before COL; the swap lives in the source
  `url()` builder and NEVER in the client template (maplibre always substitutes
  {x} then {y} into `/tiles/{source}/{z}/{x}/{y}.jpg`); jpg, z≤19, keyless,
  attribution "Imagery © Esri, Maxar, Earthstar Geographics"); `usgs` = USGS
  The National Map imagery (wave 22: host is the SINGULAR
  `basemap.nationalmap.gov` — the plural spelling has no DNS record; same
  row-before-col ArcGIS shape, jpg, z≤19 conservative (the service carries
  z20), US-only — outside the US upstream 404s onto the normal 502 path; the
  ONE source with `ua: "browser"` — a new optional TileSource field making the
  proxy's upstream fetch send a desktop browser User-Agent (this upstream
  refuses non-browser UAs), default UA everywhere else untouched — public
  domain, attribution "USGS The National Map"); `carto-labels` = Carto
  `dark_only_labels` @2x, the transparent label overlay of the wave-22 blend,
  same key); `patch-latest` / `patch-best` = wave-24 patchwork ROUTER sources
  (spec 2026-12-13) — no upstream of their own: per tile they run a candidate
  list through the full `tile()` pipeline (validation/placeholder-refusal/
  traffic/own-key caching included) and mirror the first real body under the
  patch key, verified-at-store → patch tiles serve from disk forever like
  matured days. patch-latest = freshest GIBS day walking today→−2 d over the
  product ladder (confirmed pairs head their day, this process's placeholder
  refusals sink theirs; only dated sources qualify — provable freshness).
  patch-best = esri → usgs → cloudless(z≤14) → patch-latest recursion (the
  mosaics answer land, GIBS fills oceans/gaps). Hard cap 6 candidate fetches
  per tile; tallies in `status().routes` = {attempts,hits,misses}). Client:
  `radar.basemap` ∈ carto|openfreemap|gibs|cloudless|esri|usgs|patch-latest|patch-best (satellite
  choices short-circuit the sticky probe — the SATELLITE_CHOICES set +
  `isSatelliteChoice` in `basemap-cfg.ts` own the family (blend row gating on
  both settings surfaces); esri/usgs are undated and the patchwork modes are
  undated BY CONSTRUCTION (the server router picks feed+date per tile — no
  client resolver/watchdog involvement, their date/product pickers stay
  disabled through the same gibs-only gating): the date row stays
  GIBS-only; changing basemap where EITHER side is
  openfreemap reloads — honest teardown), `radar.satelliteDate` (UTC-day, max
  today), `radar.satelliteBlend` (**wave 22 rework: the satellite raster
  always draws at FULL opacity — alpha-mixing it over a dark carto base
  used to darken the imagery — and <100 stacks the transparent `carto-labels`
  tiles over it at (100−blend) % raster-opacity (5.24.1 has no layer blend
  modes; they land in v6.18); forced 100 without a working carto key**);
  `radar.satelliteProduct`
  (∈ gibs|gibs-aqua|gibs-noaa20, wave 21 — absent/corrupt → `gibs`: any date
  stored pre-wave-21 is by definition a Terra date; the seed marker governs
  the whole (product, date) pair). Boot seed: GIBS publishes its newest UTC
  days as a UNIFORM all-black placeholder composite (byte-identical tiles;
  404→502 while mid-composite) — `resolveSatelliteDate` walks TODAY→back (≤7
  d) trying per date the publication priority `SAT_PRODUCT_ORDER`
  (`gibs-aqua` 250 m → `gibs-noaa20` 750 m → `gibs` legacy Terra — **wave 21,
  measured 2026-12-07: a Terra ingest gap 404'd 12-05..07 while Aqua/NOAA20
  served REAL tiles the SAME days; Aqua/NOAA20 publish same-day (NRT), so the
  walk STARTS at today and mid-composite-today is vetoed by the probe rules,
  never trusted**), first (product, date) probing real wins, all via the
  LOCAL tile route (never NASA from the browser,
  R10). Provenance since 2026-12-04: `radar.satelliteDateSeeded` holds the
  seeded day, `""` an explicit user commit (`markSatelliteDateExplicit` at
  main's onSatelliteDate seam), absent = legacy/unknown — the resolver
  re-seeds when nothing is stored OR the stored date is its own seed
  (GIBS ages days into validity) and never touches an explicit pick. The
  probe samples z0 + z1 + z2 + TWO z4 tiles (`0/0/0`, `1/0/0`, `2/0/1`,
  `4/6/4`, `4/3/6` — `PROBE_TILES`, mirrored in `pickRealGibsDate`), runs
  that SAME strict rule per (product, date) — **even a fresh day carries
  straggler placeholder tiles: 2026-12-07 measured Aqua same-day 4/6/4 real
  (18901 B) vs 4/3/6 = the identical 1665 B NASA all-black placeholder
  (md5 f919d4e9, byte-identical across products AND dates)**; a day with a
  dark straggler is vetoed, never chosen — and the rule
  vetoes placeholder-dark samples (≥90 % black px AND ≤256 distinct colors —
  **progressive publication is PER ZOOM and coarse zooms publish FIRST, so
  the probe must include z4 or a half-published day reads real**: 2026-12-04
  measured z2-real/z3-z4-placeholder, 2026-12-05 measured a day at z0–z2
  real with every z3+ tile 502-ing; the old z0–z2 set called that day real
  and the user's z3–z7 view was a 502 field the watchdog oscillated on.
  Dithered-black placeholder tiles also differ in bytes from the pure-black
  one, while a real night side has JPEG noise, hundreds+ of colors). Any z4
  502 → missing; a placeholder-dark z4 → uniform even when the coarse tiles
  are real. Stale-page heal (`healStaleSatelliteDate`,
  createMap gibs boot): probes the EFFECTIVE (product, date) pair — a legacy-stored
  missing/black day re-resolves + seed-marks (to the winning PAIR; a same-date
  PRODUCT swap counts as healed — the Terra ingest-gap state); an explicit bad pick is kept
  verbatim and the settings date row labels it "no imagery for this date"
  (`satelliteDateHint`, cleared on commit); network-inconclusive never acts.
  **Boot probe budget + cache (2026-12-05, second half)**: resolve/heal run
  on the map-creation critical path — wrapped in `withinBudget` (default
  6000 ms; overrun = "network" = never act) and verdicts cached 10 min in
  sessionStorage (per-product keys `radar.satProbe.<product>:<date>` — wave 21:
  a Terra "missing" must never veto an Aqua "real"; network never cached) via
  `makeCachedSatProbe`/`browserSatProbe()` — EXPLICITLY injected at the
  browser call sites, never an implicit default (Node's global sessionStorage
  leaked verdicts across unit tests when it was). On overrun the heal
  fallback prefers a pair the cache already vouched for —
  `newestCachedRealDate` scans the per-product `radar.satProbe.<product>:<date>`
  entries (newest `real` within TTL, ≤7 d back; the product is parsed from the
  key, same-day ties break by publication priority; legacy un-namespaced keys
  are ignored) — before the stored/`loadSatelliteDate`
  default, because an overrun on 2026-12-05 rendered the blind "yesterday",
  an UNPUBLISHED day (render-time preference only: `createMap` returns the
  effective `satelliteDate`/`satelliteProduct` = heal.date/heal.product, main
  seeds from them; storage is never
  rewritten). The watchdog covers what
  the budget couldn't answer. A slow-upstream boot hung the canvas 20+ s
  before this — never block boot on probes.
  **Viewport-softened probe + product picker (wave 22, 2026-12-09)**: the
  strict 5-tile probe vetoed a whole day when ANY sample was placeholder-
  dark — and NOAA20 12-09 was REAL over the east coast while dark over the
  Pacific (live-measured), so the resolver walked past a perfectly good day.
  Dark strict samples now veto only when a sixth **viewport tile** (z5,
  `viewTileSpec(lat,lon)` — boot uses the fixed opening view 40/-98, heal/
  recheck use `map.getCenter()`) is dark/502 too; 502s on strict tiles are
  still "missing" and a dark viewport always vetoes (wave-21 half-published
  guards intact). Softened cache keys carry the tile (`satProbe.<p>:<d>@z/x/
  y`) and NEVER ping /tiles/confirm (only strict full-day real certifies);
  `newestCachedRealDate` ignores suffixed keys. Heal gained **same-day
  product fallback**: an explicit uniform pick first walks the other
  products for the same date (date wish untouched — an Aqua gap is a
  product gap, not a day gap). And the **Satellite product** select (Map
  tab + quick settings, `SATELLITE_PRODUCT_OPTIONS` shared) finally exposes
  the wave-21 routes — choosing a product saves the pair, marks explicit,
  and rebuilds through applyBasemap.
  **Young-day dark recheck (wave 22, 2026-12-09)**: GIBS re-publishes young
  dates and can REGRESS a day to placeholder-dark stragglers while the page
  is open — HTTP 200s, invisible to the error watchdog (measured: Aqua
  12-08/09 east-US z4 = 1.67 kB dark while NOAA20 served real imagery).
  `src/data/sat-recheck.ts` `createSatRecheck` (pure: interval, ≤3-day youth
  gate vs today, active-gate incl. hidden-tab + rewind, in-flight overlap
  guard, never-throws) runs `selfHealSatellite` (fresh probe, same swap path)
  every 10 min for the served (product, date). A day that probed real at
  boot is NOT trusted forever.
  **Runtime self-heal + boot telemetry (2026-12-05)**: a gibs boot logs one
  `[radar] basemap=gibs product=… date=… provenance=healed|explicit|seeded|fresh` info
  line (word = pure `satelliteBootProvenance` × the pre-resolver seed marker,
  + `hint=` fields) — the saga was debugged blind for three days. An OPEN
  page recovers itself when its served date rots (GIBS re-publishes under the
  same URLs): `src/data/tilewatch.ts` `createTileWatch` (pure — sliding-window
  count, fires once, re-arms on a success OR on errors after a 5-min cooldown;
  success-only re-arm starves an idle map) fed by map `'error'` events
  (`e.sourceId === SAT_SOURCE_ID` — maplibre 5.24.1 bubbles per-tile fetch
  errors with sourceId, 404-silent but tilecache maps 404→502) and
  `'sourcedata'` successes (`e.tile != null`). Trigger (`main.ts
  selfHealSatellite`, gibs-only): re-runs `healStaleSatelliteDate` with the
  FRESH `plainSatProbe` (never the cache — tile errors in the last window are
  proof any cached verdict is stale; boot keeps the cached probe) and a 45 s
  day-walk budget (no boot is blocked on it; a live-measured dead-day walk
  ≈20 cold-miss fetches × the 2 s/tile upstream retry window — 15 s overran
  in-harness); ANY swap fires on `healed || (product, date) ≠ effective ||
  template ≠ (product, date)` — the served template is a (product, date) pair
  (wave 21), so a same-date PRODUCT swap rebuilds too — tile errors + template
  drift is acted on EVEN on an inconclusive
  verdict (the template is what the map serves; the harness caught an
  overrun fallback matching the effective date while the template still
  streamed a dead day); healed (template drift) → **source REBUILD via
  `applyBasemap`** (remove+add, the Settings date-commit path; in-place
  `setTiles` is banned — see the crash class below) + settings date-row/hint
  refresh + `[radar] satellite self-heal: X → Y (tile-error watchdog)`; a
  template-correct heal only re-syncs storage (kept line, no rebuild); same
  date + hint → reflects the hint; probe-real but still erroring → NEVER
  setTiles — one `console.warn` + the `no satellite imagery available yet`
  date-row label. A DATE OR PRODUCT SWAP is the only thing that may re-serve tiles:
  the 2026-12-05 same-date `setTiles(?rev=N)` retry churned the raster source
  mid-error and crashed maplibre 5.24.1's raster path in Firefox
  (`draw_raster` "texture is undefined" + `image_request` "abortController is
  undefined" every frame; Chrome mirror `reading 'bind' at Object.raster`).
  **Root cause of that class (bundle + harness verified 2026-12-07):
  texture-less raster tiles entering the draw pass** — failed loads leave
  `tile.texture` undefined, and both the cross-fade set (a 300 ms fade pair
  per reload, drawn even when its load failed) and the coverage/reload path
  bind it. Two fixes: (a) satellite styles set **`raster-fade-duration: 0`**
  on every raster layer (`satelliteStyle`/`satelliteLayer`, blend-stack carto
  layer included — fade registration is gated on `_rasterFadeDuration > 0`;
  cost: swaps snap instead of cross-fading) and (b) the **structural** one:
  the watchdog heals by REBUILDING the source through `applyBasemap`
  (remove+add — the Settings date-commit path, fresh tile cache, no errored
  coverage tiles), NEVER `RasterTileSource.setTiles` — an in-place setTiles
  reloads the poisoned cache and threw a ~7-throw burst EVEN on one clean
  swap with fade-0 (harness 2026-12-07); boot never crashed because it
  starts from a fresh cache. Churn stays banned regardless. Harness: satelliteapp boot (d) pins storage+source
  to a dead day at runtime and asserts the no-reload swap, the one-clean-
  swap/old-date-silence regression, z4 truth for the served day, and zero
  uncaught raster-class pageerrors.
  Basemap swaps anchor the
  raster BELOW the whole overlay chain (first present of flight-trail →
  hotzone-fill → ais-tile-outline → region-fill, else craft-icons) — anchoring
  at craft-icons lands the raster ABOVE the overlays. Settings modal (Map
  tab) owns the select/date/blend controls.
- Raster styles have **no glyphs** — text layers need an external `glyphs`
  URL. We use `https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf`
  with font `Noto Sans Regular` (verified served by both demotiles and
  OpenFreeMap's `/fonts/` endpoint, so labels work on either basemap).

### MapLibre GL JS v4 (gotchas that caused real bugs here)

- `map.loadImage()` **cannot decode SVG** (wraps bytes in an `image/png` blob
  for `createImageBitmap`; its own error says "SVGs are not supported").
  Rasterize via browser `<img>` + canvas → `ImageData` →
  `map.addImage(name, data, { pixelRatio: 2 })` — see `src/map/icons.ts`.
- Logical NOT in expressions is **`["!", op]`**. `["not", …]` throws
  "Unknown expression" at `addLayer`/`setFilter` time (legacy v6-only
  keyword). In use: `src/data/filter.ts` (`buildIconFilter`).
- `text-field` requires a style `glyphs` property (see above).
- `validateStyleMin` from `@maplibre/maplibre-gl-style-spec` (devDependency)
  is the same validator the runtime uses — `test/style-validation.test.ts`
  validates the full basemap+layers style; this is the pattern for any
  style/layer/filter change. (The full `validate` export crashes standalone —
  it expects preprocessed styles; use `validateStyleMin`.)
- Vite `build.target` is `es2022` (required for top-level await in
  `src/main.ts`); don't lower it.
- **Projection (maplibre-gl 5.24.1 since 2026-11-27):** toggle =
  `map.setProjection({ type })` — in-place, animated morph, sources/layers/
  images/tile cache survive; call it UNGATED with a try/catch of the one
  legal throw (`"Style is not done loading."`): the real precondition is the
  raw style-applied flag (`_checkLoaded`), while `isStyleLoaded()` is an
  AGGREGATE (sources/`_updatedSources`/image-manager) that live traffic
  flips false every `setFilter`/`setData` — gating on it silently swallowed
  most toggle clicks (browser-verified 2026-12-03). NEVER gate on
  `loaded()` (requires every tile — ~never true on slow links).
  `MapOptions` still has no
  `projection` key (inline style carries it at creation; URL styles apply
  one `setProjection` after `style.load`). History: 4.7.1 had NO globe
  renderer at all (style property silently ignored, diff-applier missing —
  full rebuilds on every swap); that era's rebuild dance is why the
  `style.load`-idempotence guards, region writeOrQueue insurance, and
  socket-outside-style-events remain. Verify style-mutating APIs against
  the installed bundle's renderer/applier, not the d.ts.

### Aircraft icons (`server/icons.ts`, `server/icon-tables.ts`)

**Primary art is the vendored icon pack** (see Icon pack below):
`resolveAirIcon` takes the pack's name set and emits a namespaced pack name
(`pw:`/`rk:`/`pd:`) whenever the matched table rule carries one and it is in
the set. The 13 shape-family air icons (24×24 top-down nose-up SVGs in
`src/assets/icons/`) remain committed as the **fallback layer** for every
unmatched type, colored by family: narrowbody/widebody/turboprop
`#4fc3f7`, bizjet/bizheli `#81d4fa`, piston/heli `#90a4ae`,
fighter/attack/transport/tanker_air/isr/milheli `#ef5350`. Color follows the
shape family, NOT the kind (a business-kind C172 renders the gray `piston`
silhouette). Sea icons are 1:1 with kind and unchanged.

Resolution order in
`resolveAirIcon({ kind, callsign, faaModel, faaMfr, pack })`:
military kind → callsign token table (word-anchored; `KC135` → tanker_air
before transport; `E3`/`P3`/`U2` are prefix matches; squadrons like EAGLE
fall back to `fighter`); civil → ordered FAA model table (normalize:
uppercase, strip spaces/hyphens; `{ mfr?: string[], re, pack?, family }`
rules in `server/icon-tables.ts`, helis first); then `KIND_FALLBACK_ICON`.
Real-data traps the table encodes: Cessna
numbers have no C prefix (`172S`, `208B`); `F28F` is Fokker jet vs Enstrom
28F heli (mfr decides); `S`-prefix needs mfr (SIKORSKY heli / SAAB turboprop
/ RANS ultralight); `FALCON` needs DASSAULT mfr (FALCONAR is an ultralight);
`B350` King Air (turboprop) vs `B35` Bonanza (piston); `K120` but not
`K1200`. Image name `tanker_air` (not `tanker`) avoids colliding with the
sea tanker kind — the registry test asserts no air/sea name collision.

Server sets `Craft.icon` post-normalization (poller `resolveIcon` opt wired
to `FaaProvider.lookup` + `iconPack?.names()` in `buildApp`); AIS sets no
icon. `IconPack.onReady` fires once per process on the first non-ready→ready
transition: buildApp re-resolves every air craft in the store and upserts the
changed ones, so pack art replaces boot-time family fallbacks without waiting
for the next poll. `GET /icons/:name` sends a content-sha `ETag`
(`If-None-Match` → 304) + `Cache-Control: public, max-age=86400`. Client:
`features.ts` property `icon: c.icon ?? (air ? KIND_FALLBACK_ICON[kind] :
kind)`; `layers.ts` `"icon-image": ["get", "icon"]`; pack names are lazy-
registered by `src/map/pack-icons.ts`. Family/sea SVGs are browser-verified
only (no canvas in unit tests) — tune paths in
`src/assets/icons/` and re-run the gate; names are the contract.

Gap status (through the 2026-11-19 registry-sweep wave): five waves —
11-06 wired 9 military tokens + 6 new tokens + 8 `pd:` entries; 11-09
fixed the `E3`/BD-700 wrong-art bugs + Cessna/Bonanza/Bell/Global breadth
rules; 11-11 curated 10 more `pd:` entries from the Commons 3-view series
and re-sourced TACAMO→`rk:B703`/ATR-72→`rk:AT75`; 11-18 audited every
`pd:` crop at icon size, fixed 9 bad ones and vetoed 4
(`pd:C177`/`pd:MQ9`/`pd:C141`/`pd:CH53` — `OmittedModels.md` 30–33), and
wired the AWACS token to `rk:E3TF`; 11-19 (registry sweep + vision-gated
curation via subagent) added Kaydet/PT-17→`rk:ST75` (1k ac, table-only),
Learjet-bare/Phenom/Citation family routing fixes, and three **derived**
`pd:` entries — `pd:PA22` (2.9k), `pd:PA30` (0.9k), `pd:MUSK` (1.2k) —
each pre-binarized/dilated/rot-baked from a Commons 3-view sheet
(`style:"filled"`, scripts + provenance in the wave2c papertrail).
Several entries use `rot: 90|180|270` (sheet top views drawn nose-down
or sideways) — rotation is applied after the crop. `pw:CT4`/`pw:HAWK`
vetoed (unidentifiable at pack size). Standing gaps — military
`B2 F14 F117 E4` (photos only) and the entries in
`ML_Docs/Radar/OmittedModels.md`, incl. the large fleets Commons
cannot serve: **Piper J-3 (3.8k — every Commons SVG clips its own top
view)**, **PA-18 (3.7k — overlapping view regions)**, Aeronca 7AC Chief
(2.3k — vignetted gray-fill scan, no threshold window), **Stinson 108
(1.4k — sheet has no plan view)**, C177/C170 (banner text inside the top
view), C421/C411/C414, AA-5, C337, PA-34, plus Challenger 300/350,
737 MAX 7, L-410, Hawker 400/800, DC-9, G280/G550 dedicated art — one
entry per omitted variant (code, rule, reason, search log, date) so a
future agent can re-source. Anything else renders the shape-family
fallback. **Crop verification bar: eyeball every crop at final size for
region, orientation and in-view text before shipping — 12 of 16 shipped
`pd:` crops were wrong in 2026-11-18.**

### Icon pack (`server/iconpack.ts`, `data/icons/`)

The vendored per-model silhouette pack is the **primary aircraft art**
(namespaced names; see Aircraft icons above). Three pinned upstream
sources (`server/iconpack-sources.json`: repo commits + a per-file
public-domain manifest): `pw` = `plane-watch/pw-silhouettes`
(CC BY‑NC‑SA 4.0, filled SVGs; `-N` animation frames → use `-1`),
`rk` = `RexKramer1/AircraftShapesSVG` (GPL‑3.0, line‑art SVGs),
`pd` = curated Wikimedia Commons files for gap types (PNG/GIF/SVG,
per-file license + attribution). Names are namespaced by source — `pw:B737`, `rk:C130`,
`pd:E3` — and the 13 family + 10 sea names are reserved: an index entry
colliding with them fails `init` (a curation bug, never a runtime choice).

**License constraint:** the app is local, non‑distributed,
non‑commercial, so the practical obligation is ~0 (GPL triggers on
distribution; NC on commercial use). Open‑sourcing or productizing this
repo would require re‑licensing or replacing these assets (also recorded
in `data/icons/ATTRIBUTION.md`, generated at setup).

`data/icons/` (gitignored — delete to force re‑download): `plane-watch/`
(cloned repo), `rk/` (cloned repo), `pd/` (fetched files), `index.json`
(build artifact — deleting it does not force a re-download), `pins.json`
(exact pins), `ATTRIBUTION.md`, and `exclude.json` for vetoes
(`{ "vetoed": ["rk:XYZ"] }` — vetoed entries stay in the catalog but are
unresolvable).

Setup is automatic at first server start (verified pins + complete files →
rebuild the index from disk, no network). Editing the manifest's `pd` list
invalidates `pins.json` (it pins every pd sha + the entry count), so the
next start takes the full-download path — if that hits Commons 429s,
sha-verify the files on disk against the manifest and rewrite `pins.json`'s
`pd` map locally; `init` then rebuilds with no network.
`npm run icons:setup` is a deliberate one-shot pre-warm on good Wi-Fi; `npm run icons:repin`
(scripts/repin-icons.ts) re-pins pw/rk to `main` and re-downloads (prints
the name-set diff). **Offline‑first (spec R10): no third‑party network
access at runtime** — the browser only talks to the local server, which
serves the pack over `GET /icons/*`; a failed download retries on each
start and degrades to the 13 family icons. `GET /icons/catalog` is the
eyeball surface (every icon at final color/size + title/source/license +
the gap list); `GET /icons/list` is the machine surface the client loader
reads — `{version, entries: [{name, style, crop?, color}]}` (`version`
changes when the pack content changes — keys the browser's IndexedDB
pre-color raster cache; `crop` only on gapfill
entries, a `{x,y,w,h}` rectangle in fractions of the file — the manifest's
legacy `cropTopRatio` normalizes to `{0,0,1,r}`; every sourced sheet's top
view sits in an arbitrary quadrant, so top-band crops can't express them).
pd entries may carry `style: "filled"` (near-white SVG silhouettes like
`pd:737C` ride the `recolorPixels` path; default is `"gapfill"`). pd files
can be JPEG bytes (Commons .jpg sources — c5/kc10), GIF (`pd:B200`), or
SVG (`pd:CH53`, `pd:737C`) under any extension — the extension is part of
the sha pin; never "fix" the filename, it would invalidate verification.
**Derived entries** (`pd:PA22`/`pd:PA30`/`pd:MUSK`) ship authoring-time
silhouettes (sheet cropped, binarized at a measured threshold, dilated,
rotation-baked, white-out on alpha, `style: "filled"`) — their `url`
points at the source sheet but the sha matches the DERIVED file, so a
full `data/icons/` wipe fails re-download verification for those three
and degrades to family fallback; re-author with the wave2c scripts
(`silgen.js` pattern) instead.
Recolor limit: `recolorPixels`
(`shared/pack-transforms.ts`) recolors only near‑white pixels (r, g, b all
≥ 200) — non‑white painted details keep their color.

### ADS-B fill feeds (`server/adsb-fill.ts`, spec 2026-12-08)

- Viewport point-poll mirroring the aiscast AIS fill: aimed by
  `{type:"adsb.tile",lat,lon}` (same moveend debounce as `ais.tile`, its own
  enable gate), deferred-connect until first aimed (never aimed = zero
  network), radius 120 nm, rate 10–120 s (`feed.rate` ids `adsblol`/`adsbfi`,
  slider band clamped in `adsb-fill.ts`).
- **adsb.lol** — `api.adsb.lol/v2/point/{lat}/{lon}/{rNm}`, header
  `x-api-key`; runs only with `ADSBLOL_API_KEY` (free mint at adsb.lol/mmb;
  keyless 500/day exists but adsb.fi already covers that tier). ODbL — HUD
  attribution link required (rendered). **adsb.fi** — keyless
  `opendata.adsb.fi/api/v3/lat/{lat}/lon/{lon}/dist/{nm}` (dist ≤ 250; the v2
  point form 400s), 1 req/s upstream — on unless `ADSBFI_ENABLED=0`. Terms:
  personal/non-commercial + cite with link.
- Same `{"ac":[...]}` readsb shape on both (live-verified 2026-12-09: same
  aircraft from both providers). `normalizeReadsb` maps to `Craft` (feet/kt
  native, `seen` s→updatedAt, `alt_baro:"ground"`→onGround).
- UTC-day budgets (memory-only, `creditsToday` idiom): adsb.lol 1,000/day
  keyed, adsb.fi 10,000; exhaustion pauses silently to UTC tomorrow
  (`status().paused`; HUD attribution reads `paused`). 429 honors
  `retry-after`, else exponential ×2 (cap 5 min). Bodies raw-journaled and
  traffic-counted like every WAN edge.
- Composite: fills write `composer.feed("adsblol"|"adsbfi")` — newest receive
  wins per id, OpenSky's `pruneAir` sweep holds craft that a fresh fill
  streams (and re-provenances them); `Craft.src` names the winning feed.
  Timeline/replay are unaffected (they read the composed HistoryRecorder).

### Raw source journals (`server/rawjournal.ts`)

Every ADS-B/AIS WAN body is journaled VERBATIM per source under
`data/sources/<source>/<ms>-<nonce>-<seq>.jsonl.gz` (gzip jsonl, one file per
flush tick): fire-and-forget, never-throws, gzip-capped
(`RAW_JOURNAL_MAX_BYTES`, default 2 GB, init census + oldest-first eviction).
The maximalist record for a future per-source timeline; nothing reads it
back yet (`status().sources = {journalBytes,journalFiles,journalRefused}`).

### Multi-source composition (`server/compose.ts`)

Feeds never touch `CraftStore` directly: `composer.feed(id)` tags every
upsert; the composite per id is the freshest sighting (ties: opensky >
adsblol > adsbfi > aisstream > aiscast), so redundant feeds are live
redundancy and single-source behavior is byte-identical to pre-composer.
OpenSky's `pruneAir(present)` runs through the composer: ids with a fresh
(≤3 min) non-opensky sighting are held and re-published under that fill,
stale ones prune exactly as before (never resurrected). `composer.sweep`
rides the store sweep interval (reap 3×stale, fallback republish).
`composer.stats()` = provenance census (status has no consumer yet).

### aisstream.io (`server/ais.ts`)

- Auth is an **in-band JSON subscription** sent after WS `open` (NOT headers):
  `{APIKey, BoundingBoxes: [[[-90,-180],[90,180]]], FilterMessageTypes:
  ["PositionReport","ShipStaticData"]}`. The first subscription must arrive
  **within 3 s** of connecting or the server closes the connection.
- **permessage-deflate is required**: beginning Sept 2026 uncompressed
  connections are subject to per-user bandwidth limits and over-limit messages
  are **dropped silently** (the stream just goes quiet — vessels then go stale
  and are swept). We connect with `perMessageDeflate: true`; the
  `SubscriptionConfirmation` frame logs its `CompressionEnabled` flag
  (`ais: subscribed (compression: true)`).
- **Keepalive**: the client pings every 20 s and `terminate()`s after 40 s
  without a pong (catches half-open TCP), then reconnects with the usual
  backoff.
- **No documented usage quota** for the free key — limits are
  connection-shaped: 3 subscribed connections/account, 3 open connections/IP,
  subscription updates ≤ 1/s per connection (they replace, not merge),
  200 MMSI filters.
- Documented close causes: late/malformed subscription, invalid key,
  connection-limit breach, update spam, fragmented client messages, missed
  keepalive, slow reads. Close code + reason are logged (`ais: closed 4001: …`)
  and surfaced in the `status` frame (`ais.lastError`); `ais.lastMessageAt`
  feeds the HUD (`AIS: ok / waiting / stale Nm / down / off`, stale = 3 min
  without data).
- `PositionReport.Timestamp` is a small counter, **not** epoch — vessel
  `updatedAt` is set to receive time.

### FAA registry (`server/faa.ts`, `server/faa-lookup.ts`)

- Bulk: `https://registry.faa.gov/database/ReleasableAircraft.zip` (~73 MB,
  data refreshed daily 11:30 pm CT). Files are comma-delimited, space-padded,
  BOM-prefixed; a few rows have quoted fields (`parseCsv` handles all).
  `MASTER.txt` (~317k rows): col 1 N-NUMBER, col 3 MFR MDL CODE, col 5
  YEAR MFR (~78% populated), col 7 NAME (registrant; blank when redacted per
  49 U.S.C. §44114(b) — render "—", never fabricate), col 10 CITY, col 11
  STATE, col 34 MODE S CODE HEX (= icao24, 100% populated). `ACFTREF.txt`
  (~94k): CODE → MFR + MODEL at subvariant quality (e.g. `737-8DR`,
  `A320-214`), joined on MASTER's MFR MDL CODE. In-memory index is keyed by
  lowercased icao24 hex; refresh failure keeps serving the stale index.
  Verified sample: N100GX = hex A00560, 2007, GULFSTREAM G150,
  BRULECREEK AVIATION LLC, PARK CITY UTAH.
- Per-click fallback: GET `.../aircraftinquiry/Search/NNumberInquiry` (yields
  cookie + `__RequestVerificationToken`) then POST `.../Search/NNumberResult`
  with `NNumbertxt` + token; needs a browser-like UA (plain clients get
  rejected). Result page status line is `<N> is Assigned` / `has
  Assigned/Multiple Records` / `is Deregistered`; invalid formats return the
  form page (no "Inquiry Results"). Lookups merge into the in-memory index and
  persist to `data/faa/enrichment.json` (hex → record; misses negative-cached
  1 h). Fixtures in `test/fixtures/` are recorded real responses — tests run
  offline; never re-record casually.
- Coverage: US-registered aircraft only (v1 ruling).
- FAA bulk registry cadence: download only if ≥24 h since the last *successful*
  one (gate = extracted-files mtime, written by the loader), checked at startup
  + every `FAA_REFRESH_MS` (default 4 h; failures retry per check, never reset
  the clock). Every successful download keeps a daily zip copy
  (`data/faa/dailies/`, deleted only once today is ≥7 days past the most recent
  Friday they precede, 16-file cap) and the first download of each
  Friday-anchored week is snapshotted to `data/faa/fridays/` (52 kept).
  Offline-first (spec R10): same local-cache pattern as the icon pack —
  download once, serve from disk, keep serving the stale index on failure.

## Traffic monitor (`server/traffic.ts`, `src/ui/traffic.ts`)

Live byte-rate monitor (spec 2026-11-25-traffic-monitor): the server counts
every WAN body at each egress (`count(dir, bytes)` wrappers at the
poller/ais/faa/routes/iconpack/airports edges — counting wraps, never
restructures fetch), the browser harvests its own WAN downloads via
resource-timing (5 s, `transferSize` only, external origins) and folds them
into the radar DOWN series via `traffic.report`, and macOS device-wide series
come from `netstat -ib` (en* extended rows, 1 Hz) + `nettop` (up to 15 processes
by delta bytes, 5 s). Totals persist per UTC day (`data/traffic/day.json`,
30-day `history.json`); hourly buckets (`hours.json`, UTC-hour keys, 48-h
cap) feed the rolling 24-h totals, and rolled days fold into a lifetime
counter (`lifetime.json`; first run seeds it from `history.json` — it keeps
growing past the 30-day cap). Frame series fields: `upTotal`/`downTotal` =
UTC day, `up24`/`down24` = last 24 hour buckets incl. the in-progress hour,
`upLife`/`downLife` = lifetime.json + today (today counts exactly once),
frame `bootAt` = monitor creation ms; corrupt/absent files degrade to fresh
(the `validDay` idiom) and the lifetime/hours loads are sync reads at
`start()` (a fold can never race a seed). Failures on non-mac/restricted
hosts degrade to `device`/`top` = null with the radar series unaffected. The panel docks at
the right edge (`right: 12px; top: 56px` — where the retired settings drawer drew), collapsed state persisted under
`radar.trafficPanel`; the collapsed header shows condensed live rates
(`u:1.5 KB/s d:2.3 MB/s`, device-preferred, tooltip names the source) — so
the watch spans the whole panel life: `traffic.watch true` fires at panel
creation, is re-sent on every socket open (`ais.tile` lifecycle), and is
never re-fired by expand/collapse. Rows are two-cell flex (label left,
flush-right value) so nothing can overlap or scroll horizontally. The totals
column is two blocks (wave 24): "device totals" (the five rows below, header
pinned to device, whole group `hidden` when device is null) and an always-
visible "radar totals" block (`traffic-radar-total-*`, same five rows for
the radar series through one shared `fillTotals` so formatting is identical
and every optional field stays `??`-guarded — 24 h falls back to day
totals, lifetime/uptime dash on legacy frames). The five: now · 24 h ·
lifetime · uptime (per-frame `compactDuration(now − bootAt)`:
`42s`/`7m 02s`/`4h 07m`/`2d 6h 12m`) · session (client-integrated since
page load; hourly buckets `hours.json` 48-h cap feed the rolling 24 h,
`lifetime.json` folds rolled days and seeds once from `history.json`).
While
expanded it draws a 10-min
two-line canvas graph (device = thin translucent, radar = bold accent) plus
the process bands — nettop reports up to 15 (TOP_N), the panel renders the
first N selected by the `[−] N [+]` stepper above the rows (0–15, default
5, `radar.processCount`, corrupt/out-of-range → 5; the slice is
component-side, the frame contract unchanged).

Counting caveats (verified Nov 2026):

- **AIS socket bytes are inflated payload**: the aisstream/aiscast sockets
  use permessage-deflate, so `count()` sees decompressed payload — radar
  counts overstate those flows' actual WAN bytes (under-count on the wire).
  Accepted; do not "fix" by reading TLS-level counters.
- **git-clone downloads are device-only**: the icon-pack `git clone` transfer
  is not visible at Node level — it shows up only in the device series (top
  process `git`), never in the radar series.
- The device series is machine-wide by construction: other apps' traffic
  dilutes the radar-vs-device comparison (that is the point of the panel).

## 3D aircraft view — wave 15 (`src/map/air3d.ts`, `src/map/air3d-wiring.ts`, `src/data/air3d-cfg.ts`)

Globe-only altitude view. Settings modal (Map tab): "3D altitude view" checkbox
(`radar.air3d`, default **off**) + exaggeration (`radar.air3dExag`: "auto"
— zoom-driven, targeting ≈40 px at FL350 at EVERY zoom (capped 20× low,
compresses below 1× high so leader lines never ride off-screen — wave 22)
— or manual 1–20). Icon
screen size tracks the 2D icon-size curve via a per-craft
`cameraMetersPerPx()` measured through the shader's own projection (baking
nominal world-span meters drew 2.4–3.8× too large — the perspective globe
does not render at the nominal span); the whole pass draws depth-WRITE-OFF/
test-ON (coplanar quads Z-fight otherwise; disabling the TEST instead drops
far-side craft through the globe); bank/pitch ride EMA smoothers (α0.3) —
raw per-frame Δheading/vertical-rate flicker with ADS-B noise. While on,
the custom layer `air-3d` (renderingMode `"3d"`, anchored
`addLayer(air3d, "craft-icons")`) draws air craft as altitude-placed
silhouettes + leader lines (ground→altitude, 70 % domain color); silhouette
art comes from a lazily rebuilt texture atlas packed from the exact
`map.getImage(...)` rasters already registered (family + pack, mixed
48/96 px — image registration has no events, so the diff sits at the
settled `setCraft` seam; `resolveImageLike` unwraps the StyleImage ENTRY
5.24.1's `getImage` actually returns — `{data, userImage}`, no top-level
width/height — treating only the raw shape once emptied the atlas
silently in-browser). The flat air subset hides via
`["!=",["get","domain"],"air"]` composed on top of the kind filter on
**all three craft layers** — `craft-icons`, `craft-labels`,
`craft-sublabels` (features carry `domain`; `air3d-wiring` is the sole
composer of the three layer filters and the single map-side writer — the
filters drawer forwards every kind-filter edit to `setKindFilter`, and an
edit during 3D re-composes the hide predicate without ever revealing air;
the same edit's visible-kind set also gates the 3D **feed** — with the layer
live it is the aircraft display, and before 2026-12-04 it drew un-filtered
air whenever any kind was hidden (`setKindFilter(filter, kinds)`);
labels hide with the icons because ground-anchored air label text under a
lifted silhouette is a visible artifact — wave 15 final review M-2).
Altitude is feet end-to-end (geo-preferred,
baro-fallback); the feet→meters conversion happens only inside the layer.
On mercator the layer stays out of the style, flat icons keep the full set,
and the controls render disabled with a "Switch to globe to enable" hint.
Re-applied on every style build and every `projectiontransition`. Enabling
(or re-adding after a projection flip) while rewound seeds the layer from
the LAST REPLAY FRAME, never the live store, and `refresh()` never feeds
the 3D layer while rewound (spec §C). Hit
testing is CPU: `queryRenderedFeatures` is blind to custom layers, so each
frame projects the craft through a JS mirror of the shader prelude math
into a live mark-sweep cache (pure-globe only — during the ~300 ms
globe↔flat morph drawn positions blend, so picks can transiently diverge;
accepted). Draw order inside the layer: leader lines write NO depth
(depth-test only, mask restored even on a throwing draw), icons draw last
— icons always sit atop the lines, and globe/wall occlusion is unaffected.
Click/hover route through the 3D pick ahead of the flat
query. A throwing `render()` self-disables with one `console.warn`: flat
icons restore immediately, the checkbox mirrors reality, nothing persists —
`radar.air3d` keeps the ON wish (settings = wish, restore = reality; a
reload retries, one click revives). While a selection shows a recorded
trail, the trail also draws LIFTED through the layer (own LINE_STRIP pass,
trails read at `flight.track` feet alts × exaggeration; the native flat
`flight-trail` layer is hidden while air-3d lives — the wiring's fourth
map-side write, re-hidden after style rebuilds). Trail display trims to
the CURRENT FLIGHT in both modes: `trimToCurrentFlight` drops through the
last on-ground point at the single choke point (`applyTrailLayers`).
Browser-pending: sphere placement,
occlusion, pick feel, FPS.

MapLibre 5.24.1 custom-layer contract (bundle-verified,
`ML_Docs/research/w15-contracts.md`):

- `render(gl, options)` receives **exactly** `{farZ, nearZ, fov,
  modelViewProjectionMatrix, projectionMatrix, shaderData:{variantName,
  vertexShaderPrelude, define}, defaultProjectionData}` and nothing else
  (no `sourceData`, no `programVariables` — v6-era); called in the
  translucent pass only, GL state may be left dirty.
- `projectTileFor3D(pos, elevation)` is **GLSL inside
  `shaderData.vertexShaderPrelude`** (globe: radial lift
  `spherePos*(1+elevation/6371008.8)`), not a JS method; the prelude has no
  version header — custom shaders carry their own `#version 300 es` +
  precision. Programs cache per `variantName`, compiled lazily at each
  variant's first render.
- `renderingMode:"3d"` shares fill-extrusion depth (LEQUAL ReadWrite) and
  gets the painter's one-shot globe depth prepass for free — occlusion
  behind the sphere's limb comes free; side effect: 2D layers drawn after
  ours in the pass are depth-disabled.
- `addLayer` skips style-spec validation for custom layers (only
  id/render/renderingMode are checked) and `getStyle()` drops them — so
  `validateStyleMin` **REJECTS** `type:"custom"`: the style-validation
  fixtures are static stylesheets and structurally can't carry the
  runtime-created `air-3d`; the layer is pinned instead by its own
  addLayer-contract tests (`test/air3d.test.ts`).
- **Every vertex attribute needs per-VERTEX bytes** — the shared 6-corner
  table for the icon quads drew 12 floats for any craft count; real GL reads
  a_corner per vertex, went OOB past 1 craft, and `drawArrays(TRIANGLES)`
  silently became INVALID_OPERATION (icons vanished, lines lived). Fix:
  `quadCornerData(quadCount)` per-quad copies; the fakeGl stub now bounds-
  checks buffers/attribs so this class is caught in `npm test`.
- `setProjection` survives layers; a projection change fires
  `projectiontransition`, **not** `style.load` — that is the re-apply hook.

## Playback & pan performance (wave 23, 2026-12-11)

Measured before/after on the live app (headless Chrome): playback frame
p50 **191 ms → 103 ms**, p95 **1008 → 246 ms**; z7 source buffer
**23,623 → 1,261 features**; idle settled frames ~0 (wave-22 mirror gate).
Three levers: (1) `playback.ts` `setRenderCap()` — globe 12 Hz / flat 20 Hz
ceiling (`playbackRenderCap`) the cost-EMA governor may drop under but
never exceed: the EMA only sees the sync bake (~5 ms) and is blind to the
worker's per-setData globe reindex (the whole point — 60 Hz setData on
19 k points is the jank); the cursor stays continuous (dt math), only
render density drops, matching the live path's feel. Default playback
speed (3600×) is deliberately decode-bound by design — that's buffering,
not jank. (2) **Viewport culling** in `features.ts`: `cullingBox(w,s,e,n)`
pads + quantizes view bounds (pad = 25 % span, min 5°; span ≥ 240° lon or
≥ 170° lat canonicalizes to FULL on that axis — the [-180,180]
wrapped-to-zero globe-overview trap once collapsed the bake to ZERO
features, boot-tested); `buildFeatureCollection({viewport})` skips
out-of-box craft; `viewCull()` owns the quantized key (hysteresis — panning
inside a cell never re-bakes; a `move` listener re-bakes only on crossings,
rAF-coalesced), `currentCull()` never touches it (replay seeds must not
clobber the key or the live re-bake wins over REPLAY frames). Cull on RAW
coords — padding must cover motion drift (~0.4°; min pad 5° does).
(3) Motion tick 330 ms on globe. Candidates measured NOT worth it: the JS
feature bake (4.3 ms @19 k), JSON parse (17 ms/snapshot, once). Remaining
known cost is maplibre-internal (globe symbol placement ~4.5× mercator,
depth pre-pass) — see `docs/superpowers/specs/2026-12-08-globe-perf-findings.md`;
the Rust-WASM kernel pilot lives in `rust/` +
`docs/superpowers/specs/2026-12-11-rust-wasm-pilot-findings.md`.

- **Rust-WASM kernels (pilot shipped, 2026-12-11)**: `rust/air3d` (zero-dep
  cdylib) builds the air-3d bake kernel — the per-craft fill loops of
  `buildAir3dBuffers` — to the committed `src/map/air3d_kernel.wasm`
  (2.7x at 10k craft, **bit-exact** output; f64 input rows are what make
  parity exact). `src/map/air3d-kernel.ts` loads it (dynamic import at layer
  add, window-guarded); the bake seam is `wasmKernel?.bake(...) ??
  buildAir3dBuffers(...)` — the JS bake is the permanent reference and any
  load/alloc failure degrades to it with one console line; parity is pinned
  by `test/air3d-wasm.test.ts` (loads the artifact via fs + WebAssembly).
  ABI + memory notes and the next-kernel ranking (lerpCrafts #1):
  `docs/superpowers/specs/2026-12-11-rust-wasm-pilot-findings.md`.

## Architecture at a glance

- `shared/craft.ts` — `Craft` type, 14 `KINDS` (air: commercial, business,
  military, general; sea: cargo, tanker, passenger, military_vessel, fishing,
  sailing, pleasure, tug_work, service, other), `AIR_KINDS`/`SEA_KINDS`,
  `Craft.icon?` (MapLibre image name), `AirKind`, `KIND_FALLBACK_ICON`,
  `PACK_NAME_PREFIXES`/`isPackIconName` (pack name registry).
  `shared/credits.ts` — the OpenSky `/states/*` credit law: `statesCallCost(w,h)` (≤25 sq°=1, ≤100=2, ≤400=3, else 4) + `creditsPerDay` — one table shared by the funding loop and the UI readouts; `shared/pack-transforms.ts` — pack silhouette transforms (line→fill,
  near‑white‑only recolor, image‑type sniff): pure string/byte surgery,
  Node‑testable, shared by the catalog page and the browser loader.
  Sea icon names are 1:1 with kinds; air icon names are shape families
  (fallback) or namespaced pack names (see Icon pack;
  `src/assets/icons/*.svg`, 24×24).
- `server/` — Fastify + `ws`: `index.ts` (wiring, client-frame dispatch, prod
  static serving, clean shutdown), `config.ts` (env), `store.ts`
  (CraftStore: upsert/prune/sweep), `hub.ts` (WS broadcast: `snapshot`,
   `update`, `status` frames), `opensky.ts` (poller; setTimeout chain; live
   `setPollInterval`; section boost (wave 12) — `setZonesConfig` takes
    zones.config v2 (auto block + per-section entries); scoped sledgehammer:
    auto-relevant change resets auto state, a sections-only edit reconciles
    `sectionRuns` by id (per-section 429 pauses survive unrelated edits);
    zone tick funds `buildPollPlan` output cost-aware via `shared/credits.ts`
    (`statesCallCost` tiers — sections pay their area, auto zones 1;
    sections fund first id-asc then auto; unfunded section = silent skip,
    unfunded auto = `paused:"credits"`; a 429 refunds its cost, pauses one
    zone; `creditsToday` cost-weighted, UTC-day rolled, memory-only),
    `feedStatus.boost` = BoostStatus v2 (`sectionsActive`, `sectionsIdle`,
    `creditsToday`, `paused:"standdown"|null`) + `zonesStatus` = last plan
    (sections id-asc then `auto:<slot>`; section entries carry
    id/manual/active flags),
   `hotzones.ts` (pure: `planZones` 2°-grid clustering → up to TWO auto
   zones, slot-stable (≤5° centroid match keeps identity; densest at
   formation; zone 2 = densest non-overlapping remainder; box cap 5°×5°,
   create ≥`createMin` (2–10, user-tunable)/hold ≥1/expire 5 min per slot,
   broadcast copy moves only on >0.5° centroid drift) + section layer
   `sectionActivity` (kinds ∩ box, inclusive edges; empty kinds never
   active) + `buildPollPlan` (active+enabled sections id-asc, then auto;
   stand-down gate: auto suppressed once boostedSectionCount ≥
   standdownAt ∈ {1,2}, 0 = never) + scheduler
   `surplusCredits`/`zoneIntervalFor` (stretch model per-zone-conservative:
   funded zones burn ~2×)),
  `opensky-auth.ts` (OAuth2 token provider), `ais.ts` (parameterized AIS WS
  client — url/name/boxesProvider/attribution injectable; index.ts runs two
  instances: primary aisstream + the `aiscast` fill client aimed by
  `ais-tiles.ts` composed home/follow tiles),
  `compose.ts` (createComposer — newest-wins multi-source composite, feeds
  write tagged `feed(id)` views, see Multi-source composition),
  `adsb-fill.ts` (createAdsbFill — adsb.lol/adsb.fi viewport point-poll fill,
  normalizeReadsb, budgets + backoff),
  `rawjournal.ts` (createRawJournal — verbatim per-source WAN archive into
  data/sources/, see Raw source journals),
  `normalize.ts` (raw → `Craft`), `classify.ts` (kind inference from
  callsign/`aisType`; exports `N_NUMBER_RE`), `history.ts` (HistoryRecorder:
  gzipped snapshots to `data/history/`, size-capped eviction, `seek()`; tiered
  retention — younger than `FULL_RES_AGE_MS` (48 h) rides `snapshotMs`, older
  collapses to one survivor per `COMPACT_STEP_MS` bucket (`planCompaction`),
  pins exempt, hourly `compact()` pass),
  `faa.ts` (FaaLoader: daily bulk registry download + hex→record index),
  `faa-lookup.ts` (FaaLookup: per-click N-number web fallback + enrichment
  cache), `airports.ts` (createAirports: pinned offline `airports.dat` download
  into `data/airports/`, ICAO+IATA lookup, never throws), `routes.ts`
  (RoutesService: callsign→route ladder adsbdb → OpenSky `/flights/all`
  est-airports → null; 24 h/1 h caches persisted `data/routes/cache.json`),
  `tracks.ts` (TracksService: HistoryRecorder.trackFor + OpenSky `/tracks/all`
  merged per-icao24 trail; daily ledger `data/tracks/ledger.json` refuses an
  auto fetch that would hit 300 calls (299/day actually run) and any fetch
  that would hit 800 — refusals answer cache + `budget`; `autoLeft` follows
  the gate formula (`(cap−1) − count`), so `autoLeft > 0` ⇔ next auto runs),
  `traffic.ts` (createTrafficMonitor: WAN-edge counters, netstat/nettop device
  series, per-day totals, watch-gated 1 Hz frames — see Traffic monitor),
  `ais-tiles.ts` (pure: `clampCenter`/`boxesFor` (20° tiles) + `composeTiles`
  home+follow dedup — single source for the aiscast subscription AND the
  status `boxes`; home slot = largest-area drawn AIS section (ais.sections
  frame) > parked homeRegion > none),
  `tilecache.ts` (createTileCache: /tiles proxy + atime-LRU evict-to-cap
  (HistoryRecorder.evict pattern), validation shape→key→cache→upstream,
  unique-tmp store, never-throw status, server-side placeholder probe),
  `keys.ts` (createKeysStore/registerKeyRoutes: GET/PUT /settings/keys —
  presence-only reads + in-place atomic .env edits; never-echo rule under
  Secrets; `envFile` dep defaults to CWD/.env, tests inject tmp),
  `icon-tables.ts` (MILITARY_RULES/CIVIL_RULES — the resolver's
  callsign/model tables; a rule may carry a `pack` name),
  `icons.ts` (resolveAirIcon: military callsign table → FAA model table →
  kind fallback; emits the rule's pack name when the caller's pack set
  contains it; 13 shape families as fallback),
  `iconpack.ts` (IconPack: download/verify/index the vendored pack into
  `data/icons/`; `init()` never throws — failures land in `status()`),
  `icons-catalog.ts` (catalog page HTML + gap list).
- `src/` — `main.ts` (top-level await; wiring, rewind mode, info cache,
  map controls — custom horizontal top-right `createMapControls` IControl
  (zoom ±/compass/globe toggle/settings gear, `src/map/controls.ts`; the
  gear opens/closes the tabbed settings modal — `createMap(
  container, onSettings)` threads the opener, `controls.setSettingsOpen`
  mirrors aria-pressed back from the modal's `onVisibility` hook, and the
  control row's z-index 30 rides above the modal scrim (20) so the gear
  stays clickable; a gear press `stopPropagation`s on pointerdown): projection lives in
  the inline Carto style at creation (`radar.projection`,
  `src/data/projection-cfg.ts`, default globe); toggle = guarded
  `map.setProjection({type})` in-place morph (v5.24.1 — see gotchas);
  style-scoped setup stays idempotent in
  `setupStyleLayers()` on `style.load`+`load`, socket created once outside
  style events; user regions — `radar.regions` via
  `src/data/regions.ts`/`regions-actions.ts`, painted by `src/map/regions.ts`,
  armed from the drawer, click handlers + hover cursor yield while armed),
  flight-trail selection + credit-guarded refresh loop
  `clamp(pollMs/2, 30 s, 300 s)` — paused while hidden/rewound, seq-guarded
  replies, layers cleared on selection close/change; hot zone — restores
  `radar.zonesCfg` at boot, assembles every boost send with
  `buildZonesConfig(regions, cfg)` (zones-cfg + regions-actions v2) and
  re-sends on every change and every socket open (server-side state is
  memory-only); paints `status.hotzones` auto entries only (manual ones are
  the regions layer's rects, which glow from the active-id latch →
  `setRegionActivity`) plus the aiscast tile rects via `setAisTileBoxes` (status
  `secondary.boxes`, straight through — no client heuristics); traffic panel
  — `createTrafficPanel` + watch re-send on open + `createBrowserTx` WAN-down
  harvest started on first open; smooth motion — restores `radar.motion` at boot, `refresh()`
  passes the `motion` opt only while `motionOn && !replay.rewound` (playback
  frames never do), a repaint tick (`startMotionTick`) armed/disposed
  around rewind via `syncMotionTick` at every gate flip — 200 ms flat,
  **330 ms on globe (wave 23: each tick pays a full worker reindex;
  re-armed on `projectiontransition`)**; `refresh()`/`onFrame` bake with a
  **viewport cull** (`viewCull()` sets + `currentCull()` only observes the
  quantized `cullingBox` — whole-world bounds canonicalize to full lon, and
  a `move` listener re-bakes only on cull-cell crossings; measured z7:
  23,623 → 1,261 source features), the Motion
  checkbox flips
  the flag + persists + rebuilds immediately; 3D altitude view (wave 15) —
  restores `radar.air3d`/`radar.air3dExag` at boot, re-runs `applyAir3d`
  on every style build + `projectiontransition`, feeds the layer from both
  settled seams, routes click/hover through the 3D pick while live, and a
  self-disable flips the checkbox without persisting),
  `map/` (basemap probe, map creation, icon rasterization, `icon-urls.ts` =
  13 air family + 10 sea SVG imports = 23 entries, `pack-icons.ts` = lazy
  pack‑icon loader (fetch `GET /icons/*` → transform → 96×96 raster →
  `addImage`, failed-set retry), layer defs, `trackLayers.ts` =
  `flight-trail`/`flight-predicted`/`flight-dest` defs + pure data setters
  (recorded trail runs through `unwrapLongitudes` — ±360 per-step unwrap so
  dateline trails draw the short way; predicted arrives pre-unwrapped),
  inserted below `craft-icons`, `hotzone.ts` =
  `hotzone-fill`/`hotzone-outline` rect (dominant-kind color at 18% fill +
  1 px stroke, feature `color`/`count` props; `setHotzones` paints one ring
  per zone, `[]` clears) inserted below `craft-icons`,
  `aisTiles.ts` = `ais-tile-outline` dashed `#4fc3f7` line layer
  (source `ais-tile-src`) stroking the aiscast `secondary.boxes` rects,
  added after hotzone with the same before-id (lands above it, below
  `craft-icons`),
  `motion.ts` = dead-reckoning `effectivePosition` (air-only, 150 s cap,
  exclusions pass the raw fix) + `startMotionTick` throw-giving loop,
  `air3d.ts` = the wave 15 3D altitude engine (custom layer `air-3d` — see
  3D aircraft view above) + `air3d-wiring.ts` = its map glue (enable /
  globe gating / craft-icons filter composition / hit test; no GL),
  `regions.ts` = user-region fill/outline + preview layers
  + `region-walls` (fill-extrusion rings to 50 km — `wallRing` pure math:
  outer + inset hole, degenerate→footprint — on a dedicated
  `region-walls-src`; appended at the very TOP of the style — fill-extrusion
  writes real depth at its draw position, so anywhere below the craft layers
  depth-buries air-3d/craft/trails behind the near face; painting last they
  only tint over content — non-interactive) + the rectangle `createRegionDrawer` FSM (single teardown
  restores gestures, canvas cursor, preview), `controls.ts` = the horizontal control row
  IControl (see map controls above)), `data/`
  (socket client, client store, feature building (live frames take a
  `motion: {nowMs}` opt that rewrites coordinates only), icon filter,
  `replay.ts` =
  client-side update suppression gate for rewind, `motion-cfg.ts` =
  `radar.motion` load/save ("1"/"0"; absent/corrupt/throw → on),
  `air3d-cfg.ts` = `radar.air3d` ("1"/"0", default off) + `radar.air3dExag`
  ("auto" | number clamped [1,20]; corrupt/throw → default),
  `browser-tx.ts` = 5 s resource-timing harvest of external-origin WAN
  downloads (transferSize only, name+startTime dedupe) reported via
  `traffic.report`), `ui/` (panel (FAA info
  rows; air: dep/arr route chips `IATA · city` → fly-to + dest marker,
  trail refresh button, R2 budget note, ETA row (`ETA ~HH:MM` local, from
  `etaMs` when airborne + speed + dest coords)), filters (CHROMELESS — hosted by the settings modal Filters tab; + the "Boost zones"
  section: auto-tracker air-kind checkboxes tinted via the color api — the
  10–120 s slider moved to Settings in wave 12; emits kinds merged onto
  `getLive()` so the live auto block is never clobbered;
  `ZonesControlOpts` 5th arg), `zones-cfg.ts` (pure parse/serialize of
  `radar.zonesCfg` v2 incl. the `auto` block — mixed strictness:
  shape-corrupt → null, out-of-set numerics self-heal; corrupt → full
  defaults), HUD (` · Boost: 2 sec · 1 auto · 143 cr` from BoostStatus v2,
  segments conditional; `paused:"credits"` → "Boost paused" with the
  Aircraft-poll tooltip, `paused:"standdown"` → "Boost: sections only"), `timeline.ts` (scrubber + REPLAY badge + LIVE +
  view-window row — preset/custom range select over `ViewSel` (`format.ts`),
  persisted to the `radar.viewSel` localStorage key; scrubber and playback
  follow the view, no protocol change),
  `pollrate.ts` (`createFeedRate` factory — one slider per feed; the opensky
  instance shows credit warnings; the ais instance is the "Ship updates"
  slider (no credits)), `traffic.ts` (`createTrafficPanel` — see Traffic
  monitor; `radar.trafficPanel` persistence, canvas graph + process bands (render count via stepper, `radar.processCount`));
  the HUD adds an aiscast fill credit line under the
  pill (`AIS fill: ≤3 attributions joined " · " (+N)`, or `AIS fill: waiting`
  while connected with none seen yet; visible only while
  `secondary.enabled && connected`); `settings.ts` = the tabbed settings
  MODAL (replaced the right-docked drawer 2026-12-03): scrim + centered
  role=dialog (max 720px / 80vh), opened/closed by the control-row gear,
  Escape, a scrim click, or ×; focus moves in on open and back to the gear
  on close, Tab is trapped, arrow keys traverse the tablist; tabs Map · Filters ·
  Feeds · Boost · Sections · Data (role=tab/tabpanel, selection persisted
  to `radar.settingsTab`, corrupt/absent → Map); the Filters pane IS
  `api.filtersHost` — main mounts the CHROMELESS `createFilters` there
  (no drawer shell/collapse state since 2026-12-03; `radar.drawerCollapsed`
  is dead), panes are display:none
  when inactive — never lazy-created — so `setStats`/`setRegions` keep
  landing while a tab or the whole modal is closed; Feeds hosts the
  `createFeedRate` sliders via the `feedRates` element (main appends them);
  the Sections tab has the "AIS fill" home-tile park/clear control (posts
  `settings.update {homeRegion}`); the Map tab holds the "Map display"
  group, the "Smooth motion" checkbox (→ `opts.setMotion`) + the wave 15
  3D rows ("3D altitude view" checkbox, "Auto exaggeration", 1–20 slider →
  `opts.setAir3d`/`setAir3dExag` — all disabled with the hint on mercator,
  the exaggeration pair also while 3D is off); the Data tab owns storage/
  RAM caps, pins and the usage lines, plus the API keys group (masked
  write-only rows — presence GET at boot labels the placeholders
  saved/not-set, reveal toggle, Save armed by typing, `API_KEY_ROWS`
  signup links (exported; names mirror `server/keys.ts`), per-row
  saved/cleared/save-failed notes carrying the restart truth —
  `loadKeys`/`saveKey` are main-owned fetch seams, the component stores
  nothing); the park
  button renders disabled as "Needs AISCAST_API_KEY" while status
  `secondary.enabled === false` — server-sourced truth re-applied on every
  `setStats`, legacy frames without the field treated as enabled; the
  Boost tab carries the "Traffic boost" group (wave 12: Auto hot zones
  enable, Form-when-≥N 2–10, Auto poll rate 10–120 s, Stand-down select
  0/1/2 — the latter three disabled while auto is off), and the Sections
  tab's "Map sections" group
  arms rectangle drawing per kind (+ ADS-B area / + AIS area,
  `aria-pressed`) and lists regions as chip+label+size rows — row click
  removes, and ADS-B rows carry a chevron (never on AIS rows) revealing the
  per-section boost editor (enable, activation kinds, rate, `~X cr/day`
  via `creditsPerDay`, live `active/idle` badge, section rows also surface
  `Y cr today` in the group title). Settings and filters both merge onto
  the live config from main (single source; `radar.regions`/`radar.zonesCfg`
  each have exactly one writer). `quicksettings.ts` = the wave-22 top-left
  QUICK SETTINGS dropdown (where the pre-modal drawer drew, z-index 19 under
  the modal scrim): gear button, hover-opens (click toggles on coarse
  pointers and keyboards), closes on pointer-leave with a 300 ms grace /
  control re-click / outside click / Escape (focus returns); rows mirror the
  Settings Map tab (basemap, satellite date + Update imagery, blend, the 3D
  rows with mercator gating, smooth motion), labels imported from settings.ts
  so they can't drift — in the 280px panel the satellite-date row stacks its
  label over the controls (`settings-date-row`, style.css panel-scoped; the
  shrinkable label used to ride squished beside the date input) — writes go
  through main-owned shared setters and both surfaces re-sync from the same
  patch; the component owns no state and never
  touches localStorage.
- WS protocol (both ends mirror it, no shared file):
  client → server: `{type:"feed.rate",feed,ms}` (`feed` ∈ hub `FEED_IDS` =
  `["opensky", "ais", "adsblol", "adsbfi"]`; the server clamps `feed.rate`/`ais` to [60000, 600000]
  (default 120000; `AIS_FLUSH_*` in `hub.ts`) — bounds agree with the client
  slider — and ignores non-finite values; a
  new service adds one `feedRate` handler entry in `index.ts` + a slider via
  the `createFeedRate` factory),
  `{type:"timeline.seek",time,seq?}`, `{type:"timeline.live"}`,
  `{type:"aircraft.info",id}` (the optional `seq` is echoed on the reply so the
  client can drop replies from superseded seeks; legacy seq-less replies are
  always applied),
  `{type:"flight.track",id,seq,auto?}` (`auto:false` = manual refresh, exempt
  from the daily auto ledger), `{type:"flight.context",id,seq}` (both carry a
  client-monotonic `seq` bumped on every selection change and refresh wave),
  `{type:"settings.update",patch{storageCapGb?,ramCacheGb?,homeRegion?:{lat,lon}|null}}`
  (`homeRegion` null clears the parked aiscast tile),
  `{type:"ais.tile",lat,lon}` (viewport center; sent from the client's
  moveend 1 s debounce only while status `secondary.enabled` — multiple
  connected browsers are last-writer-wins, by design),
  `{type:"adsb.tile",lat,lon}` (same debounce/gate as `ais.tile` but while
  either fill is enabled — `feeds.adsblol.enabled || feeds.adsbfi.enabled`;
  first aim starts the fills (deferred connect), last-writer-wins,
  memory-only),
  `{type:"zones.config",kinds,boostMs,auto{enabled,createMin,standdownAt},
  sections[{id,kinds,boostMs,b}]}` (boost config v2, full replace; v1 frames
  still valid — the poller materializes today's auto defaults; the hub
  drops the WHOLE frame on SHAPE violations (bad kinds member, malformed
  auto/section structure) and the poller drops value-garbage sections
  one-by-one after `slice(0,6)`; `boostMs` clamped [10 s, 120 s] by the
  poller; no reply frame; re-sent on every change and socket open —
  server state memory-only, last-writer-wins like `ais.tile`),
  `{type:"traffic.watch",on}` (gates the server's 1 Hz `traffic` frames;
  the watcher set is per-socket and the panel re-sends on every open while
  watched — panel-lifecycle since 2026-11-26, never toggled by collapse —
  `ais.tile` lifecycle),
  `{type:"ais.sections",b:[[minLat,minLon],[maxLat,maxLon]]…}` (≤6,
  AIS-kind sections; strict shape validator drops the whole frame; memory-only
  full replace, `b: []` clears; re-sent on every change + socket open —
  `ais.tile` lifecycle, last-writer-wins; aims the aiscast home tile),
  `{type:"traffic.report",down}` (delta browser WAN-down bytes since the
  last report; finite ≥ 0, ≤ 50 MB/report — larger frames die at the hub
  validator, index re-clamps as defense-in-depth; folds into radar DOWN);
  server → client: `{type:"snapshot",craft}`, `{type:"update",upsert,remove}`
  (craft objects carry an optional `icon` — air shape family / sea kind /
  absent in pre-icon snapshots),
  `{type:"status",feeds:{opensky:{lastOkAt,lastError,pollMs,boost?},ais:{connected,enabled,lastError,lastMessageAt,flushMs,secondary:{enabled,connected,lastError,lastMessageAt,attributions,boxes?}},adsblol?,adsbfi?},settings:{storageCapGb,ramCacheGb,cacheUsedBytes,homeRegion},history:{from,to,snapshots},faa:{state,updatedAt,aircraft,lastError},icons:{state,count,updatedAt,lastError},tiles?,sources?,hotzones,serverTime}`
  (icons.state: ready|downloading|failed|absent; `secondary` is non-nullable —
  disabled = `enabled:false` zeroed, never null; `adsblol`/`adsbfi` (wave 22)
  = `AdsbFillStatus {enabled,provider,lastOkAt,lastError,pollMs,dayCount,
  dayBudget,paused}` — disabled = `enabled:false` zeroed, absent on legacy
  frames, every client read `??`-guarded; `homeRegion` is
  `{lat,lon}|null`; `boost` = poller BoostStatus v2
  `{active,count,intervalMs,paused:"credits"|"standdown"|null,zones,
  sectionsActive,sectionsIdle,creditsToday}` — `count` = distinct craft in
  the union of live polled zones, `zones` = live auto count,
  `creditsToday` = cost-weighted zone spend (UTC-day rolled, memory-only —
  restarts at zero); v1 frames lack the new fields (every client read
  `??`-guarded); `boxes` =
  `[[minLat,minLon],[maxLat,maxLon]][]` (≤2, the composed aiscast home+follow
  tiles recomputed at status time — single source with the AIS subscription;
  `[]` when disabled; the client strokes them as `ais-tile-outline`);
  `hotzones` =
  last poll plan: sections (id-asc, active+enabled only) then auto
  (slot-stable), elements `{center,halfW,halfH,count,kind,id,manual?,
  active?}` — auto ids `auto:<slot>`, manual entries carry id+manual+
  active; client paints auto rects, uses manual ids for the row badges;
  `[]` when idle — replaced singular `hotzone` 2026-11-26, no legacy
  field kept),
  `{type:"timeline.state",time,craft,seq?}` (`time:null` = return to live / seek
  error), `{type:"aircraft.info",id,info}` (`info:null` = no data; else
  `{nNumber,year,mfr,model,owner,city,state,source:"db"|"live"}`),
  `{type:"flight.track",id,seq?,path,fetchedAt,source,budget}` (`path` =
  ascending `{t,lat,lon,alt,onGround}` trail points (`alt` **feet**
  end-to-end — history is feet, OpenSky baroAlt meters is converted at
  ingest; the client trims to the current flight via
  `trimToCurrentFlight`), unknown id → `[]`;
  `source`: both|history|opensky|none; `budget` = `{autoLeft,hard}` daily
  ledger remaining — note row in the panel, no HUD item),
  `{type:"flight.context",id,seq?,route}` (`route:null` = none; else
  `{airline,dep,arr,source}` with server-resolved `{icao,iata,name,city,
  country,lat,lon}` airport refs — the client never looks airports up),
   `{type:"traffic",at,bootAt,radar:{up,down,upTotal,downTotal,up24,down24,
   upLife,downLife},device:{…same…}|null,top:[{proc,bytes}]|null}` (1 Hz, only
   while watchers exist; `device`/`top` null on non-mac/degraded — see Traffic
   monitor; `bootAt`/`up24`/`down24`/`upLife`/`downLife` are wave 22 — absent
   on legacy frames, every panel read `??`-guarded, validator unchanged).
- `test/` — 77 files, 1958 tests. Node-environment Vitest; browser-only code
  (canvas/WebGL) goes to `npm run verify:browser` (headless-Chrome WebGL2) for
  GL truth, and the rest to the user in-browser.
