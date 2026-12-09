# Multi-source feeds + deep-zoom satellite (wave 22, spec)

User rulings (2026-12-08): add Esri + USGS satellite; add adsb.lol (free key)
and a keyless redundancy; archive FULL RAW frames from every ADS-B/AIS
source for a future per-source timeline. All sources free-tier; keys via
`.env`; the composed (newest-wins) stream is what the timeline replays today.

## Source facts (verified 2026-12-08/09)

- **adsb.lol** — `api.adsb.lol/v2/point/{lat}/{lon}/{radiusNm}`, header
  `x-api-key` (mint at adsb.lol/mmb). Keyless 500 req/day/IP; free key 1,000/day.
  429 carries `Retry-After`. ODbL 1.0 — attribution required in the UI.
  Response `{"ac":[...]}` readsb-flavored fields (hex, flight, t, r, alt_baro,
  gs, track, lat, lon, baro_rate, category, seen). Live-verified: keyless
  point query returns real data. Full-globe `?all` remains feeder-gated
  (memory #50 re-confirmed) — adsb.lol is therefore a VIEWPORT-fill source.
- **adsb.fi opendata** — `opendata.adsb.fi/api/v3/lat/{lat}/lon/{lon}/dist/{dist}`
  (dist ≤ 250 nm; the v2 point form 400s — v3 is the documented new shape,
  live-verified keyless 2026-12-09 returning readsb-flavored `{"ac":[...]}`),
  keyless, 1 req/s (4xx/429 count toward the limit — never fire on error).
  Public endpoints are point/mil/hex only; snapshot is feeder-gated. Second
  viewport-fill / redundancy source, used when no adsb.lol key is configured.
  Terms: personal non-commercial + cite "adsb.fi" with link (attribution row).
- **adsb.no** — api host did not resolve 2026-12-08; DROP (superseded by adsb.fi).
- **Esri World Imagery** — `server.arcgisonline.com/ArcGIS/rest/services/
  World_Imagery/MapServer/tile/{z}/{y}/{x}` (y BEFORE x), JPEG, live z19,
  keyless. Attribution required: "Imagery © Esri, Maxar, Earthstar Geographics".
  Esri's free-for-non-production terms match this app's local/non-commercial
  posture (same ruling class as cloudless CC BY-NC-SA).
- **USGS The National Map** — `basemap.nationalmap.gov/arcgis/rest/services/
  USGSImageryOnly/MapServer/tile/{z}/{y}/{x}` (SINGULAR host — the plural
  spelling has no DNS record; corrected at implementation, live-verified
  2026-12-09), US-only, ~z20,
  public domain. REFUSES non-browser User-Agent → the server proxy must send a
  browser UA for this source only.

## Architecture

### 1. Per-source raw archiving — `server/rawjournal.ts`
- `createRawJournal(dir, opts)` — append-only journer:
  `write(sourceId, payload)` → gzip → `data/sources/<sourceId>/<ms>.jsonl.gz`
  one file per poll/receive tick, each line `{at, raw}` (upstream body or
  AIS message batch, verbatim).
- Own size cap (`RAW_JOURNAL_MAX_BYTES`, default 2 GB total, evict oldest
  file first — HistoryRecorder/TILE_CACHE_MAX_BYTES idiom), UTC-day rolled
  directory listing, never-throws (disk trouble logs once, counts in status).
- Wired at every WAN ingest seam beside `traffic.count`: OpenSky poll,
  aisstream, aiscast, adsb.lol, adsb.fi. AIS streams journal per flush window
  (~5 s batches), not per message, to keep file count sane.
- Purpose: (a) future per-source timeline; (b) offline replay/debug. NOT
  read by today's timeline — today's playback keeps the composed
  HistoryRecorder stream untouched.

### 2. Composition — `server/compose.ts`
- `createComposer({ staleMs, log })` holds `Map<craftId, Map<sourceId,
  sighting>>`; a sighting is a normalized partial Craft + `seenAt` + source.
- `ingest(sourceId, crafts[])` — upsert per (id, source); returns the composite
  deltas `{ upsert: Craft[], remove: string[] }` for the store/hub:
  - composite per id = sighting with the greatest `seenAt` (tie → source
    priority opensky > adsblol > adsbfi > aisstream > aiscast);
  - a composite is removed when ALL its sources go stale (per-source stale:
    air 3 min — matches feeds.ais ruling #6 shape; aiscast fill keeps its own
    sweep today — folded in the same way);
  - OpenSky's existing sweep semantics stay authoritative for ids it covers:
    an id only opensky ever saw prunes exactly as before (composer sits IN
    FRONT of CraftStore, not replacing its prune math — CraftStore still
    prunes what stops being refreshed; composer simply always upserts with
    the freshest view).
- Craft gains optional `src?: FeedId` (provenance of the winning sighting) —
  HUD/traffic-style consumers only; icon/feature code untouched.
- FAA enrichment, icon resolution, credits: unchanged (they run on composite
  upserts as today, keyed by id regardless of source).

### 3. New ADS-B fill client — `server/adsb-fill.ts`
- `createAdsbFill({ provider: "adsblol" | "adsbfi", key?, tileProvider,
  setPollMs, onCrafts, log })` — mirrors the aiscast AIS fill exactly:
  viewport-tiled (client sends its center like `ais.tile`; NEW frame
  `adsb.tile {lat,lon}` reuse of the 1 s moveend debounce), one 250 nm point
  query per tick, default 10 s interval (slider 5–120 s).
- Quota gate (memory-only, UTC-day, OpenSky `creditsToday` idiom): budget
  500/day keyless, 1,000 with key; exhaustion pauses until tomorrow, HUD
  shows `ADSB fill paused`; a 429 honors Retry-After before exponential.
- Normalizes readsb/ADSBx fields → Craft (callsign trim, alt_baro ft, gs kt,
  track→heading, category→kind hints where the classifier doesn't speak);
  ids by icao24 hex → same id space as OpenSky → automatic dedupe.
- Attribution line under the existing aiscast line: `ADSB: adsb.lol` (ODbL).

### 4. Wiring, protocol, sliders
- `buildApp`: composer between every feed and the store; rawJournal at all
  five ingest edges; status frame gains `feeds.adsblol`/`feeds.adsbfi`
  `{enabled,connected-like,lastOkAt,lastError,pollMs,dayCount,budget}` and
  `sources:{journalBytes,journalFiles}`.
- `feed.rate` `FEED_IDS` += `adsblol`, `adsbfi`; each gets a labeled
  `createFeedRate` slider ("ADSB fill (adsb.lol)" etc.) beside Aircraft/Ship
  updates; sliders render disabled when the source is unconfigured
  (no key AND keyless budget policy off).
- `.env(.example)`: `ADSBLOL_API_KEY` (optional). Keyless adsb.fi is ON by
  default (1 req/s, viewport-point only → ~≤350 req/day at default rate),
  toggle `ADSBFI_ENABLED=0` opts out.
- Client: nothing renders `src` yet (future per-source timeline UI); the HUD
  feed pill appends ` · lol 12s` when a fill is live (segment-conditional,
  existing HUD idiom).

### 5. Deep-zoom satellite sources
- `defaultSources` += `esri` (jpg, z19, keyless, browser-OK UA, attribution
  string) and `usgs` (jpg, z20, keyless, BROWSER_UA flag → proxy sets a
  browser User-Agent header for its upstream fetch; source gains optional
  `ua?: "browser"`).
- `radar.basemap` += `esri | usgs`; both join the SATELLITE family: skip the
  carto probe, render via `satelliteStyle` (full opacity + label overlay at
  blend<100), date row hidden (undated sources, like cloudless), attribution
  in the Map tab row group. usgs outside the US renders tiles-not-found →
  honest `no imagery` behavior already proven by the GIBS watchdog's 502 path
  (raster-fade 0 + never setTiles churn still apply).
- Settings basemap select gains the two options; quick settings mirrors for
  free (its select imports the shared options list).

## Rollout (implementation order — each step ships through the full gate)
1. ✅ rawJournal + wiring at existing edges — commit 12dcb18.
2. ✅ esri + usgs tile sources + basemap choices — commit a0744dc (USGS host
   corrected to the singular `basemap.nationalmap.gov`; live tiles verified).
3. ✅ Composer behind existing feeds (behavior-preserving; full matrix:
   newest-wins, priority ties, pruneAir hold/fallback, reap) — commit 7c9aef6.
4. ✅ adsb-fill (adsb.fi default, adsb.lol when key present) + viewport point
   polling + quota gate + sliders + attribution — commit 2c059ef (both
   providers live-verified 2026-12-09 — same aircraft returned by each).
5. ✅ Status/HUD surfaces + docs fold — final docs commit of this wave.

## Non-goals (this wave)
- Per-source timeline playback UI (future wave; today's journal is its feed).
- AIS third source — ruled 2026-12-09 after evaluating AISHub: its free API
  is give-and-get (key requires sharing a receiver station), 1 req/min, and
  AISHub is exactly the network aiscast already aggregates (verified
  2026-11-20) — a direct feed re-pulls the same data through a worse door.
  MarineTraffic/VesselFinder/MyShipTracking are paid. Free AIS = aisstream +
  aiscast; revisit only if a genuinely open stream appears.
- Storing raw on the composed recorder (separate trees on purpose).
