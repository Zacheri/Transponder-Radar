import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { TrafficCounter } from "./traffic.js";
import { stitchTile, type StitchDeps } from "./patch-composite.js";
import type { GranuleIndex, GranuleSensor } from "./gibs-granules.js";
import type { PatchCodecs } from "./patch-codecs.js";

// Wave 13 §B — offline basemap tile cache; wave 14 §A/§B — generalized from one
// upstream to a source registry (carto, gibs, cloudless). The browser never
// talks to an upstream: GET /tiles/<source>/[<date>/]<z>/<x>/<y>.<ext> streams
// through the cache at data/tiles/<source>/<date|static>/<z>/<x>/<y>.<ext>, so
// a viewport that has loaded once reloads without internet and API keys never
// ship to the client. One shared atime-LRU index and byte cap for every source
// (HistoryRecorder.evict pattern). Pre-wave-14 flat files (<z>/<x>/<y>.png)
// are adopted into the index as carto/static at init — no on-disk migration;
// new writes always land in the namespaced layout.

export interface TileSource {
  /** Upstream tile URL; validated date passed for cacheDates sources.
   * Router sources are never fetched directly — they pass a thrower. */
  url: (z: number, x: number, y: number, date?: string) => string;
  /** Served extension; a request carrying a different one is 404 — never sniffed. */
  ext: "png" | "jpg";
  /** Above this the source has no tiles: 404 like a missing tile, upstream untouched. */
  maxzoom: number;
  /** true → tiles are addressed by a URL date and cached under it (GIBS). */
  cacheDates?: boolean;
  /** Present = the upstream needs a key; empty key → 503/off, never fetched. */
  key?: string;
  /** "browser" = the upstream refuses non-browser User-Agents (USGS); the
   * proxy's upstream fetch sends a desktop-browser UA for this source only. */
  ua?: "browser";
  /**
   * Health-probe URLs. Two or more compare bytes: identical means placeholder
   * (Carto's "API KEY REQUIRED" tile is byte-identical at every coordinate —
   * wave 13 contract). Keyless sources use one sample tile: reachable → ok,
   * placeholder is not a concept. `today` is the wall-clock UTC date.
   */
  probeUrls?: (today: string) => string[];
  /**
   * Patchwork router (wave 24): the source resolves per-request to a
   * candidate list of OTHER registered sources (dated ones with a date);
   * the first candidate whose full tile() pipeline answers a real (storable)
   * body wins, and its bytes are mirrored under the router's own cache key.
   * Router sources take no date, need no key, and are never fetched
   * directly — the candidate pipeline keeps ownership of validation,
   * placeholder refusal, traffic counting and its own caching.
   */
  router?: (ctx: { z: number; x: number; y: number }) => TileRoute[];
  /**
   * Wave 27-B: this patchwork router stitches from GIBS granule masks when
   * stitch deps are wired (see TileCache.setStitchDeps); the plain candidate
   * walk stays the exact pre-wave-27 route otherwise (and above z9 for
   * patch-best's mosaic world).
   */
  stitch?: "patch-latest" | "patch-best";
}

/** One patchwork routing candidate: registered source (+ date if dated). */
export interface TileRoute {
  source: string;
  date?: string;
}

/** One warm range (wave 27-A): inclusive tile bounds at zoom z — the wire
 * shape, mirrored in server/hub.ts and src/data/tile-warm.ts. */
export interface WarmRange {
  z: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** Warm outcome: per-coord tallies (fetched / already-cached / refused —
 * any tile() verdict that stored nothing, day-cap skips included). */
export interface WarmTally {
  fetched: number;
  cached: number;
  refused: number;
}

/** One warm coordinate (flattened range): a single tile to run through tile(). */
export interface WarmCoord {
  z: number;
  x: number;
  y: number;
}

const CARTO_ROOT = "https://basemaps.cartocdn.com/dark_all";
// Two zoom levels, different content: the placeholder is byte-identical at
// every coordinate, real tiles are not (probe compares). Plain tiles here,
// @2x on the tile route — wave 13's exact URLs stay pinned.
const PROBE_COORDS = ["0/0/0", "5/17/11"];

export function cartoSource(key: string): TileSource {
  return {
    url: (z, x, y) => `${CARTO_ROOT}/${z}/${x}/${y}@2x.png?key=${key}`,
    ext: "png",
    maxzoom: 19,
    key,
    probeUrls: () => PROBE_COORDS.map((c) => `${CARTO_ROOT}/${c}.png?key=${key}`),
  };
}

// Transparent CARTO label tiles (wave 22 satellite blend): white text on
// transparency from the same key, so the client can stack place/road names
// over full-brightness satellite imagery instead of alpha-mixing a dark base
// under it (which grayed the imagery out). The keyless placeholder here is
// the same constant-image failure mode as dark_all (measured 2026-12-08:
// opaque 2005 B "API KEY REQUIRED" PNG) — carto's existing probe covers the
// shared key, and blend is clamped to 100 when carto is unavailable.
const CARTO_LABELS_ROOT = "https://basemaps.cartocdn.com/dark_only_labels";

export function cartoLabelsSource(key: string): TileSource {
  return {
    url: (z, x, y) => `${CARTO_LABELS_ROOT}/${z}/${x}/${y}@2x.png?key=${key}`,
    ext: "png",
    maxzoom: 19,
    key,
    probeUrls: () => PROBE_COORDS.map((c) => `${CARTO_LABELS_ROOT}/${c}.png?key=${key}`),
  };
}

// NASA GIBS WMTS REST (research 2026-11-30): epsg3857 endpoint so MapLibre
// globe reprojects these exactly like the Carto tiles; MODIS Terra true color,
// GoogleMapsCompatible_Level9 (256 px, z≤9). The path is row-before-col
// (TMS) — ${y} then ${x}; swapping them silently fetches the wrong tile.
const gibsTemplate = (product: string): TileSource => {
  const url = (z: number, x: number, y: number, date?: string): string =>
    `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${product}/default/${date}/GoogleMapsCompatible_Level9/${z}/${y}/${x}.jpg`;
  return {
    url,
    ext: "jpg",
    maxzoom: 9,
    cacheDates: true,
    // Single z1 sample (any reachable coordinate answers for the keyless NASA
    // host); probeUrls carries the date so the probe always samples a fresh
    // URL — a per-day layer could otherwise be pinned to an old cached day.
    probeUrls: (today) => [url(1, 0, 0, today)],
  };
};

export const gibsSource = gibsTemplate("MODIS_Terra_CorrectedReflectance_TrueColor");

// Multi-product true color (2026-12-07): Terra ingest gaps leave recent days
// 404 while Aqua/NOAA20 publish the SAME day (near-real-time). Same grid, same
// Level9 z≤9, same {row}/{col} TMS order, same jpg — only the product segment
// moves. Registry keys are the client route segments ("gibs" stays untouched
// so its existing disk cache remains valid).
export const gibsAquaSource = gibsTemplate("MODIS_Aqua_CorrectedReflectance_TrueColor");
export const gibsNoaa20Source = gibsTemplate("VIIRS_NOAA20_CorrectedReflectance_TrueColor");

// EOX Sentinel-2 cloudless 2025 annual mosaic (research 2026-11-30): also
// row-before-col, z≤14, jpg, keyless static path.
const CLOUDLESS_URL = (z: number, x: number, y: number): string =>
  `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/${z}/${y}/${x}.jpg`;

export const cloudlessSource: TileSource = {
  url: CLOUDLESS_URL,
  ext: "jpg",
  maxzoom: 14,
  probeUrls: () => [CLOUDLESS_URL(1, 0, 0)],
};

// Esri World Imagery (wave 22, live-verified 2026-12-08): ArcGIS MapServer
// path takes row before column ({z}/{y}/{x} — swapping silently fetches the
// wrong tile), jpg, keyless, z19 real street level.
const ESRI_URL = (z: number, x: number, y: number): string =>
  `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;

export const esriSource: TileSource = {
  url: ESRI_URL,
  ext: "jpg",
  maxzoom: 19,
  probeUrls: () => [ESRI_URL(1, 0, 0)],
};

// USGS The National Map imagery (wave 22): also row before column, jpg,
// keyless; US-only coverage (outside it upstream 404s → the 502 path). z19
// conservative — the service carries z20, not shipped. Host is the SINGULAR
// basemap.nationalmap.gov (the plural spelling has no DNS record). The spec
// measures this upstream refusing non-browser User-Agents, hence ua (defense
// in depth: undici's default passed once on 2026-12-09, the refusal is not
// consistent).
const USGS_URL = (z: number, x: number, y: number): string =>
  `https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/${z}/${y}/${x}`;

// Esri reference overlay (user report 2026-12-22): the wave-22 label overlay
// restored names only — roads/boundaries vanished with the dark base at
// blend < 100. Transparent RGBA reference tiles from the keyless ArcGIS
// MapServer (same row-before-col ArcGIS shape as esri/usgs); the client
// stacks them under the labels at the blend opacity.
const ESRI_ROADS_URL = (z: number, x: number, y: number): string =>
  `https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/${z}/${y}/${x}`;

export const esriRoadsSource: TileSource = {
  url: ESRI_ROADS_URL,
  ext: "png",
  maxzoom: 19,
  probeUrls: () => [ESRI_ROADS_URL(1, 0, 0)],
};

export const usgsSource: TileSource = {
  url: USGS_URL,
  ext: "jpg",
  maxzoom: 19,
  ua: "browser",
  probeUrls: () => [USGS_URL(1, 0, 0)],
};

export function defaultSources(cartoKey = ""): Record<string, TileSource> {
  return {
    carto: cartoSource(cartoKey),
    "carto-labels": cartoLabelsSource(cartoKey),
    gibs: gibsSource,
    "gibs-aqua": gibsAquaSource,
    "gibs-noaa20": gibsNoaa20Source,
    cloudless: cloudlessSource,
    esri: esriSource,
    "esri-roads": esriRoadsSource,
    usgs: usgsSource,
  };
}

const MAX_Z = 19; // global shape cap (>= every source's maxzoom)
// Patchwork router ladders (registered in createTileCache). The routers live
// in the instance registry (their route order reads instance state), so
// these constants ARE the registry maxzoom's single truth — the warmTarget
// drift pin (test/tile-warm.test.ts) anchors the client table here.
export const PATCH_LATEST_MAXZOOM = 9;
export const PATCH_BEST_MAXZOOM = 19;
export const TILE_CACHE_MAX_BYTES_DEFAULT = 524_288_000; // 500 MB
const CACHE_CONTROL = "public, max-age=86400";

// Plain desktop-browser UA for `ua: "browser"` sources only (USGS refuses
// anything else); every other source fetches with Node's default unchanged.
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const upstreamInit = (src: TileSource): RequestInit | undefined =>
  src.ua === "browser" ? { headers: { "User-Agent": BROWSER_UA } } : undefined;

// GIBS re-publishes tiles for a YOUNG date (placeholder -> partial -> real
// under the same URL), so dated sources are only immutable after aging.
// Young dates: 2 h disk TTL, browser revalidation, and stale-serve when a
// refresh fails (a stale tile beats a hole). (2026-12-05: placeholder-era
// tiles froze in the cache and served black forever.)
const DAY_MS = 86_400_000;
const IMMATURE_WINDOW_DAYS = 3;
const IMMATURE_TTL_MS = 2 * 3600_000;
function immatureDate(dateIso: string, nowMs: number): boolean {
  const t = Date.parse(`${dateIso}T00:00:00Z`);
  return Number.isFinite(t) && t > nowMs - IMMATURE_WINDOW_DAYS * DAY_MS;
}
// NASA's all-black placeholder for a not-yet-published (or still-filling) GIBS
// day is a valid 200 JPEG that caches black forever — measured through this
// server 2026-12-08: both placeholder variants (pure and dithered) are
// exactly 1665 B, today's growing early-zoom slices measure 1834–2041 B, and
// every REAL tile ever measured is ≥ 5.9 kB (z0 real 13–22 kB, min z2/z4
// 5904 B; 2711 B dark land z4 composites confirm a cap below 4 kB is safe).
// So a dated-source response at or under this size is provisional: served,
// never stored (see the intra-day rule in tile()).
const PLACEHOLDER_MAX_BYTES = 2048;
// Pixel darkness (2026-12-25): NASA re-publishes young-day black WITH fresh
// JPEG noise — live-measured at 2065–2462 B (gibs-aqua 12-23/12-24 stragglers
// over Central America), ABOVE PLACEHOLDER_MAX_BYTES — so the size law passed
// it: noise-black bytes got stored (frozen forever under confirmed dates),
// mirrored under patch keys, and the stitch painted them as the black swath
// bands inside real granule polygons. A dated body that DECODES
// placeholder-dark is refused exactly like a small placeholder, regardless of
// size. The rule MIRRORS the client probe (src/map/basemap.ts
// DARK_TILE_BLACK_FRAC = 0.9 / DARK_TILE_DISTINCT = 256 — keep in lockstep):
// ≥ 90 % black pixels (luma < 8) AND ≤ 256 distinct colors. The AND is the
// night-side survival clause — true-color night reads black but carries JPEG
// noise, hundreds+ of colors (2026-12-25 disk census: 16k+ real tiles, every
// dark-but-real one measured 259+ colors). Decode failure or no codecs →
// real: the size law alone decides, never worse than 2026-12-08. The law only
// ever makes MORE things provisional, so immatureDate stays a cheap pre-filter.
const DARK_BLACK_FRAC = 0.9; // mirrored from DARK_TILE_BLACK_FRAC
const DARK_DISTINCT = 256; // mirrored from DARK_TILE_DISTINCT
// GIBS composites measured ≤ ~25 kB; nothing near this is a placeholder, so a
// decode is never burned on an ordinary body.
const DARK_PROBE_MAX_BYTES = 262_144;
const COORD_RE = /^\d+$/; // no signs, decimals or traversal
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Warm queue (wave 27-A): coords per UTC day before pausing to tomorrow
// (memory-only, the adsb-fill budget idiom — 2,000 ≈ 80 full 24-tile views,
// deliberately modest). Concurrency 2 (plan law): half a browser's per-host
// HTTP/1.1 budget, so warm fetches never starve the map's own tile requests.
const WARM_DAY_CAP = 2000;
const WARM_CONCURRENCY = 2;
const SEGMENT_RE = /^(?:static|\d{4}-\d{2}-\d{2})$/; // cache-path segment under a source
const YFILE_RE = /^(\d+)\.([a-z0-9]+)$/; // "<y>.<ext>" route segment
// Probe certification sentinel (2026-12-07, data savings): an empty file
// inside a dated dir marking that (source, date) as client-certified fully
// published. Starts with a dot, so the ext-blind tile scan (YFILE_RE) can
// never index or serve it, and no tile route can address it (segments must
// pass COORD_RE/DATE_RE).
const CONFIRMED_FILE = ".confirmed";
// Stitch-provenance sidecar (wave 27-B): `<y>.patch.json` sits next to the
// tile it documents. YFILE_RE can never match the double extension, so the
// init scan and LRU census never index or count it — the same invisibility
// law as the `.confirmed` sentinel — and evict() unlinks the sibling with
// its tile.
const SIDECAR_SUFFIX = "patch.json";
const IMAGE_TYPE: Record<TileSource["ext"], string> = { png: "image/png", jpg: "image/jpeg" };
const LEGACY_SOURCE = "carto";
const STATIC_SEGMENT = "static";

export type TileCacheState = "ready" | "downloading" | "failed" | "off";

export interface TileCacheStatus {
  state: TileCacheState; // off = no carto key; failed = last fetch/scan failed
  bytes: number; // cache footprint (index sum, all sources)
  files: number;
  confirmedDates: number; // probe-certified (source, date) pairs (sentinels)
  placeholdersRefused: number; // placeholder-sized dated bodies served but not stored
  placeholdersPurged: number; // placeholder-sized files deleted from dated dirs at init
  /** Patchwork routing tallies (wave 24 + wave 27-B stitcher): candidate
   * fetches / winning tiles / exhausted candidate lists across all router
   * sources; stitched/mirrored/codecFail count the stitcher's outcomes. */
  routes: { attempts: number; hits: number; misses: number; stitched: number; mirrored: number; codecFail: number };
  /** Wave 27-B: the date whose stale fallback last painted a stitched tile
   * (null: none this process). */
  patch: { staleDate: string | null };
  /** Warm-queue tallies (wave 27-A): coords fetched / already-cached /
   * refused (tile() verdicts that stored nothing + day-cap skips). `today`
   * is the UTC-day count of PROCESSED coords against WARM_DAY_CAP — cap
   * skips do not consume it; fetched/cached/refused are lifetime. */
  warms: { fetched: number; cached: number; refused: number; today: number };
}

export type TileResult =
  | {
      status: 200;
      body: Buffer;
      contentType: string;
      /** Young/stale date: browser must revalidate (no-cache). */
      revalidate?: boolean;
      /** Provisional bytes (dated placeholder pass-through): cache nothing anywhere (no-store). */
      noStore?: boolean;
      /** Body came from the disk cache without an upstream fetch (the warm
       * queue's cached-vs-fetched split; routes ignore it). */
      viaCache?: boolean;
    }
  | { status: 400 | 404 | 502 | 503; error: string };

/** GET /tiles/confirm/:source/:date outcome (never throws). Finished days
 * only: today (and any future UTC day) is still receiving GIBS slices, so
 * certifying it would freeze the young-day revalidation — refused 200. */
export type ConfirmResult =
  | { status: 200; confirmed: true }
  | { status: 200; confirmed: false; reason: "today" }
  | { status: 400 | 404 | 500; error: string };

/** GET /tiles/refresh/:source/:date outcome (never throws): the dropped
 * index-entry count for that (source, date). */
export type RefreshResult = { status: 200; dropped: number } | { status: 400 | 404 | 500; error: string };

/** GET /tiles/patchmap/:source/:z/:x/:y.json outcome (never throws): the
 * stored stitch-provenance JSON for that patch tile, 404 when the coord was
 * never stitched, its sidecar is unreadable, or its paired tile no longer
 * measures the sidecar's `tb` size (the pairing law — see the read side),
 * 400 on bad coords. */
export type SidecarResult = { status: 200; body: string } | { status: 400 | 404; error: string };

/**
 * Probe outcomes (fix wave 2026-11-28): "placeholder" is definitive — the
 * upstream answered and the key does not yield real tiles (or there is no
 * key), so the client switches to OpenFreeMap for good. "network" is not
 * definitive — the upstream could not be reached, so the client must replay
 * its persisted basemap choice instead of falling back (offline reloads can
 * still use the tile cache). "unknown" = source not in the registry (404).
 */
export type ProbeOutcome = "ok" | "placeholder" | "network" | "unknown";

export interface TileCache {
  /** Scan the cache dir into the LRU index, then evict a backlog to cap. Never throws. */
  init(): Promise<void>;
  /** Validation order: shape → source-known → ext → date → maxzoom → key → cache → upstream. Never throws. */
  tile(source: string, dateRaw: string | undefined, zRaw: string, xRaw: string, yRaw: string, extRaw: string): Promise<TileResult>;
  /** Probe one source (default carto = the legacy /tiles/probe contract). Never throws. */
  probe(source?: string): Promise<ProbeOutcome>;
  /** Never throws. */
  status(): TileCacheStatus;
  /**
   * GET /tiles/patchmap/:source/:z/:x/:y.json (wave 27-B): the stored
   * stitch-provenance sidecar for a cached patch tile. READ-ONLY — never
   * triggers a stitch, only reads what a past tile() already stored.
   * Never throws.
   */
  sidecar(source: string, zRaw: string, xRaw: string, yRaw: string): Promise<SidecarResult>;
  /**
   * Wave 27-B: enable granule-mask stitching for the patchwork routers
   * (server/patch-composite.ts). Construction-time absence is the escape
   * hatch: never calling this keeps the exact wave-24 candidate walk.
   * Wire once at boot (server/index.ts) — zero-network; codecs() may load
   * the wasm artifact lazily at first stitch.
   */
  setStitchDeps(deps: {
    granules: import("./gibs-granules.js").GranuleIndex;
    codecs: () => import("./patch-codecs.js").PatchCodecs | null;
    quality?: number;
  }): void;
  /**
   * Record a client probe-certified (source, date): the browser's strict
   * probe (5 samples, 200, non-uniform, non-placeholder-dark) is what
   * certifies the day — this records it (0-byte sentinel + memory) so the
   * day's young-date TTL revalidation is skipped. Validation order mirrors
   * tile(): source before date. Today (server UTC clock) is refused with
   * 200 {confirmed:false, reason:"today"} — it is still receiving slices.
   * Idempotent. Never throws.
   */
  confirm(source: string, dateRaw: string): Promise<ConfirmResult>;
  /**
   * Drop a (source, date) from the cache so the next view re-fetches: index
   * entries, dated dir on disk, writtenAt ages and the confirmation
   * (memory + sentinel) all go; other dates untouched. Intra-day slices
   * (2026-12-08): the Settings "Update imagery" button's server half.
   * Validation mirrors confirm. Never throws.
   */
  refresh(source: string, dateRaw: string): Promise<RefreshResult>;
  /**
   * Eager high-res pre-fetch (wave 27-A): flatten the ranges and run each
   * coord through the EXISTING tile() pipeline at concurrency 2, so every
   * guardrail (validation, placeholder refusal, young-TTL, store, LRU,
   * traffic count) applies unchanged. Fire-and-forget callers; awaited in
   * tests. Never throws. Ranges above a source's natural maxzoom simply
   * 404-refuse through tile() — they were never an error to warm.
   */
  warm(source: string, date: string | undefined, ranges: WarmRange[]): Promise<WarmTally>;
}

export interface TileCacheOpts {
  dir: string;
  /** Source registry keyed by URL segment; default: carto with no key (wave 13 shape). */
  sources?: Record<string, TileSource>;
  fetchImpl?: typeof fetch;
  maxBytes?: number;
  log?: (msg: string) => void;
  now?: () => number;
  traffic?: TrafficCounter;
  /** Warm coords per UTC day before pausing to tomorrow (default
   * WARM_DAY_CAP; tests shrink it). Memory-only, adsb-fill budget idiom. */
  warmDayCap?: number;
  /** The stitch codecs (server/patch-codecs.ts), bound lazily ONCE —
   * server/index.ts shares one binding between here (the pixel-darkness law
   * of 2026-12-25) and setStitchDeps. Absent = the 2026-12-08 size-only law,
   * byte-identical. */
  codecs?: () => PatchCodecs | null;
}

// Strict integer check; digits-only strings cannot be negative, fractional or
// traversal, and 2^19 fits comfortably in a safe integer.
function parseTile(zRaw: string, xRaw: string, yRaw: string): { z: number; x: number; y: number } | null {
  if (!COORD_RE.test(zRaw) || !COORD_RE.test(xRaw) || !COORD_RE.test(yRaw)) return null;
  const z = Number(zRaw);
  const x = Number(xRaw);
  const y = Number(yRaw);
  if (!Number.isSafeInteger(z) || z > MAX_Z) return null;
  if (!Number.isSafeInteger(x) || x >= 2 ** z) return null;
  if (!Number.isSafeInteger(y) || y >= 2 ** z) return null;
  return { z, x, y };
}

// Regex-shaped but impossible (2026-02-30) dates are rejected too — the client
// date picker is a user, not a validator.
function realDate(s: string): boolean {
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createTileCache(opts: TileCacheOpts): TileCache {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sources = new Map(Object.entries(opts.sources ?? defaultSources()));

  // Patchwork routers (wave 24, spec 2026-12-13). Registered here rather
  // than in defaultSources because route order consults this instance's
  // confirm/refuse knowledge. patch-latest = freshest VERIFIED GIBS day per
  // tile (only dated sources carry provable freshness); patch-best =
  // highest-resolution feed per tile, GIBS fallback by recursion.
  const PATCH_ROUTE_MAX = 6; // candidate fetches per tile, hard cap
  // Newest-first publication order mirrors the client's SAT_PRODUCT_ORDER.
  const GIBS_PRODUCTS = ["gibs-aqua", "gibs-noaa20", "gibs"];
  const routerThrow = () => {
    throw new Error("router source has no direct upstream");
  };
  const latestRoute = (): TileRoute[] => {
    const out: TileRoute[] = [];
    for (let d = 0; d < 3 && out.length < PATCH_ROUTE_MAX; d++) {
      const date = new Date(now() - d * 86_400_000).toISOString().slice(0, 10);
      const rank = (p: string): number =>
        confirmed.has(`${p}/${date}`) ? 0 : refLog.has(`${p}/${date}`) ? 2 : 1;
      for (const p of [...GIBS_PRODUCTS].sort((a, b) => rank(a) - rank(b))) {
        if (out.length < PATCH_ROUTE_MAX) out.push({ source: p, date });
      }
    }
    return out;
  };
  const bestRoute = (ctx: { z: number; x: number; y: number }): TileRoute[] => {
    const out: TileRoute[] = [{ source: "esri" }, { source: "usgs" }];
    if (ctx.z <= 14) out.push({ source: "cloudless" });
    out.push({ source: "patch-latest" }); // recursion: fills what mosaics never carry
    return out;
  };
  if (!sources.has("patch-latest")) {
    sources.set("patch-latest", {
      url: routerThrow,
      ext: "jpg",
      maxzoom: PATCH_LATEST_MAXZOOM,
      router: latestRoute,
      stitch: "patch-latest",
    });
  }
  if (!sources.has("patch-best")) {
    sources.set("patch-best", {
      url: routerThrow,
      ext: "jpg",
      maxzoom: PATCH_BEST_MAXZOOM,
      router: bestRoute,
      stitch: "patch-best",
    });
  }
  const maxBytes = opts.maxBytes ?? TILE_CACHE_MAX_BYTES_DEFAULT;
  const now = opts.now ?? Date.now;
  // Write time per cache id from the INJECTED clock — fs mtime would compare
  // a wall clock against test time and could not expire deterministically.
  const writtenAt = new Map<string, number>();
  const log = opts.log ?? (() => {});

  // id "<source>/<segment>/<z>/<x>/<y>" → on-disk path (relative; adopted
  // pre-wave-14 flat files differ from their id), footprint + last-access
  // clock — the LRU index (HistoryRecorder pattern: authoritative in memory,
  // rebuilt from disk by init()).
  const index = new Map<string, { path: string; size: number; atime: number }>();
  // "<source>/<date>" → probe-certified fully published (GET /tiles/confirm;
  // rebuilt from the on-disk sentinels by init(), survives restarts).
  const confirmed = new Set<string>();
  // Intra-day accounting (2026-12-08): status() counters, plus the pairs
  // already explained in the log (one line per pair — a placeholder day is
  // re-requested every pan/zoom, and each refusal re-fetches anyway).
  const refLog = new Set<string>();
  let refused = 0;
  let purged = 0;
  const routes = { attempts: 0, hits: 0, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 };
  // Wave 27-B stitcher: null until setStitchDeps (the escape hatch — no
  // call, and the patchwork routers stay the exact wave-24 candidate walk).
  let stitchDeps: StitchDeps | null = null;
  let patchStaleDate: string | null = null;
  // Warm queue (wave 27-A): UTC-day budget (adsb-fill idiom: memory-only,
  // rolled on the injected clock; cap skips do not consume it) + lifetime
  // tallies. The day counter counts PROCESSED coords (fetched/cached/
  // refused-by-tile), so a warm past the cap still answers per coord.
  const warmDayCap = Math.max(0, Math.floor(opts.warmDayCap ?? WARM_DAY_CAP));
  let warmDay = "";
  let warmToday = 0;
  const warmLifetime = { fetched: 0, cached: 0, refused: 0 };
  // The injected clock's UTC day for the confirm/refresh today gate.
  const todayIso = (): string => new Date(now()).toISOString().slice(0, 10);
  // Warm day roll (wave 27-A, adsb-fill idiom): the UTC-day coord budget
  // refills on the injected clock; checked before every coord.
  const warmRollover = (): void => {
    const d = todayIso();
    if (d !== warmDay) {
      warmDay = d;
      warmToday = 0;
    }
  };
  let inflight = 0;
  let lastFailed = false;
  let scanFailed = false;

  const needsMissingKey = (src: TileSource): boolean => "key" in src && !src.key;
  const cartoKeyless = (): boolean => {
    const carto = sources.get(LEGACY_SOURCE);
    return carto !== undefined && needsMissingKey(carto);
  };

  const totalBytes = (): number => {
    let t = 0;
    for (const e of index.values()) t += e.size;
    return t;
  };

  // Files can be evicted between readdir and stat; anything unreadable is
  // skipped rather than failing the scan.
  async function scanFile(id: string, relPath: string): Promise<void> {
    try {
      const st = await stat(join(opts.dir, relPath));
      index.set(id, { path: relPath, size: st.size, atime: st.atimeMs || st.mtimeMs || 0 });
    } catch {
      /* raced eviction or unreadable — skip */
    }
  }

  // A raced-away (ENOENT) directory is an empty directory; anything else is a
  // real failure and lands in status(). Per-directory so one unreadable z- or
  // x-dir never aborts the whole scan: a partial index would under-count the
  // footprint and let the byte cap be busted.
  function markScanFailure(e: unknown): void {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    scanFailed = true;
    log(`tiles: scan failed — ${errText(e)}`);
  }

  // Walk <z>/<x>/<y>.<ext> under `segs` (absolute below opts.dir), indexing
  // files as `${idPrefix}<z>/<x>/<y>`. Files whose extension is not the
  // source's own are skipped: ext picks the served content-type, so a stray
  // file (a jpg under a png source) must never be indexed or served as it.
  async function scanXDirs(segs: string[], idPrefix: string, ext: TileSource["ext"]): Promise<void> {
    let xdirs;
    try {
      xdirs = await readdir(join(opts.dir, ...segs), { withFileTypes: true });
    } catch (e) {
      markScanFailure(e);
      return;
    }
    for (const xd of xdirs) {
      if (!xd.isDirectory() || !COORD_RE.test(xd.name)) continue;
      let yfiles;
      try {
        yfiles = await readdir(join(opts.dir, ...segs, xd.name));
      } catch (e) {
        markScanFailure(e);
        continue;
      }
      for (const yf of yfiles) {
        const m = YFILE_RE.exec(yf);
        if (!m || m[2] !== ext) continue;
        const id = `${idPrefix}${segs[segs.length - 1]}/${xd.name}/${m[1]}`;
        await scanFile(id, [...segs, xd.name, yf].join("/"));
      }
    }
  }

  // Pixel verdict for a dated body: decodes (via the stitch codecs) and
  // answers whether the image is placeholder-dark — ≥ 90 % black pixels AND
  // ≤ 256 distinct colors, the client probe's rule mirrored (see the
  // DARK_* constants). ANY failure path (no codecs bound, bind null, decode
  // null/throw, oversized body) answers false: the size law alone decides,
  // which is exactly pre-2026-12-25 behavior — never worse.
  async function darkFromBytes(bytes: Uint8Array): Promise<boolean> {
    const bind = opts.codecs;
    if (!bind || bytes.length > DARK_PROBE_MAX_BYTES) return false;
    try {
      const codecs = bind();
      if (!codecs) return false;
      const img = codecs.decode(bytes);
      if (!img) return false;
      const d = img.rgba;
      const px = d.length >> 2;
      if (px === 0) return false;
      let black = 0;
      const colors = new Set<number>();
      for (let i = 0; i < d.length; i += 4) {
        if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 8) black++;
        // Cap one PAST the limit — "≥ 257 colors" must stay distinguishable
        // from "truly few" (the client probe's idiom, verbatim).
        if (colors.size <= DARK_DISTINCT + 1) colors.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
      }
      return black / px >= DARK_BLACK_FRAC && colors.size <= DARK_DISTINCT;
    } catch {
      return false;
    }
  }

  // A dated body that must never be frozen into the cache: placeholder-sized
  // (the 2026-12-08 law, zero cost) or pixel-dark despite its size (the
  // noise-recompressed black of 2026-12-25 — only decidable with codecs).
  async function bodyIsProvisional(body: Uint8Array): Promise<boolean> {
    return body.length <= PLACEHOLDER_MAX_BYTES || darkFromBytes(body);
  }

  // Placeholder residue from before the never-cache rule (2026-12-08):
  // inside dated dirs, a small tile is NASA's black placeholder (1665 B
  // measured) — deleted so it can be re-fetched, never served black forever.
  // The walk is z/x-only, so CONFIRMED_FILE (one level up) is untouchable,
  // and confirmed dirs are purged like any other (the pass-through rule
  // means a purged tile is only ever re-fetched, never re-cached black).
  // Since 2026-12-25 the pass covers noise-recompressed blacks ABOVE the size
  // cap too (darkFromBytes) — but only while the date is still young enough
  // to re-publish (an aged date's dark tile is night-side or ocean, not a
  // frozen slice, and re-fetching a whole aged day to find out would flood
  // NASA).
  async function purgePlaceholders(segs: string[], ext: TileSource["ext"]): Promise<void> {
    let zdirs;
    try {
      zdirs = await readdir(join(opts.dir, ...segs), { withFileTypes: true });
    } catch (e) {
      markScanFailure(e);
      return;
    }
    for (const zd of zdirs) {
      if (!zd.isDirectory() || !validZ(zd.name)) continue;
      let xdirs;
      try {
        xdirs = await readdir(join(opts.dir, ...segs, zd.name), { withFileTypes: true });
      } catch (e) {
        markScanFailure(e);
        continue;
      }
      for (const xd of xdirs) {
        if (!xd.isDirectory() || !COORD_RE.test(xd.name)) continue;
        let yfiles;
        try {
          yfiles = await readdir(join(opts.dir, ...segs, zd.name, xd.name));
        } catch (e) {
          markScanFailure(e);
          continue;
        }
        for (const yf of yfiles) {
          const m = YFILE_RE.exec(yf);
          if (!m || m[2] !== ext) continue;
          const p = join(opts.dir, ...segs, zd.name, xd.name, yf);
          try {
            const st = await stat(p);
            // Size always qualifies (the 2026-12-08 law); pixels only while
            // the date is young (see the header above).
            if (st.size <= PLACEHOLDER_MAX_BYTES || immatureDate(segs[segs.length - 1] as string, now())) {
              const bytes = await readFile(p);
              if (bytes.length <= PLACEHOLDER_MAX_BYTES || (await darkFromBytes(bytes))) {
                await unlink(p);
                purged++;
              }
            }
          } catch {
            /* raced eviction — nothing left to purge */
          }
        }
      }
    }
  }

  async function init(): Promise<void> {
    index.clear();
    confirmed.clear();
    scanFailed = false;
    let top;
    try {
      top = await readdir(opts.dir, { withFileTypes: true });
    } catch (e) {
      // A missing dir is an empty cache; anything else is a real failure.
      markScanFailure(e);
      return;
    }
    for (const t of top) {
      if (!t.isDirectory()) continue;
      if (COORD_RE.test(t.name)) {
        // Legacy flat tree: digits-named z-dir → adopt as carto/static (only
        // carto could have written it; without a carto source nobody can).
        if (!sources.has(LEGACY_SOURCE) || !validZ(t.name)) continue;
        await scanXDirs([t.name], `${LEGACY_SOURCE}/${STATIC_SEGMENT}/`, "png");
        continue;
      }
      const src = sources.get(t.name);
      if (!src) continue; // unknown dirs are skipped like unknown files always were
      let segs;
      try {
        segs = await readdir(join(opts.dir, t.name), { withFileTypes: true });
      } catch (e) {
        markScanFailure(e);
        continue;
      }
      for (const seg of segs) {
        // Lenient: any static-or-date segment counts toward the cap, even if
        // this source's cacheDates flag changed between runs.
        if (!seg.isDirectory() || !SEGMENT_RE.test(seg.name)) continue;
        let zdirs;
        try {
          zdirs = await readdir(join(opts.dir, t.name, seg.name), { withFileTypes: true });
        } catch (e) {
          markScanFailure(e);
          continue;
        }
        // Probe-certified day (2026-12-07): an empty `.confirmed` sentinel in
        // the dated dir. The certification survives restarts; the sentinel
        // itself is never indexed, so the LRU never counts it (a 0-byte file
        // that can never be evicted is harmless by construction).
        if (zdirs.some((e) => e.isFile() && e.name === CONFIRMED_FILE)) confirmed.add(`${t.name}/${seg.name}`);
        if (src.cacheDates) await purgePlaceholders([t.name, seg.name], src.ext);
        for (const zd of zdirs) {
          if (!zd.isDirectory() || !validZ(zd.name)) continue;
          await scanXDirs([t.name, seg.name, zd.name], `${t.name}/${seg.name}/`, src.ext);
        }
      }
    }
    // The scanned backlog can already exceed the cap (e.g. the env cap was
    // lowered between runs) — evict to fit now, not lazily on first fetch.
    await evict();
  }

  const validZ = (name: string): boolean =>
    COORD_RE.test(name) && Number.isSafeInteger(Number(name)) && Number(name) <= MAX_Z;

  /**
   * Delete the least-recently-used entries until the footprint fits (copied
   * from HistoryRecorder.evict: total recomputed from the LIVE index every
   * iteration, keep-newest invariant — a lone tile is never evicted).
   */
  async function evict(): Promise<void> {
    for (;;) {
      const total = totalBytes();
      if (total <= maxBytes || index.size <= 1) break;
      let oldestId: string | null = null;
      let oldestAtime = Infinity;
      for (const [id, e] of index) {
        if (e.atime < oldestAtime) {
          oldestAtime = e.atime;
          oldestId = id;
        }
      }
      if (oldestId === null) break;
      const victim = index.get(oldestId)!;
      index.delete(oldestId);
      // The file may already be gone — ignore the error.
      await unlink(join(opts.dir, victim.path)).catch(() => {});
      // Sidecar siblings follow their tile (the patch- prefix is sidecar-
      // only territory, so no other source pays a second unlink).
      if (victim.path.startsWith("patch-")) {
        await unlink(join(opts.dir, `${victim.path.replace(/\.[^.]+$/, "")}.${SIDECAR_SUFFIX}`)).catch(() => {});
      }
    }
  }

  // tmp + rename so concurrent fetches of the same tile never interleave.
  // The tmp name is unique per call: a shared `${p}.tmp` lets two stores
  // race — the loser's rename ENOENTs (the winner already promoted it) and
  // interleaved writes can even promote torn bytes forever.
  let storeSeq = 0;
  async function store(id: string, ext: TileSource["ext"], body: Buffer): Promise<boolean> {
    const p = join(opts.dir, `${id}.${ext}`);
    const tmp = `${p}.tmp-${process.pid}-${++storeSeq}`;
    try {
      await mkdir(dirname(p), { recursive: true });
      await writeFile(tmp, body);
      await rename(tmp, p);
      return true;
    } catch (e) {
      // A failed store must not leave an unscannable residue behind: tmp
      // names end in .tmp-<pid>-<n>, which the index scan never lists, so a
      // stray here would be permanent uncounted bytes.
      await unlink(tmp).catch(() => {});
      log(`tiles: store failed for ${id} — ${errText(e)}`);
      return false;
    }
  }

  // Sidecar write for routeTile's mirror paths (wave 27-B). Overwrite-on-
  // remirror is the consistency law: every path that (re-)stores a patch
  // tile also writes or clears the sibling, so a tile can never serve with
  // an earlier stitch's truth attached to it. Never throws.
  //
  // `tileBytes` = the mirrored tile's byteLength at stitch time: recorded
  // into the sidecar JSON as `tb` — "tile bytes at stitch time — the read
  // side pairs tile and sidecar by it" (the pairing law, enforced at the
  // read in sidecar()). Additive: `v` stays 1. The clear paths carry no
  // tile and need no tb.
  async function putSidecar(id: string, body: string | undefined, tileBytes?: number): Promise<void> {
    const p = join(opts.dir, `${id}.${SIDECAR_SUFFIX}`);
    try {
      if (body === undefined) await rm(p, { force: true });
      else {
        let doc = body;
        if (tileBytes !== undefined && Number.isSafeInteger(tileBytes)) {
          try {
            doc = JSON.stringify({ ...(JSON.parse(body) as object), tb: tileBytes });
          } catch {
            // unparseable sidecar: store verbatim — the read 404s garbage.
          }
        }
        await writeFile(p, doc);
      }
    } catch (e) {
      log(`tiles: sidecar ${id} failed — ${errText(e)}`);
    }
  }

  async function tile(
    sourceName: string,
    dateRaw: string | undefined,
    zRaw: string,
    xRaw: string,
    yRaw: string,
    extRaw: string,
  ): Promise<TileResult> {
    const c = parseTile(zRaw, xRaw, yRaw); // 400 class unchanged from wave 13
    if (!c) return { status: 400, error: "invalid tile" };
    const src = sources.get(sourceName);
    if (!src) return { status: 404, error: "unknown source" };
    if (extRaw !== src.ext) return { status: 404, error: "no such tile" }; // wrong URL for this source's art — never sniff
    let date: string | undefined;
    if (src.cacheDates) {
      if (!dateRaw || !DATE_RE.test(dateRaw) || !realDate(dateRaw)) return { status: 400, error: "invalid date" };
      date = dateRaw;
    } else if (dateRaw !== undefined) {
      return { status: 400, error: "source takes no date" };
    }
    if (c.z > src.maxzoom) return { status: 404, error: "no such tile" }; // above the source's ladder
    if (needsMissingKey(src)) return { status: 503, error: `no ${sourceName} key` };
    const id = `${sourceName}/${src.cacheDates ? date : STATIC_SEGMENT}/${c.z}/${c.x}/${c.y}`;
    const rel = `${id}.${src.ext}`;
    const contentType = IMAGE_TYPE[src.ext];

    // A probe-certified date (GET /tiles/confirm) counts as mature from
    // certification on: the client's strict probe vetoed placeholder/
    // straggler states, so the young-date TTL revalidation — the app's only
    // repeated WAN cost — is skipped and tiles serve from disk forever.
    // Unconfirmed dates keep the writtenAt/revalidation machinery untouched.
    const young = src.cacheDates
      ? immatureDate(date as string, now()) && !confirmed.has(`${sourceName}/${date as string}`)
      : false;
    const youngMark = young ? ({ revalidate: true } as const) : {};
    // On a TTL-expired young hit the body is kept as stale-serve insurance:
    // if the refresh fails, a slightly old tile beats a 502 hole.
    let stale: { body: Buffer; contentType: string } | null = null;
    const known = index.get(id);
    if (known) {
      // Adopted flat files live at their scanned path, not the canonical one.
      try {
        const body = await readFile(join(opts.dir, known.path));
        // A zero-byte read is never a real tile (crash residue, or macOS
        // happily "reading" a stray directory) — treat it as a miss and let
        // the store below overwrite or fail honestly instead of serving an
        // empty 200 forever.
        if (body.length > 0) {
          const written = writtenAt.get(id);
          const fresh = written === undefined || now() - written <= IMMATURE_TTL_MS;
          if (!young || fresh) {
            index.set(id, { ...known, atime: now() }); // touch-on-hit
            return { status: 200, body, contentType, viaCache: true, ...youngMark };
          }
          stale = { body, contentType };
        }
      } catch {
        /* raced eviction — fall through to a refetch */
      }
    }
    let adopted: string | null = null;
    if (!known || known.path !== rel) {
      // Canonical file dropped in post-init (or adopted path differs).
      adopted = known ? known.path : null;
      try {
        const body = await readFile(join(opts.dir, rel));
        if (body.length > 0) {
          // Drop-in canonical files have unknown age: young ones are served
          // but re-fetched on the next request (no writtenAt entry).
          index.set(id, { path: rel, size: body.length, atime: now() });
          return { status: 200, body, contentType, viaCache: true, ...youngMark };
        }
      } catch {
        /* miss */
      }
    }

    if (src.router) return await routeTile(src, c, id, rel);

    inflight++;
    try {
      const res = await fetchImpl(src.url(c.z, c.x, c.y, date), upstreamInit(src));
      if (!res.ok) {
        lastFailed = true;
        log(`tiles: upstream ${res.status} for ${id}`);
        if (stale) return { status: 200, ...stale, revalidate: true, viaCache: true };
        return { status: 502, error: "upstream failed" };
      }
      const ctype = res.headers.get("content-type") ?? "";
      const body = Buffer.from(await res.arrayBuffer());
      opts.traffic?.count("in", body.length);
      if (!ctype.startsWith(contentType)) {
        lastFailed = true;
        log(`tiles: upstream served ${ctype || "unknown type"} for ${id}`);
        if (stale) return { status: 200, ...stale, revalidate: true, viaCache: true };
        return { status: 502, error: "upstream failed" };
      }
      // The intra-day rule (2026-12-08): never freeze NASA's provisional
      // bytes. The all-black placeholder (1665 B exactly in both variants —
      // see PLACEHOLDER_MAX_BYTES) and a growing day's early slices are
      // valid 200 images; stored under a dated source they sit black until
      // the day ages out, confirmed state included. Serve them pass-through
      // with no-store and store nothing: the placeholder→real transition
      // self-heals on the next request, whenever the slices land. Since
      // 2026-12-25 a body that DECODES placeholder-dark is provisional too,
      // regardless of size — NASA re-publishes young black with enough JPEG
      // noise to clear the size cap (darkFromBytes).
      if (src.cacheDates && (await bodyIsProvisional(body))) {
        refused++;
        const pair = `${sourceName}/${date}`;
        if (!refLog.has(pair)) {
          refLog.add(pair);
          log(`tiles: NASA placeholder served uncached for ${pair} — slices arrive later`);
        }
        return { status: 200, body, contentType, noStore: true };
      }
      if (await store(id, src.ext, body)) {
        index.set(id, { path: rel, size: body.length, atime: now() });
        writtenAt.set(id, now());
        if (adopted) {
          // The canonical file replaces the adopted legacy spelling; retire
          // it, or both spellings sit on disk and the flat one lingers as
          // uncounted, unscannable bytes.
          await unlink(join(opts.dir, adopted)).catch(() => {});
        }
        lastFailed = false;
        await evict();
      }
      // Even when the store failed the bytes are valid — serve them.
      return { status: 200, body, contentType, ...youngMark };
    } catch (e) {
      lastFailed = true;
      log(`tiles: ${id} fetch failed — ${errText(e)}`);
      if (stale) return { status: 200, ...stale, revalidate: true, viaCache: true };
      return { status: 502, error: "upstream failed" };
    } finally {
      inflight--;
    }
  }

  // Patchwork: ask candidates in order (each through the full tile()
  // pipeline — validation, placeholder refusal, traffic count, its own
  // cache), mirror the first real body under the patch key. Candidate
  // failures are already logged by their own paths; the tally is status().
  //
  // Wave 27-B: with stitch deps wired, the stitcher composes the GIBS half
  // from granule masks first; its mirror/degrade paths re-walk the exact
  // candidate order below, so a tile this answers is byte-identical to the
  // wave-24 route whenever the plan is uniform. null from stitchTile =
  // NOT APPLICABLE (patch-best above z9, the mosaic-only world) → plain
  // walk, today's behavior.
  async function routeTile(
    src: TileSource,
    c: { z: number; x: number; y: number },
    id: string,
    rel: string,
  ): Promise<TileResult> {
    if (stitchDeps && src.stitch && !(src.stitch === "patch-best" && c.z > PATCH_LATEST_MAXZOOM)) {
      const res = await stitchTile(src.stitch, c.z, c.x, c.y, stitchDeps);
      if (res !== null) {
        if (res.kind !== "none") {
          // status().patch (plan step 7): set when the plan painted from the
          // stale set (stale stitch OR stale uniform mirror — both used the
          // fallback), cleared by any fresh answer. Simple last-value.
          patchStaleDate = res.stale ? res.staleDate ?? null : null;
          // Copy: the stitched body is a view into wasm memory.
          const body = Buffer.from(res.body);
          // A STALE paint is provisional (2026-12-25): the fallback tile
          // exists only because the fresher days were unpaintable AT THIS
          // TILE NOW — and storing it forever (the wave-24 verified-at-store
          // law, written before the stitch era) froze pre-fix day-locked
          // stitches: tiles whose coords later had real 12-24 imagery kept
          // serving 12-23 ("newest verified is stale to 12/23" — the
          // Christmas report). Serve no-store and clear any old sidecar; the
          // next request re-plans and the day self-heals. Fresh (non-stale)
          // paints keep the serve-forever law byte-identically.
          if (res.stale) {
            await putSidecar(id, undefined);
            return { status: 200, body, contentType: IMAGE_TYPE[src.ext], noStore: true };
          }
          // Verified at store time like the wave-24 mirror — patch tiles
          // serve forever.
          if (await store(id, src.ext, body)) {
            index.set(id, { path: rel, size: body.length, atime: now() });
            // This tile's provenance is exactly this stitch's sidecar (and
            // a uniform mirror carries none — clear any older truth). tb
            // = this mirrored body's size: the read side pairs by it.
            await putSidecar(id, res.sidecar, body.length);
            await evict();
          }
          return { status: 200, body, contentType: IMAGE_TYPE[src.ext] };
        }
        return { status: 502, error: "no route served this tile" };
      }
    }
    const cands = (src.router?.(c) ?? []).slice(0, PATCH_ROUTE_MAX);
    for (const cand of cands) {
      const cs = sources.get(cand.source);
      if (!cs || c.z > cs.maxzoom) continue;
      routes.attempts++;
      const r = await tile(cand.source, cand.date, String(c.z), String(c.x), String(c.y), cs.ext);
      if (r.status === 200 && r.body && !r.noStore) {
        routes.hits++;
        // Verified at store time: patch tiles behave like matured days —
        // served from disk forever, never re-routed (the data-savings
        // ruling that confirmed dates brought).
        if (await store(id, src.ext, r.body)) {
          index.set(id, { path: rel, size: r.body.length, atime: now() });
          await putSidecar(id, undefined); // no stitch here — no sidecar
          await evict();
        }
        return { status: 200, body: r.body, contentType: IMAGE_TYPE[src.ext], ...(r.viaCache ? { viaCache: true } : {}) };
      }
      routes.misses++;
    }
    return { status: 502, error: "no route served this tile" };
  }

  // Wave 27-B stitcher wiring. Zero-network (setters only); the ladder and
  // the candidate fetch are the cache's own machinery, so every stitch
  // rides the same pipeline the wave-24 route does.
  function setStitchDeps(deps: {
    granules: GranuleIndex;
    codecs: () => PatchCodecs | null;
    quality?: number;
  }): void {
    stitchDeps = {
      gibsLadder: () => {
        // Same rank as latestRoute (confirmed first, refused last) but
        // beyond the router's 6-cap: the window days (today, yesterday) are
        // unconditional, and older days join ONLY when probe-confirmed —
        // the mirror walk keeps the exact wave-24 d0..d3 shape. Refused
        // pairs ride the walk (the walk's order is untouched) but the usable
        // law is PER-TILE since 2026-12-25: refLog (a placeholder refusal
        // ANYWHERE in the day) used to mark the pair usable:false and day-ban
        // it from plans — one early slice refused during a warm burst pushed
        // every Central America patch tile to the stale fallback while the
        // day's real tiles existed (the Christmas report). Enforcement lives
        // where the proof lives: fetchCandidate nulls placeholder bytes AT the
        // tile, and stitchOnce bans + re-plans (the R2 coordinate-local path).
        const out: { sensor: GranuleSensor; date: string; usable: boolean }[] = [];
        for (let d = 0; d < 4; d++) {
          const date = new Date(now() - d * 86_400_000).toISOString().slice(0, 10);
          const rank = (p: string): number =>
            confirmed.has(`${p}/${date}`) ? 0 : refLog.has(`${p}/${date}`) ? 2 : 1;
          for (const p of [...GIBS_PRODUCTS].sort((a, b) => rank(a) - rank(b))) {
            if (d <= 1 || confirmed.has(`${p}/${date}`)) {
              out.push({ sensor: p as GranuleSensor, date, usable: true });
            }
          }
        }
        return out;
      },
      staleLadder: () => {
        // The stale fallback walk (finding 3): CONFIRMED pairs only,
        // freshest-first, ≤7 days back — separate from the d0..d3 mirror
        // ladder on purpose (the mirror ladder never deepens; settled
        // confirmed days deserve stale-reach beyond it). A refuted pair
        // that was later re-confirmed stays eligible: confirmation is the
        // newer truth, and tile()'s placeholder refusal is the backstop.
        const out: { sensor: GranuleSensor; date: string }[] = [];
        for (let d = 1; d <= 7; d++) {
          const date = new Date(now() - d * 86_400_000).toISOString().slice(0, 10);
          const rank = (p: string): number =>
            confirmed.has(`${p}/${date}`) ? 0 : refLog.has(`${p}/${date}`) ? 2 : 1;
          for (const p of [...GIBS_PRODUCTS].sort((a, b) => rank(a) - rank(b))) {
            if (confirmed.has(`${p}/${date}`)) out.push({ sensor: p as GranuleSensor, date });
          }
        }
        return out;
      },
      mosaicLadder: (z) => {
        const out = ["esri", "usgs"];
        if (z <= 14) out.push("cloudless"); // the EOX mosaic ends at z14
        return out;
      },
      // The cache's own per-source pipeline: validation, placeholder
      // refusal, traffic count, its own key's store included. Only a real
      // storable 200 is a candidate (noStore placeholder pass-through = no).
      fetchCandidate: async (source, date, coord) => {
        const cs = sources.get(source);
        if (!cs) return null;
        const r = await tile(source, date, String(coord.z), String(coord.x), String(coord.y), cs.ext);
        return r.status === 200 && r.body && !r.noStore ? r.body : null;
      },
      granules: deps.granules,
      codecs: deps.codecs,
      quality: deps.quality,
      stats: routes,
      now,
      log,
    };
  }

  async function probe(sourceName = "carto"): Promise<ProbeOutcome> {
    const src = sources.get(sourceName);
    if (!src) return "unknown";
    // No key is definitive: this source can never work here, so the client
    // should switch to OpenFreeMap and remember it (carto only — keyless
    // sources carry no key property).
    if (needsMissingKey(src)) return "placeholder";
    // The probe sample is a health check, not LRU-booked time: wall clock.
    const today = new Date().toISOString().slice(0, 10);
    const urls = src.probeUrls ? src.probeUrls(today) : [src.url(1, 0, 0, today)];
    try {
      const res = await Promise.all(urls.map((u) => fetchImpl(u, upstreamInit(src))));
      // A non-2xx upstream means the outcome is unknown (rate-limited, down,
      // ...), not that the key is bad — the client replays its sticky choice.
      if (res.some((r) => !r.ok)) return "network";
      const bodies: Buffer[] = [];
      for (const r of res) {
        const b = Buffer.from(await r.arrayBuffer());
        opts.traffic?.count("in", b.length);
        bodies.push(b);
      }
      if (bodies.length >= 2 && bodies.every((b) => b.equals(bodies[0]))) return "placeholder";
      return "ok";
    } catch {
      return "network";
    }
  }

  async function confirm(sourceName: string, dateRaw: string): Promise<ConfirmResult> {
    const src = sources.get(sourceName);
    if (!src || !src.cacheDates) return { status: 404, error: "unknown source" };
    if (!DATE_RE.test(dateRaw) || !realDate(dateRaw)) return { status: 400, error: "invalid date" };
    // Finished days only (2026-12-08): today is still receiving GIBS slices
    // all UTC day, and certifying it "fully published" would freeze the
    // young-day revalidation exactly when the slices matter. A 200 refusal
    // keeps the client's fire-and-forget ping honest (idempotent-friendly).
    if (dateRaw >= todayIso()) return { status: 200, confirmed: false, reason: "today" };
    // No traversal surface: source is a registry key and date passed the
    // strict DATE_RE + realDate, and the only byte this route can ever
    // write is the empty sentinel. mkdir-recursive then an empty write is
    // idempotent — re-confirming just re-touches a 0-byte file.
    const dir = join(opts.dir, sourceName, dateRaw);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, CONFIRMED_FILE), Buffer.alloc(0));
    } catch (e) {
      log(`tiles: confirm failed for ${sourceName}/${dateRaw} — ${errText(e)}`);
      return { status: 500, error: "confirm failed" };
    }
    confirmed.add(`${sourceName}/${dateRaw}`);
    return { status: 200, confirmed: true };
  }

  async function refresh(sourceName: string, dateRaw: string): Promise<RefreshResult> {
    const src = sources.get(sourceName);
    if (!src || !src.cacheDates) return { status: 404, error: "unknown source" };
    if (!DATE_RE.test(dateRaw) || !realDate(dateRaw)) return { status: 400, error: "invalid date" };
    // Drop only this pair's world: index entries (ids are
    // "<source>/<date>/z/x/y"), their writtenAt ages, the confirmation and
    // its sentinel (rm removes the whole dated dir — dotfile included), and
    // the refusal log line's pair so a fresh day explains itself again.
    // Other dates' dirs are never named. Validation above means the path
    // has no traversal surface.
    const idPrefix = `${sourceName}/${dateRaw}/`;
    let dropped = 0;
    for (const id of [...index.keys()]) {
      if (!id.startsWith(idPrefix)) continue;
      index.delete(id);
      writtenAt.delete(id);
      dropped++;
    }
    confirmed.delete(`${sourceName}/${dateRaw}`);
    refLog.delete(`${sourceName}/${dateRaw}`);
    try {
      await rm(join(opts.dir, sourceName, dateRaw), { recursive: true, force: true });
    } catch (e) {
      log(`tiles: refresh failed for ${sourceName}/${dateRaw} — ${errText(e)}`);
      return { status: 500, error: "refresh failed" };
    }
    return { status: 200, dropped };
  }

  // The sidecar half of the patchmap route (wave 27-B): validation mirrors
  // the confirm route's discipline (source must be a stitch router — the
  // only sources whose tiles ever carry provenance — coords pass COORD_RE
  // and parseTile's z≤19, so the path has no traversal surface), and the
  // read is pure disk: this route can never trigger a stitch or fetch. A
  // garbage file reads as absent (404) with one log line per coord.
  const sidecarGarbage = new Set<string>();
  async function sidecar(sourceName: string, zRaw: string, xRaw: string, yRaw: string): Promise<SidecarResult> {
    const c = parseTile(zRaw, xRaw, yRaw);
    if (!c) return { status: 400, error: "invalid tile" };
    const src = sources.get(sourceName);
    if (!src?.stitch) return { status: 404, error: "not a patchwork source" };
    const p = join(opts.dir, sourceName, STATIC_SEGMENT, String(c.z), String(c.x), `${c.y}.${SIDECAR_SUFFIX}`);
    let raw: string;
    try {
      raw = await readFile(p, "utf8");
    } catch {
      return { status: 404, error: "no provenance for this tile" };
    }
    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch (e) {
      const key = `${sourceName}/${c.z}/${c.x}/${c.y}`;
      if (!sidecarGarbage.has(key)) {
        sidecarGarbage.add(key);
        log(`tiles: sidecar ${key} unreadable — ${errText(e)}`);
      }
      return { status: 404, error: "no provenance for this tile" };
    }
    // The pairing law (task 8 fix round): a sidecar is only the truth about
    // the exact bytes it was stitched from, so the tile — resolved at the
    // same join the tile route uses — must exist AND measure the sidecar's
    // `tb` (tile bytes at stitch time). Tile absent, stat throw, size
    // mismatch, or a pre-fix sidecar without a safe-integer tb all answer
    // 404: an honest "no provenance" beats lying about a tile that is not
    // there. Enforcing it at READ time makes the swallowed evict-unlinks in
    // evict() and store/crash interleavings self-heal through this one
    // check. One stat per read, never throws.
    const tb = (doc as { tb?: unknown } | null)?.tb;
    if (typeof tb !== "number" || !Number.isSafeInteger(tb)) return { status: 404, error: "no provenance for this tile" };
    const tilePath = join(opts.dir, sourceName, STATIC_SEGMENT, String(c.z), String(c.x), `${c.y}.${src.ext}`);
    try {
      if ((await stat(tilePath)).size !== tb) return { status: 404, error: "no provenance for this tile" };
    } catch {
      return { status: 404, error: "no provenance for this tile" };
    }
    return { status: 200, body: raw };
  }

  // Warm one coord through the real tile() pipeline (wave 27-A): every
  // guardrail — validation, placeholder refusal, young-TTL, store, LRU,
  // traffic count — applies unchanged; a past-cap/ladder coord 404-refuses
  // through tile() and counts as refused. Never throws; tile() is total.
  async function warmOne(sourceName: string, date: string | undefined, ext: string, c: WarmCoord, tally: WarmTally): Promise<void> {
    warmRollover();
    if (warmToday >= warmDayCap) {
      tally.refused++;
      warmLifetime.refused++;
      return;
    }
    warmToday++;
    try {
      const res = await tile(sourceName, date, String(c.z), String(c.x), String(c.y), ext);
      if (res.status === 200) {
        if (res.viaCache) {
          tally.cached++;
          warmLifetime.cached++;
        } else if (res.noStore) {
          // Placeholder-class bytes: fetched, served, stored nothing —
          // tile() already counted it in placeholdersRefused; warm calls it
          // refused (a warm that stored nothing is a warm that must retry).
          tally.refused++;
          warmLifetime.refused++;
        } else {
          // M1 note: a failed store (disk error/evict race) still served
          // fetched bytes this pass, so warm counts it fetched — tile()
          // answers that way by design, and a retry on the next aim heals.
          tally.fetched++;
          warmLifetime.fetched++;
        }
      } else {
        tally.refused++;
        warmLifetime.refused++;
      }
    } catch (e) {
      log(`tiles warm: unexpected ${e instanceof Error ? e.message : String(e)}`);
      tally.refused++;
      warmLifetime.refused++;
    }
  }

  let warmTail: Promise<void> = Promise.resolve();

  // The public warm entry serializes on warmTail: WARM_CONCURRENCY is then
  // GLOBAL across overlapping frames (a pan every second during a draining
  // warm would otherwise stack queues and starve the map's own requests —
  // fix round 1, I1). Late frames queue; the day cap bounds the backlog.
  function warm(sourceName: string, date: string | undefined, ranges: WarmRange[]): Promise<WarmTally> {
    const run = warmTail.then(() => runWarm(sourceName, date, ranges));
    warmTail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  // Eager high-res pre-fetch (wave 27-A): flatten the ranges, then drain the
  // coord list through exactly WARM_CONCURRENCY workers (plan law 2: half a
  // browser's per-host HTTP/1.1 budget; the GLOBAL ceiling rides warm()'s
  // tail above). Malformed ranges are skipped here; hostile ones (fix round
  // 1, C1 mirror of the hub bound: negatives, 2**z overruns, z past MAX_Z)
  // are skipped BEFORE the flatten loop — 2**54 endpoints would spin it
  // forever (x++ rounds onto itself) — while well-formed coords a source's
  // ladder cannot carry 404-refuse through tile() and count as refused.
  async function runWarm(sourceName: string, date: string | undefined, ranges: WarmRange[]): Promise<WarmTally> {
    const coords: WarmCoord[] = [];
    for (const r of ranges) {
      if (!Number.isInteger(r.z) || !Number.isInteger(r.x0) || !Number.isInteger(r.x1) || !Number.isInteger(r.y0) || !Number.isInteger(r.y1)) continue;
      if (r.x1 < r.x0 || r.y1 < r.y0) continue;
      if (r.z < 0 || r.z > MAX_Z || r.x0 < 0 || r.y0 < 0 || r.x1 >= 2 ** r.z || r.y1 >= 2 ** r.z) continue;
      for (let x = r.x0; x <= r.x1; x++) {
        for (let y = r.y0; y <= r.y1; y++) coords.push({ z: r.z, x, y });
      }
    }
    const tally: WarmTally = { fetched: 0, cached: 0, refused: 0 };
    const src = sources.get(sourceName);
    if (!src) {
      // Unknown source: every coord refuses (tile() would 404 the same
      // way — short-circuited because the ext lookup is per-source).
      // M4 note: nothing is fetched, so the day cap is NOT consumed —
      // budget is spent on real work only (adsb pause shape).
      tally.refused = coords.length;
      warmLifetime.refused += coords.length;
      return tally;
    }
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= coords.length) return;
        const c = coords[i];
        await warmOne(sourceName, date, src.ext, c, tally);
      }
    };
    await Promise.all(Array.from({ length: Math.min(WARM_CONCURRENCY, coords.length) }, worker));
    return tally;
  }

  function status(): TileCacheStatus {
    let state: TileCacheState = "ready";
    if (cartoKeyless()) state = "off";
    else if (inflight > 0) state = "downloading";
    else if (lastFailed || scanFailed) state = "failed";
    return {
      state,
      bytes: totalBytes(),
      files: index.size,
      confirmedDates: confirmed.size,
      placeholdersRefused: refused,
      placeholdersPurged: purged,
      routes,
      // M3 note: `today` reflects the last warmRollover — a midnight-new
      // read before the next warm shows yesterday's count, exactly the
      // adsb dayCount/paused display shape (status() never rolls state).
      warms: { ...warmLifetime, today: warmToday },
      patch: { staleDate: patchStaleDate },
    };
  }

  return { init, tile, probe, confirm, refresh, warm, status, setStitchDeps, sidecar };
}

/**
 * Routes for the tile cache — register before the fastifyStatic fallback
 * (same order rule as /icons/*) so GET /tiles/* is always answered by the API.
 */
export function registerTileRoutes(app: FastifyInstance, tiles: TileCache): void {
  const sendTile = (reply: FastifyReply, r: TileResult): unknown => {
    if (r.status !== 200) return reply.code(r.status).send({ error: r.error });
    // no-store (provisional placeholder bytes) beats revalidate (young date):
    // the placeholder must not even sit in the browser's HTTP cache.
    reply.header("Cache-Control", r.noStore ? "no-store" : r.revalidate ? "no-cache" : CACHE_CONTROL);
    return reply.type(r.contentType).send(r.body);
  };

  const sendProbe = (reply: FastifyReply, outcome: ProbeOutcome): unknown => {
    if (outcome === "ok") return reply.code(200).send({ ok: true });
    if (outcome === "network") return reply.code(503).send({ ok: false, network: true });
    if (outcome === "placeholder") return reply.code(502).send({ ok: false });
    return reply.code(404).send({ error: "unknown source" });
  };

  // Server-side key probe. 200 = real tiles. 502 = definitive placeholder or
  // no key (client switches to OpenFreeMap and persists it). 503 = network
  // failure — nothing was proven about the key, so the client replays its
  // persisted basemap choice instead of falling back (offline-reload fix).
  app.get("/tiles/probe", async (_req, reply) => sendProbe(reply, await tiles.probe()));

  // Per-source health probe (wave 14): keyless sources answer 200 whenever one
  // sample tile fetch succeeds — they have no placeholder failure mode — and
  // 503 network:true when unreachable. The carto probe above keeps its exact
  // two-tile byte-compare contract.
  app.get("/tiles/probe/:source", async (req, reply) => {
    const p = req.params as { source: string };
    return sendProbe(reply, await tiles.probe(p.source));
  });

  // Probe-certified satellite day (2026-12-07, data savings): the client's
  // strict probe verdict is the certification — this route only records it
  // (empty sentinel + memory), so tile() stops revalidating that young date.
  // 200 {confirmed:true} on success (idempotent); today answers 200
  // {confirmed:false, reason:"today"} — it is still receiving slices. Never
  // a write channel: the sole possible byte is the sentinel (validated).
  app.get("/tiles/confirm/:source/:date", async (req, reply) => {
    const p = req.params as { source: string; date: string };
    const r = await tiles.confirm(p.source, p.date);
    if (r.status !== 200) return reply.code(r.status).send({ error: r.error });
    if (!r.confirmed) return reply.code(200).send({ confirmed: false, reason: r.reason });
    return reply.code(200).send({ confirmed: true });
  });

  // Drop one (source, date) from the cache (intra-day slices, 2026-12-08):
  // the Settings "Update imagery" button's server half — the next view of
  // that day re-fetches the newest published slices. Same registration
  // discipline as /confirm: a static prefix beats the namespaced
  // /:source/:date/:z/:x/:yfile template for /tiles/refresh/*.
  app.get("/tiles/refresh/:source/:date", async (req, reply) => {
    const p = req.params as { source: string; date: string };
    const r = await tiles.refresh(p.source, p.date);
    if (r.status !== 200) return reply.code(r.status).send({ error: r.error });
    return reply.code(200).send({ dropped: r.dropped });
  });

  // Stitch provenance for one cached patch tile (wave 27-B): read-only —
  // it never stitches, never fetches, and 404s when the coord carries no
  // sidecar. The ".json" suffix rides the last segment (find-my-way cannot
  // match an extension on a named param), parsed like serveYfile's
  // "<y>.<ext>"; the static "patchmap" prefix outranks the namespaced
  // /:source/:date/:z/:x/:yfile template, same as /refresh above.
  app.get("/tiles/patchmap/:source/:z/:x/:yjson", async (req, reply) => {
    const p = req.params as { source: string; z: string; x: string; yjson: string };
    const m = /^(\d+)\.json$/.exec(p.yjson);
    if (!m) return reply.code(400).send({ error: "invalid tile" });
    const r = await tiles.sidecar(p.source, p.z, p.x, m[1]);
    if (r.status !== 200) return reply.code(r.status).send({ error: r.error });
    return reply.type("application/json").send(r.body);
  });

  // Namespaced tile route. A true optional :date is find-my-way-unfriendly
  // mid-path, so the dated and undated spellings are two registrations over
  // one handler pair; yfile is "<y>.<ext>" and the ext is checked against the
  // source's own (wrong ext = 404, never sniffed).
  const serveYfile = (reply: FastifyReply, source: string, date: string | undefined, z: string, x: string, yfile: string) => {
    const m = YFILE_RE.exec(yfile);
    if (!m) return reply.code(400).send({ error: "invalid tile" });
    return tiles.tile(source, date, z, x, m[1], m[2]).then((r) => sendTile(reply, r));
  };
  app.get("/tiles/:source/:date/:z/:x/:yfile", async (req, reply) => {
    const p = req.params as { source: string; date: string; z: string; x: string; yfile: string };
    return serveYfile(reply, p.source, p.date, p.z, p.x, p.yfile);
  });
  app.get("/tiles/:source/:z/:x/:yfile", async (req, reply) => {
    const p = req.params as { source: string; z: string; x: string; yfile: string };
    return serveYfile(reply, p.source, undefined, p.z, p.x, p.yfile);
  });

  app.get("/tiles/:z/:x/:y.png", async (req, reply) => {
    const p = req.params as { z: string; x: string; y: string };
    return sendTile(reply, await tiles.tile(LEGACY_SOURCE, undefined, p.z, p.x, p.y, "png"));
  });
}
