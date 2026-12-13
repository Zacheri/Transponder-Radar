import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import { config } from "./config.js";
import { CraftStore } from "./store.js";
import { OpenSkyPoller } from "./opensky.js";
import { createTokenProvider } from "./opensky-auth.js";
import { AisClient } from "./ais.js";
import { boxesFor, boxEdges, clampCenter, composeTiles, type BoundingBoxes, type TileCenter } from "./ais-tiles.js";
import { Hub, parseClientMessage, TRAFFIC_REPORT_MAX_BYTES, type FeedId, type StatusPayload } from "./hub.js";
import { HistoryRecorder } from "./history.js";
import { PinStore } from "./pins.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { loadSettingsDoc, persistSettingsDoc, toRuntime, type SettingsDoc } from "./settings.js";
import {
  GB,
  WINDOW_CHUNK_ITEMS,
  WINDOW_MAX_BYTES_MAX,
  WINDOW_MAX_BYTES_MIN,
  clampRamCacheGb,
  clampStorageCapGb,
} from "../shared/limits.js";
import { FaaLoader, type FaaProvider, type FaaRecord } from "./faa.js";
import { FaaLookup } from "./faa-lookup.js";
import { createAirports } from "./airports.js";
import { createRoutes, type FlightRoute } from "./routes.js";
import { createTracks } from "./tracks.js";
import { resolveAirIcon } from "./icons.js";
import { IconPack } from "./iconpack.js";
import { loadIconSources } from "./iconpack-sources.js";
import { createTrafficMonitor, type TrafficMonitor } from "./traffic.js";
import { createComposer } from "./compose.js";
import { createAdsbFill, type AdsbPoint } from "./adsb-fill.js";
import { createRawJournal, type RawJournal } from "./rawjournal.js";
import { createTileCache, defaultSources, registerTileRoutes, type TileCache } from "./tilecache.js";
import { createKeysStore, registerKeyRoutes } from "./keys.js";
import { coveredDesignators, packColor, renderCatalog, type CatalogCell } from "./icons-catalog.js";
import type { AirKind, Craft } from "../shared/craft.js";

export interface ServerDeps {
  store?: CraftStore;
  hub?: Hub;
  opensky?: OpenSkyPoller;
  ais?: AisClient;
  aiscast?: AisClient;
  recorder?: HistoryRecorder | null;
  faa?: FaaProvider | null;
  // Icon pack: undefined → default construction (data/icons + pinned sources)
  // + fire-and-forget init(); null → disabled (family icons only; /icons
  // routes return empty). Same idiom as recorder/faa.
  iconPack?: IconPack | null;
  // Defaults point at the live data/ dir; tests pass tmp paths (hermetic).
  settingsFile?: string;
  pinFile?: string;
  // Traffic monitor: undefined → default construction (dataBase/traffic);
  // tests inject stubs (recorders/broadcast under test without spawning
  // netstat/nettop). Always created — feed byte accounting is never off.
  traffic?: TrafficMonitor;
  // Raw per-source WAN journals (spec 2026-12-08 §1): undefined → default
  // construction (dataBase/sources); null → disabled (no journaling).
  rawJournal?: RawJournal | null;
  // ADS-B fills: injected in tests; undefined → env-gated construction.
  adsbLol?: ReturnType<typeof createAdsbFill> | null;
  adsbfi?: ReturnType<typeof createAdsbFill> | null;
  // Tile cache: undefined → default construction (dataBase/tiles + the
  // server-side Carto key); null → disabled (no /tiles routes, zero status).
  tileCache?: TileCache | null;
  // .env file the /settings/keys routes edit in place; defaults to CWD/.env
  // (tests pass a tmp path — the real .env is never touched by a test run).
  envFile?: string;
  // Test seam for the airports/routes/tracks services' downloads (they
  // otherwise reach GitHub/adsbdb/OpenSky); default is the global fetch.
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

const AISCAST_URL = "wss://ais.openwaters.io/v0/stream";

// Wire-shape check for a tile center (settings.update patch objects pass the
// frame validator untouched; this is the field-level gate).
function validCenter(v: unknown): TileCenter | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const c = v as { lat?: unknown; lon?: unknown };
  return typeof c.lat === "number" && Number.isFinite(c.lat) && typeof c.lon === "number" && Number.isFinite(c.lon)
    ? { lat: c.lat, lon: c.lon }
    : null;
}

export async function buildApp(deps: ServerDeps = {}) {
  const log = deps.log ?? ((m: string) => console.log(`[radar] ${m}`));
  // settings/pins paths and the traffic monitor resolve first so every
  // WAN-edge service (icon pack, FAA, poller, AIS, routes…) shares one count() sink.
  const settingsFile = deps.settingsFile ?? resolve(process.cwd(), "data/settings.json");
  const pinFile = deps.pinFile ?? resolve(process.cwd(), "data/history/pins.json");
  const traffic =
    deps.traffic ?? createTrafficMonitor({ dir: join(dirname(settingsFile), "traffic"), log });
  // Raw journals: verbatim WAN bodies per source for the future per-source
  // timeline; fire-and-forget, size-capped, never-throws.
  const rawJournal =
    deps.rawJournal === null
      ? null
      : deps.rawJournal ??
        createRawJournal({
          dir: join(dirname(settingsFile), "sources"),
          maxBytes: config.RAW_JOURNAL_MAX_BYTES,
          log,
        });
  let iconPack: IconPack | null;
  if (deps.iconPack === undefined) {
    iconPack = new IconPack({ dir: resolve(process.cwd(), "data/icons"), sources: loadIconSources(), log, traffic });
    // init() itself never throws (the catch below is defensive). Note that
    // loadIconSources() on the line above is intentionally NOT guarded: a
    // corrupt committed manifest fails the boot on purpose (fail-loud — the
    // file is committed and shape-tested).
    void iconPack.init().catch((e) => log(`iconpack: init failed — family icons only (${e instanceof Error ? e.message : String(e)})`));
  } else {
    iconPack = deps.iconPack;
  }
  const store = deps.store ?? new CraftStore();
  // Multi-source composition (spec 2026-12-08 §2): feeds write tagged views;
  // the composite lands in the store newest-wins, others act as redundancy.
  const composer = createComposer({ store });
  const faaDir = resolve(process.cwd(), "data/faa");
  const faa: FaaProvider | null =
    deps.faa === undefined
      ? new FaaLoader({ dir: faaDir, refreshMs: config.FAA_REFRESH_MS, log, traffic })
      : deps.faa;
  const resolveCraftIcon = (c: Craft): string => {
    const rec = faa?.lookup(c.id) ?? null;
    return resolveAirIcon({
      kind: c.kind as AirKind, // air-only: the poller is air-only, the pass below filters
      callsign: c.callsign,
      faaModel: rec?.model ?? null,
      faaMfr: rec?.mfr ?? null,
      pack: iconPack?.names(),
    });
  };
  // Aircraft polled while the pack was still downloading carry the family
  // fallback; once it turns ready, re-run the same resolution over the store
  // and upsert the changed ones so the hub's batching pushes update frames.
  // Craft with no icon were never stamped by this resolver (e.g. no FAA
  // provider) — leave them for the client's kind fallback.
  iconPack?.onReady(() => {
    const changed: Craft[] = [];
    for (const c of store.all()) {
      if (c.domain !== "air" || c.icon === undefined) continue;
      const icon = resolveCraftIcon(c);
      if (icon !== c.icon) changed.push({ ...c, icon });
    }
    if (changed.length > 0) {
      store.upsert(changed, Date.now());
      log(`iconpack: re-stamped ${changed.length} aircraft with pack icons`);
    }
  });
  const fetchImpl = deps.fetchImpl ?? fetch;
  // One token provider for the poller, the routes fallback (/flights/all)
  // and the track fetch (/tracks/all) — different credit buckets, same token.
  const openskyToken =
    config.OPENSKY_CLIENT_ID && config.OPENSKY_CLIENT_SECRET
      ? createTokenProvider({
          clientId: config.OPENSKY_CLIENT_ID,
          clientSecret: config.OPENSKY_CLIENT_SECRET,
          fetchImpl,
        })
      : undefined;
  const opensky =
    deps.opensky ??
    new OpenSkyPoller({
      pollMs: config.OPENSKY_POLL_MS,
      graceMs: 30000,
      store: composer.feed("opensky"),
      log,
      tokenProvider: openskyToken,
      resolveIcon: faa ? resolveCraftIcon : undefined,
      traffic,
      journal: rawJournal ?? undefined,
    });
  const ais = deps.ais ?? new AisClient({ apiKey: config.AISSTREAM_API_KEY, store: composer.feed("aisstream"), log, traffic, journal: rawJournal ?? undefined });
  const settingsOpts = {
    file: settingsFile,
    envDefaults: {
      storageCapBytes: config.HISTORY_MAX_BYTES,
      ramCacheBytes: config.HISTORY_RAM_CACHE_GB * GB,
    },
    log,
  };
  // `let`: the settings.update handler mutates it live.
  let settingsDoc: SettingsDoc = await loadSettingsDoc(settingsOpts);
  // aiscast fill feed: one 20° home tile — aimed at the largest drawn AIS
  // section (ais.sections frames, spec 2026-11-28 §C), else parked at the
  // settings home region — and one following the viewport center (ais.tile
  // frames). Boxes are recomposed with composeTiles and pushed on every
  // change; the client debounces and rate-caps the outbound subscribe.
  let aisFollow: TileCenter | null = null;
  let aisSections: BoundingBoxes[] = [];
  const aisHome = (): TileCenter | null => validCenter(settingsDoc.homeRegion);
  // Largest-area section wins the home slot; equal areas keep the earlier
  // arrival (stable across frames). The center rides the same clampCenter
  // path as a parked home (composeTiles clamps), so ±80° lat semantics hold.
  const aisSectionsHome = (): TileCenter | null => {
    let best: BoundingBoxes | null = null;
    let bestArea = -1;
    for (const b of aisSections) {
      const [[minLat, minLon], [maxLat, maxLon]] = b;
      const area = (maxLat - minLat) * (maxLon - minLon);
      if (area > bestArea) {
        best = b;
        bestArea = area;
      }
    }
    if (!best) return null;
    const [[aLat, aLon], [bLat, bLon]] = best;
    return { lat: (aLat + bLat) / 2, lon: (aLon + bLon) / 2 };
  };
  const aisAimedHome = (): TileCenter | null => aisSectionsHome() ?? aisHome();
  const aiscast =
    deps.aiscast ??
    new AisClient({
      name: "aiscast",
      url: AISCAST_URL,
      apiKey: config.AISCAST_API_KEY,
      store: composer.feed("aiscast"),
      trackAttribution: true,
      boxesProvider: () => composeTiles(aisAimedHome(), aisFollow).map(boxesFor),
      log,
      traffic,
      journal: rawJournal ?? undefined,
    });
  // Same idiom as the aisstream start guard: an injected client (tests)
  // enables the feed even without a key.
  const aiscastEnabled = Boolean(deps.aiscast || config.AISCAST_API_KEY);
  let aiscastStarted = false;
  // Deferred connect: aiscast connects only once a tile exists (headless with
  // a key and no viewport = zero network; a box-less connection would die to
  // the 3 s subscribe rule anyway). Injected clients share the posture so the
  // gate is testable. aisstream never reaches an empty set (frozen global).
  const pushAisTiles = (): void => {
    if (!aiscastEnabled) return;
    const boxes = composeTiles(aisAimedHome(), aisFollow).map(boxesFor);
    aiscast.setBoxes(boxes);
    if (!aiscastStarted && boxes.length > 0) {
      aiscastStarted = true;
      aiscast.start();
    }
  };
  // ADS-B viewport fills (spec 2026-12-08 §3): point query on the viewport
  // center, aimed by adsb.tile frames (last-writer-wins like ais.tile). Idle
  // until first aimed (never aimed = zero network). adsb.lol only runs with a
  // key; adsb.fi (keyless) is on unless opted out.
  let adsbCenter: AdsbPoint | null = null;
  const fillCommon = {
    center: () => adsbCenter,
    pollMs: config.ADSBFILL_POLL_MS,
    traffic,
    journal: rawJournal ?? undefined,
    log,
  };
  const adsbLol =
    deps.adsbLol ?? (config.ADSBLOL_API_KEY
      ? createAdsbFill({
          ...fillCommon,
          provider: "adsblol",
          apiKey: config.ADSBLOL_API_KEY,
          feed: composer.feed("adsblol"),
          dayBudget: 1000,
        })
      : null);
  const adsbfi =
    deps.adsbfi ?? (config.ADSBFI_ENABLED
      ? createAdsbFill({
          ...fillCommon,
          provider: "adsbfi",
          feed: composer.feed("adsbfi"),
        })
      : null);
  const adsbFillStarted = { adsblol: false, adsbfi: false };
  const aimAdsbFill = (): void => {
    if (!adsbCenter) return;
    for (const fill of [adsbLol, adsbfi]) {
      if (!fill) continue;
      const id = fill.status().provider as "adsblol" | "adsbfi";
      if (!adsbFillStarted[id]) {
        adsbFillStarted[id] = true;
        fill.start();
      }
    }
  };
  const pinStore = new PinStore({ file: pinFile, log });
  await pinStore.init();
  const snapshotCache = new SnapshotCache({ maxBytes: toRuntime(settingsDoc).ramCacheBytes, log });
  let recorder: HistoryRecorder | null =
    deps.recorder === undefined
      ? new HistoryRecorder({
          dir: resolve(process.cwd(), "data/history"),
          snapshotMs: config.HISTORY_SNAPSHOT_MS,
          maxBytes: toRuntime(settingsDoc).storageCapBytes,
          pins: pinStore,
          cache: snapshotCache,
          log,
        })
      : deps.recorder;
  if (recorder) {
    try {
      await recorder.init();
    } catch (e) {
      log(`history: init failed — timeline rewind disabled (${e instanceof Error ? e.message : String(e)})`);
      recorder = null;
    }
  }
  if (faa) void faa.init().catch((e) => log(`faa: init failed — enrichment disabled (${e instanceof Error ? e.message : String(e)})`));
  const faaLookup = faa
    ? new FaaLookup(faa, { cacheFile: join(faaDir, "enrichment.json"), log, traffic })
    : null;
  if (faaLookup) await faaLookup.init();
  // Flight-context services live beside settings.json so tests that pass a
  // tmp settingsFile never touch the live data/ dir.
  const dataBase = dirname(settingsFile);
  // Offline basemap tiles (wave 13 §B, wave 14 §A/§B): the browser fetches
  // /tiles/*, upstream (keyed Carto + keyless GIBS/cloudless) is fetched once
  // and cached under dataBase/tiles. Keys stay server-side.
  const tiles: TileCache | null =
    deps.tileCache === undefined
      ? createTileCache({
          dir: join(dataBase, "tiles"),
          sources: defaultSources(config.CARTO_API_KEY),
          fetchImpl,
          maxBytes: config.TILE_CACHE_MAX_BYTES,
          log,
          traffic,
        })
      : deps.tileCache;
  void tiles?.init().catch((e) => log(`tiles: init failed — ${e instanceof Error ? e.message : String(e)}`));
  const airports = createAirports({ dir: join(dataBase, "airports"), fetchImpl, log, traffic });
  void airports.init().catch((e) => log(`airports: init failed — code-only airport refs (${e instanceof Error ? e.message : String(e)})`));
  const routes = createRoutes({
    airports,
    cacheFile: join(dataBase, "routes", "cache.json"),
    tokenProvider: openskyToken,
    fetchImpl,
    log,
    traffic,
  });
  const tracks = createTracks({
    recorder,
    ledgerFile: join(dataBase, "tracks", "ledger.json"),
    tokenProvider: openskyToken,
    fetchImpl,
    log,
    traffic,
  });
  // Wire copies of the zones being polled right now (design §D, section
  // boost): auto zones keep the legacy shape plus id "auto:<n>"; manual
  // sections ship only while active, with manual/active flags (the poller's
  // zonesStatus already filters). Injected stubs without the getter read as
  // an empty array (old null-passthrough posture).
  const hotzonesWire = () =>
    (opensky.zonesStatus ?? []).map((z) => ({
      center: z.center,
      halfW: z.halfW,
      halfH: z.halfH,
      count: z.count,
      kind: z.kind,
      id: z.id,
      ...(z.manual ? { manual: true } : {}),
      ...(z.active ? { active: true } : {}),
    }));
  const hub =
    deps.hub ??
    new Hub({
      store,
      batchMs: config.BATCH_MS,
      log,
      // Annotated return type: the closure reads hub.aisFlushMs (live slider
      // value) and hub is declared via this very initializer — without the
      // annotation TS infers hub as any (circular reference).
      statusPayload: (): StatusPayload => ({
        feeds: {
          adsblol: adsbLol
            ? adsbLol.status()
            : { enabled: false, provider: "adsblol", lastOkAt: null, lastError: null, pollMs: 0, dayCount: 0, dayBudget: 0, paused: false },
          adsbfi: adsbfi
            ? adsbfi.status()
            : { enabled: false, provider: "adsbfi", lastOkAt: null, lastError: null, pollMs: 0, dayCount: 0, dayBudget: 0, paused: false },
          opensky: opensky.feedStatus,
          ais: {
            connected: ais.isConnected,
            enabled: Boolean(config.AISSTREAM_API_KEY),
            lastError: ais.feedStatus.lastError,
            lastMessageAt: ais.feedStatus.lastMessageAt,
            flushMs: hub.aisFlushMs,
            secondary: {
              enabled: Boolean(config.AISCAST_API_KEY),
              ...aiscast.secondaryStatus,
              // Same inputs pushAisTiles subscribes with (aimed home + follow),
              // recomputed at status time — single source of truth per ruling.
              boxes: aiscastEnabled ? composeTiles(aisAimedHome(), aisFollow).map(boxesFor).map(boxEdges) : [],
            },
          },
        },
        history: recorder
          ? recorder.status()
          : { from: null, to: null, snapshots: 0, usedBytes: 0, pinnedBytes: 0, snapshotMs: config.HISTORY_SNAPSHOT_MS },
        settings: {
          storageCapGb: settingsDoc.storageCapGb,
          ramCacheGb: settingsDoc.ramCacheGb,
          cacheUsedBytes: snapshotCache.usedBytes(),
          homeRegion: aisHome(),
        },
        pins: pinStore.all(),
        staleMs: config.STALE_MS,
        faa: faa?.status() ?? { state: "loading", updatedAt: null, aircraft: 0, lastError: null },
        icons: iconPack ? iconPack.status() : { state: "absent", count: 0, updatedAt: null, lastError: null },
        // Zero-value when the cache is disabled (legacy-frame rule applies:
        // the field is optional and has no client consumer yet).
        tiles: tiles ? tiles.status() : { state: "off", bytes: 0, files: 0, confirmedDates: 0, placeholdersRefused: 0, placeholdersPurged: 0, routes: { attempts: 0, hits: 0, misses: 0 } },
        sources: (() => {
          if (!rawJournal) return null;
          const s = rawJournal.stats();
          return { journalBytes: s.bytes, journalFiles: s.files, journalRefused: s.refused };
        })(),
        hotzones: hotzonesWire(),
      }),
    });

  const feedRate: Record<FeedId, (ms: number) => void> = {
    opensky: (ms) => opensky.setPollInterval(ms),
    ais: (ms) => hub.setAisFlushMs(ms),
    adsblol: (ms) => adsbLol?.setPollMs(ms),
    adsbfi: (ms) => adsbfi?.setPollMs(ms),
  };

  // traffic.watch bookkeeping: sockets that asked for traffic frames. A
  // socket counts at most once (watch(true) idempotent per connection);
  // close/watch(false) remove it and decrement the monitor. The Set drives
  // the 1 Hz sends — frames go to WATCHERS ONLY (spec ruling 3), never to
  // the whole hub client set.
  const trafficWatchers = new Set<any>();

  const app = Fastify({ logger: false });
  await app.register(websocket);

  app.get("/ws", { websocket: true }, (socket) => {
    const ws = socket as any;
    hub.attach(ws);
    ws.on("close", () => {
      if (trafficWatchers.has(ws)) {
        trafficWatchers.delete(ws);
        traffic.watch(false);
      }
    });
    ws.on("message", (data: Buffer | string) => {
      const msg = parseClientMessage(data.toString());
      if (!msg) return;
      const reply = (obj: unknown) => {
        if (ws.readyState !== ws.OPEN) return;
        try {
          ws.send(JSON.stringify(obj));
        } catch {
          /* socket closed mid-send */
        }
      };
      switch (msg.type) {
        case "feed.rate":
          feedRate[msg.feed]?.(msg.ms);
          break;
        case "traffic.watch":
          if (msg.on) {
            if (!trafficWatchers.has(ws)) {
              trafficWatchers.add(ws);
              traffic.watch(true);
            }
          } else if (trafficWatchers.delete(ws)) {
            traffic.watch(false);
          }
          if (traffic.watchers() > 0) startTrafficTick();
          break;
        case "traffic.report": {
          // Validator caps the frame; clamp again so the monitor sink stays total.
          const down = Number.isFinite(msg.down) && msg.down > 0 ? Math.min(msg.down, TRAFFIC_REPORT_MAX_BYTES) : 0;
          if (down > 0) traffic.addBrowserDown(down);
          break;
        }
        case "ais.tile": {
          if (!aiscastEnabled) break;
          aisFollow = { lat: msg.lat, lon: msg.lon };
          pushAisTiles();
          break;
        }
        case "adsb.tile": {
          // ADS-B fill aim (spec 2026-12-08 §3): last-writer-wins, starts the
          // fills on first aim (ais.tile deferred-connect posture).
          if (!adsbLol && !adsbfi) break;
          adsbCenter = { lat: msg.lat, lon: msg.lon };
          aimAdsbFill();
          break;
        }
        case "ais.sections":
          // Drawn AIS sections (spec 2026-11-28 §C): full replace, stored
          // verbatim (the hub validated the frame), memory-only,
          // last-writer-wins, `b: []` clears; no reply frame (ais.tile posture).
          aisSections = msg.b;
          pushAisTiles();
          break;
        case "zones.config":
          // Full replace, no reply frame (ais.tile posture); shape validation
          // is the hub's, clamping and per-section drops the poller's. v1
          // frames simply omit auto/sections (poller defaults apply).
          opensky.setZonesConfig({
            kinds: msg.kinds as AirKind[],
            boostMs: msg.boostMs,
            auto: msg.auto,
            sections: msg.sections?.map((s) => ({ ...s, kinds: s.kinds as AirKind[] })),
          });
          break;
        case "timeline.seek": {
          const r = recorder;
          if (!r) break;
          const seq = msg.seq ?? 0;
          void r.seek(msg.time).then(
            (res) => reply({ type: "timeline.state", seq, time: res.time, craft: res.craft }),
            (e: unknown) => {
              log(`history: seek failed: ${e instanceof Error ? e.message : String(e)}`);
              reply({ type: "timeline.state", seq, time: null, craft: [] });
            },
          );
          break;
        }
        case "timeline.live":
          reply({ type: "snapshot", craft: store.all() });
          break;
        case "settings.update": {
          const p = msg.patch;
          // Finite fields only; non-finite/absent fields are left untouched.
          if (typeof p.storageCapGb === "number" && Number.isFinite(p.storageCapGb)) {
            settingsDoc.storageCapGb = clampStorageCapGb(p.storageCapGb);
          }
          if (typeof p.ramCacheGb === "number" && Number.isFinite(p.ramCacheGb)) {
            settingsDoc.ramCacheGb = clampRamCacheGb(p.ramCacheGb);
          }
          // homeRegion: explicit null clears; a finite {lat,lon} object is
          // clamped and stored; anything else leaves the field untouched.
          if ("homeRegion" in p) {
            const before = JSON.stringify(aisHome());
            if (p.homeRegion === null) settingsDoc.homeRegion = null;
            else {
              const c = validCenter(p.homeRegion);
              if (c) settingsDoc.homeRegion = clampCenter(c);
            }
            if (JSON.stringify(aisHome()) !== before) pushAisTiles();
          }
          // All idempotent, so an empty patch is a harmless no-op.
          recorder?.setCap(toRuntime(settingsDoc).storageCapBytes);
          snapshotCache.resize(toRuntime(settingsDoc).ramCacheBytes);
          void persistSettingsDoc(settingsOpts, settingsDoc).catch((e) =>
            log(`settings: persist failed: ${e instanceof Error ? e.message : String(e)}`),
          );
          break;
        }
        case "pin.add": {
          const r = recorder;
          if (!r) break;
          const range = r.range();
          if (range.from == null || range.to == null) break;
          const pin = pinStore.add(msg.from, msg.to, { from: range.from, to: range.to });
          if (pin) reply({ type: "pins", pins: pinStore.all() });
          break;
        }
        case "pin.remove": {
          const p = pinStore.remove(msg.id);
          if (p) reply({ type: "pins", pins: pinStore.all() });
          break;
        }
        case "timeline.window": {
          const r = recorder;
          if (!r) break;
          const maxBytes = Math.min(WINDOW_MAX_BYTES_MAX, Math.max(WINDOW_MAX_BYTES_MIN, msg.maxBytes));
          void r
            .window(msg.from, msg.to, msg.stride, maxBytes)
            .then((items) => {
              if (items.length === 0) {
                reply({ type: "timeline.window.chunk", seq: msg.seq, items: [], done: true, reachedTo: null });
                return;
              }
              for (let i = 0; i < items.length; i += WINDOW_CHUNK_ITEMS) {
                const slice = items.slice(i, i + WINDOW_CHUNK_ITEMS);
                const last = i + slice.length === items.length;
                reply({
                  type: "timeline.window.chunk",
                  seq: msg.seq,
                  items: slice.map((it) => ({ ts: it.ts, b64: it.gz.toString("base64") })),
                  done: last,
                  reachedTo: last ? slice[slice.length - 1].ts : null,
                });
              }
            })
            .catch((e) => log(`history: window failed: ${e instanceof Error ? e.message : String(e)}`));
          break;
        }
        case "aircraft.info": {
          const provider = faa;
          if (!provider) break;
          const craft = store.get(msg.id);
          void (async () => {
            let info: (FaaRecord & { source: "db" | "live" }) | null = null;
            const db = provider.lookup(msg.id);
            if (db) info = { ...db, source: "db" };
            else if (craft && faaLookup) info = await faaLookup.lookup(craft);
            reply({ type: "aircraft.info", id: msg.id, info });
          })();
          break;
        }
        case "flight.context": {
          const craft = store.get(msg.id);
          const seq = msg.seq ?? 0;
          void (async () => {
            // Absent/sea ids echo empty before the ladder runs (no lookups
            // for ids we do not know); the callsign always comes from the
            // store, never from the client frame.
            let route: FlightRoute | null = null;
            if (craft && craft.domain !== "sea") {
              route = await routes.get({ id: msg.id, callsign: craft.callsign });
            }
            reply({ type: "flight.context", id: msg.id, seq, route });
          })().catch((e) => log(`flight.context: ${msg.id} failed (${e instanceof Error ? e.message : String(e)})`));
          break;
        }
        case "flight.track": {
          const craft = store.get(msg.id);
          const seq = msg.seq ?? 0;
          void (async () => {
            if (!craft || craft.domain === "sea") {
              // Same empty echo the service gives for a never-fetched craft;
              // the live gate budget (an unknown id spends nothing, but the
              // note must match what the next real reply reports).
              reply({
                type: "flight.track",
                id: msg.id,
                seq,
                path: [],
                fetchedAt: 0,
                source: "none",
                budget: await tracks.budget(),
              });
              return;
            }
            const res = await tracks.get(msg.id.toLowerCase(), msg.auto ?? true);
            reply({ type: "flight.track", id: msg.id, seq, ...res });
          })().catch((e) => log(`flight.track: ${msg.id} failed (${e instanceof Error ? e.message : String(e)})`));
          break;
        }
        default:
          break;
      }
    });
  });

  app.get("/health", async () => ({
    ok: true,
    craft: store.size,
    clients: hub.clientCount,
  }));

  // Icon-pack routes — registered before the fastifyStatic dist fallback
  // below so /icons/* is always answered by the API (pack disabled included),
  // not by the SPA shell's static fallback.
  // Resolvable names only (index minus vetoed) — the client loader uses this
  // to decide what to fetch; a vetoed name would 404 on /icons/:name. The
  // catalog route keeps the full index (vetoed cells stay visible there).
  app.get("/icons/list", async () => {
    const s = iconPack?.status();
    return {
      // Client raster-cache key: stable while the pack is unchanged, new on
      // every (re)download/repin (updatedAt bumps) and on veto count shifts.
      version: `${s?.updatedAt ?? 0}:${s?.count ?? 0}`,
      entries: (iconPack?.entries() ?? [])
        .filter((e) => iconPack && !iconPack.isVetoed(e.name))
        .map((e) => ({
          name: e.name,
          style: e.style,
          crop: e.crop,
          rot: e.rot,
          th: e.th,
          color: packColor(e.name, e.source),
        })),
    };
  });

  app.get("/icons/catalog", async (_req, reply) => {
    const pack = iconPack;
    const cells: CatalogCell[] = (pack?.entries() ?? []).map((e) => {
      const cell: CatalogCell = {
        name: e.name,
        title: e.title,
        license: e.license,
        style: e.style,
        color: packColor(e.name, e.source),
        vetoed: pack?.isVetoed(e.name) ?? false,
        crop: e.crop,
        rot: e.rot,
      };
      const f = pack?.fileBytes(e.name);
      if (f) {
        if (e.style === "gapfill") cell.pngDataUrl = `data:${f.contentType};base64,${f.bytes.toString("base64")}`;
        else cell.svg = f.bytes.toString("utf8");
      }
      return cell;
    });
    let staticIcons: { name: string; svg: string; color: string | null }[] = [];
    try {
      const staticDir = resolve(process.cwd(), "src", "assets", "icons");
      staticIcons = readdirSync(staticDir)
        .filter((f) => f.endsWith(".svg"))
        .sort()
        .map((f) => {
          const svg = readFileSync(join(staticDir, f), "utf8");
          const m = /fill="#([0-9a-fA-F]{6})"/.exec(svg);
          return { name: f.slice(0, -4), svg, color: m ? `#${m[1]}` : null };
        });
    } catch {
      staticIcons = [];
    }
    let gaps: { designator: string; title: string }[] = [];
    try {
      // Resolver-based coverage: a gapTarget is covered when a rule from
      // EITHER table points at a pack name present in the index.
      const covered = coveredDesignators(new Set(pack?.names() ?? []));
      gaps = loadIconSources().gapTargets.filter((g) => !covered.has(g.designator));
    } catch (e) {
      log(`iconpack: catalog gap list unavailable (${e instanceof Error ? e.message : String(e)})`);
    }
    return reply.type("text/html").send(renderCatalog({ cells, staticIcons, gaps }));
  });

  // Pack files are immutable while the process runs, so a per-name etag
  // (sha256 of the served bytes) can be memoized forever.
  const iconEtags = new Map<string, string>();
  app.get("/icons/:name", async (req, reply) => {
    const name = String((req.params as { name: string }).name);
    const f = iconPack?.fileBytes(name);
    if (!f) return reply.code(404).send({ error: "unknown icon" });
    let etag = iconEtags.get(name);
    if (etag === undefined) {
      etag = `"${createHash("sha256").update(f.bytes).digest("hex")}"`;
      iconEtags.set(name, etag);
    }
    reply.header("ETag", etag);
    reply.header("Cache-Control", "public, max-age=86400");
    const inm = req.headers["if-none-match"];
    if (inm !== undefined && inm.split(",").some((t) => t.trim() === etag)) return reply.code(304).send();
    return reply.type(f.contentType).send(f.bytes);
  });

  // API keys (Settings Data tab, 2026-12-09): presence + in-place .env edits.
  // Answers are booleans only — never values, never lengths; the log names
  // keys, never their contents.
  registerKeyRoutes(
    app,
    createKeysStore({ envFile: deps.envFile ?? resolve(process.cwd(), ".env") }),
    log,
  );

  // Offline basemap tiles — registered before the fastifyStatic fallback
  // below, same order rule as /icons/*.
  if (tiles) registerTileRoutes(app, tiles);

  const dist = resolve(process.cwd(), "dist");
  if (existsSync(dist)) {
    await app.register(fastifyStatic, { root: dist });
  } else {
    log("dist/ not found — run `npm run build` (API + WS only)");
  }

  const sweeper = setInterval(() => {
    store.sweep(Date.now(), config.STALE_MS, config.REMOVE_MS);
    composer.sweep(Date.now());
  }, 5000);

  hub.start();
  // Traffic: sample + send at a fixed 1 Hz to the WATCHER SET only (spec
  // ruling 3 — never a hub-wide broadcast), and only while at least one
  // client watches: zero work (and zero /ws egress) otherwise.
  let trafficTick: NodeJS.Timeout | null = null;
  const startTrafficTick = (): void => {
    if (trafficTick || traffic.watchers() === 0) return;
    trafficTick = setInterval(() => {
      if (traffic.watchers() === 0) return; // belt: no watchers, no sample
      const data = JSON.stringify({ type: "traffic", ...traffic.sample() });
      for (const w of trafficWatchers) {
        if (w.readyState !== w.OPEN) continue;
        try {
          w.send(data);
        } catch {
          /* socket closed mid-send; the close listener unregisters it */
        }
      }
    }, 1000);
    trafficTick.unref(); // the 1 Hz timer must not hold the process open
  };
  traffic.start();
  startTrafficTick();
  recorder?.start(() => store.all());
  // Compaction pass: once at boot (init succeeded), then hourly; errors logged only.
  const runCompact = () =>
    recorder
      ?.compact()
      .catch((e) => log(`history: compact failed: ${e instanceof Error ? e.message : String(e)}`));
  if (recorder) runCompact();
  const compactTimer = recorder ? setInterval(runCompact, 3_600_000) : null;
  opensky.start();
  if (deps.ais || config.AISSTREAM_API_KEY) ais.start();
  else log("ais: AISSTREAM_API_KEY not set — vessel feed disabled");
  if (aiscastEnabled) pushAisTiles(); // connects on the first non-empty tile
  else log("aiscast: AISCAST_API_KEY not set — vessel fill feed disabled");

  const stop = async () => {
    clearInterval(sweeper);
    if (compactTimer) clearInterval(compactTimer);
    if (trafficTick) clearInterval(trafficTick);
    hub.stop();
    traffic.stop();
    await rawJournal?.stop();
    recorder?.stop();
    faa?.stop();
    faaLookup?.stop();
    routes.stop();
    opensky.stop();
    ais.stop();
    aiscast.stop();
    adsbLol?.stop();
    adsbfi?.stop();
    await app.close();
  };

  return { app, stop, store, hub, opensky, ais };
}

export function main(): void {
  let stop: (() => Promise<void>) | null = null;
  buildApp()
    .then(({ app, stop: appStop }) => {
      stop = appStop;
      return app.listen({ port: config.PORT, host: "127.0.0.1" }).then(() => {
        console.log(`[radar] backend on :${config.PORT}`);
        console.log(`[radar] open http://127.0.0.1:${config.PORT}`);
      });
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
  const shutdown = () => {
    if (!stop) return process.exit(0);
    void stop().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain =
  process.argv[1] != null && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) main();
