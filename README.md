# Transponder Radar

A local, browser-based live world map of **aircraft** (ADS-B via OpenSky) and
**vessels** (AIS via aisstream.io). Per-kind icons, a click-to-open detail
panel, a kind filter drawer, a live aircraft poll-rate slider, and a timeline
scrubber that rewinds the map back in time. For US-registered aircraft the
detail panel also shows make/model, year, and registered owner from the FAA
registry.

## Setup

1. `npm install`
2. `cp .env.example .env` — optional: every key below can also be pasted
   into **Settings → Data → API keys** in the app (the gear icon), which
   writes the `.env` lines for you; changing a key there takes effect after
   a restart of `npm run dev`.
3. `npm run dev`
4. Open <http://localhost:1738>. Aircraft work without any key at the
   anonymous OpenSky tier (400 credits/day — roughly 100 globe polls, then
   429s until midnight UTC); vessels need an AIS key.
5. Add the keys you have (see **Keys** below) and restart.

The first start also downloads the FAA aircraft registry in the background
(~73 MB; refreshed automatically) to power the aircraft type/owner panel rows.

## Keys

What each key is, how you acquire it, and what its free tier allows. All of
them are optional individually — each unlocks exactly one feature — and all
are entered under Settings → Data (or pasted into `.env`).

| Key | Feature | How you get it | Free-tier limits |
| --- | --- | --- | --- |
| `OPENSKY_CLIENT_ID` + `OPENSKY_CLIENT_SECRET` | authenticated aircraft feed | Register at <https://opensky-network.org> (confirm the e-mail), open **My OpenSky → API clients**, create a client, copy `client_id` + `client_secret` (the downloadable `credentials.json` holds the same pair). Both values are required. | Standard tier: 4,000 credits/day for `/states/*`. A full-globe poll costs 4 credits → ~1,000 polls/day, so the 90 s default (3,840) sustains 24/7. Anonymous (no key): 400 credits/day and a ~10,000-aircraft cap; the client removes both. Feeder 8,000/day. |
| `AISSTREAM_API_KEY` | primary vessels feed | **No longer acquirable:** aisstream.io closes on 31 Dec 2026 — it stopped issuing keys, and existing keys stop working on that date. | (Historic) 3 subscribed connections per account, 3 open connections per IP; uncompressed connections get silent per-user bandwidth drops. Use the aiscast key below — the app runs both feeds. |
| `AISCAST_API_KEY` | vessels fill feed (aimed tiles) | Create a free account at <https://ais.openwaters.io> → **Account → AIS tokens** → create a token (never expires). | Personal tier: 2 concurrent streams, 50 msg/s each, ≤400 sq° subscribed area (the app's two aimed 20°×20° tiles fit exactly), 50 followed MMSIs, non-commercial. Feeding a receiver earns higher tiers. |
| `ADSBLOL_API_KEY` | aircraft fill feed (viewport) | Mint at <https://adsb.lol/mmb>: an anonymous key needs no account (one puzzle, valid 30 days); the request form at <https://www.adsb.lol/request> issues the adhoc key. | Anonymous 500 req/day; adhoc key 1,000/day (what the app budgets); feeders 7,200/day. Keyless is 500/day per IP anyway. ODbL — the HUD links the attribution. The keyless adsb.fi fill (10,000/day) also runs unless `ADSBFI_ENABLED=0`. |
| `CARTO_API_KEY` | Carto dark basemap + label overlay | <https://carto.com/basemaps/apikey> — an e-mail address, no account needed; the key arrives in your inbox within a minute (dashboard sign-in is also e-mail-link, no password). | 5M tile requests/month free (non-commercial, counted per calendar month across your keys); commercial free to 1M/month. Attribution must stay visible. Without a key (or if invalid) the map falls back to OpenFreeMap dark — no key needed. |

## Production

`npm run build && npm start` — the backend serves the built frontend from
`dist/` plus the API + WS on one port. Open <http://127.0.0.1:2001>.

## Scripts

| Command             | What it does                                |
| ------------------- | ------------------------------------------- |
| `npm run dev`       | Backend (`:2001`) + frontend (`:1738`)      |
| `npm test`          | Unit + integration tests (Vitest)           |
| `npm run typecheck` | `tsc --noEmit`                              |
| `npm run build`     | Production frontend build → `dist/`         |
| `npm start`         | Serves `dist/` + API + WS on `:2001` (prod) |

## How it works

A single Node backend (Fastify + `ws`) polls OpenSky and subscribes to
aisstream.io, normalizes both into one `Craft` model, keeps an in-memory store,
and pushes a snapshot + ~1Hz deltas to the browser over WebSocket. The browser
(Vite + vanilla TS + MapLibre GL JS) renders all craft as a GeoJSON source with
data-driven icon/label layers.

- **Aircraft** = ADS-B (OpenSky `states/all`, OAuth2 client-credentials;
  polled every `OPENSKY_POLL_MS` — default 120 s to stay inside the
  4,000-credit/day budget; the HUD slider changes it live).
- **Vessels** = AIS (aisstream.io, free key).
- Stale craft dim after 2 min; removed after 10 min. Air craft missing from a
  fresh OpenSky snapshot are pruned after a 30 s grace.

## Timeline rewind

The server's live craft store is snapshotted to `data/history/` as a gzipped
JSON file every `HISTORY_SNAPSHOT_MS` (default 60 s). The bottom timeline bar
scrubs the map back in time (aircraft **and** vessels); while rewound the HUD
shows the replayed time with a `REPLAY` badge, and the LIVE button returns to
now. History is evicted oldest-first beyond `HISTORY_MAX_BYTES` (default 10 GB)
and survives restarts.

## Aircraft type & owner (FAA)

Clicking a US-registered aircraft shows its make/model (to subvariant),
year, and registered owner. Source: the FAA's daily bulk "Releasable Aircraft
Database" (~73 MB zip → ~200 MB in `data/faa/`, refreshed every
`FAA_REFRESH_MS`). Aircraft missing from the bulk DB (e.g. registered after
the last refresh) are resolved on click via the FAA N-number lookup, cached in
`data/faa/enrichment.json`. Non-US aircraft — or records the FAA redacts —
show "—".

## Data directory

`data/` (gitignored) holds `faa/` (registry cache + enrichment cache) and
`history/` (timeline snapshots). Delete it to reset all cached data.

## Layout

- `shared/craft.ts` — the `Craft` model + 14 kinds (imported by both sides).
- `server/` — config, classify, normalize, store, opensky, ais, hub, history
  (timeline snapshots), faa (FAA bulk registry), faa-lookup (per-click
  N-number fallback), bootstrap.
- `src/` — map, data (store/ws/features/filter/replay), ui
  (panel/filters/hud/timeline/pollrate), icons.
- `test/` — Vitest unit + integration (stub feeds → full pipeline).
