import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { TrafficCounter } from "./traffic.js";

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
  /** Upstream tile URL; validated date passed for cacheDates sources. */
  url: (z: number, x: number, y: number, date?: string) => string;
  /** Served extension; a request carrying a different one is 404 — never sniffed. */
  ext: "png" | "jpg";
  /** Above this the source has no tiles: 404 like a missing tile, upstream untouched. */
  maxzoom: number;
  /** true → tiles are addressed by a URL date and cached under it (GIBS). */
  cacheDates?: boolean;
  /** Present = the upstream needs a key; empty key → 503/off, never fetched. */
  key?: string;
  /**
   * Health-probe URLs. Two or more compare bytes: identical means placeholder
   * (Carto's "API KEY REQUIRED" tile is byte-identical at every coordinate —
   * wave 13 contract). Keyless sources use one sample tile: reachable → ok,
   * placeholder is not a concept. `today` is the wall-clock UTC date.
   */
  probeUrls?: (today: string) => string[];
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

export function defaultSources(cartoKey = ""): Record<string, TileSource> {
  return {
    carto: cartoSource(cartoKey),
    gibs: gibsSource,
    "gibs-aqua": gibsAquaSource,
    "gibs-noaa20": gibsNoaa20Source,
    cloudless: cloudlessSource,
  };
}

const MAX_Z = 19; // global shape cap (>= every source's maxzoom)
export const TILE_CACHE_MAX_BYTES_DEFAULT = 524_288_000; // 500 MB
const CACHE_CONTROL = "public, max-age=86400";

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
const COORD_RE = /^\d+$/; // no signs, decimals or traversal
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SEGMENT_RE = /^(?:static|\d{4}-\d{2}-\d{2})$/; // cache-path segment under a source
const YFILE_RE = /^(\d+)\.([a-z0-9]+)$/; // "<y>.<ext>" route segment
// Probe certification sentinel (2026-12-07, data savings): an empty file
// inside a dated dir marking that (source, date) as client-certified fully
// published. Starts with a dot, so the ext-blind tile scan (YFILE_RE) can
// never index or serve it, and no tile route can address it (segments must
// pass COORD_RE/DATE_RE).
const CONFIRMED_FILE = ".confirmed";
const IMAGE_TYPE: Record<TileSource["ext"], string> = { png: "image/png", jpg: "image/jpeg" };
const LEGACY_SOURCE = "carto";
const STATIC_SEGMENT = "static";

export type TileCacheState = "ready" | "downloading" | "failed" | "off";

export interface TileCacheStatus {
  state: TileCacheState; // off = no carto key; failed = last fetch/scan failed
  bytes: number; // cache footprint (index sum, all sources)
  files: number;
  confirmedDates: number; // probe-certified (source, date) pairs (sentinels)
}

export type TileResult =
  | { status: 200; body: Buffer; contentType: string; noStore?: boolean }
  | { status: 400 | 404 | 502 | 503; error: string };

/** GET /tiles/confirm/:source/:date outcome (never throws). */
export type ConfirmResult = { status: 200 } | { status: 400 | 404 | 500; error: string };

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
   * Record a client probe-certified (source, date): the browser's strict
   * probe (5 samples, 200, non-uniform, non-placeholder-dark) is what
   * certifies the day — this records it (0-byte sentinel + memory) so the
   * day's young-date TTL revalidation is skipped. Validation order mirrors
   * tile(): source before date. Idempotent. Never throws.
   */
  confirm(source: string, dateRaw: string): Promise<ConfirmResult>;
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
    const youngMark = young ? ({ noStore: true } as const) : {};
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
            return { status: 200, body, contentType, ...youngMark };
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
          return { status: 200, body, contentType, ...youngMark };
        }
      } catch {
        /* miss */
      }
    }

    inflight++;
    try {
      const res = await fetchImpl(src.url(c.z, c.x, c.y, date));
      if (!res.ok) {
        lastFailed = true;
        log(`tiles: upstream ${res.status} for ${id}`);
        if (stale) return { status: 200, ...stale, noStore: true };
        return { status: 502, error: "upstream failed" };
      }
      const ctype = res.headers.get("content-type") ?? "";
      const body = Buffer.from(await res.arrayBuffer());
      opts.traffic?.count("in", body.length);
      if (!ctype.startsWith(contentType)) {
        lastFailed = true;
        log(`tiles: upstream served ${ctype || "unknown type"} for ${id}`);
        if (stale) return { status: 200, ...stale, noStore: true };
        return { status: 502, error: "upstream failed" };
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
      if (stale) return { status: 200, ...stale, noStore: true };
      return { status: 502, error: "upstream failed" };
    } finally {
      inflight--;
    }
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
      const res = await Promise.all(urls.map((u) => fetchImpl(u)));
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
    return { status: 200 };
  }

  function status(): TileCacheStatus {
    let state: TileCacheState = "ready";
    if (cartoKeyless()) state = "off";
    else if (inflight > 0) state = "downloading";
    else if (lastFailed || scanFailed) state = "failed";
    return { state, bytes: totalBytes(), files: index.size, confirmedDates: confirmed.size };
  }

  return { init, tile, probe, confirm, status };
}

/**
 * Routes for the tile cache — register before the fastifyStatic fallback
 * (same order rule as /icons/*) so GET /tiles/* is always answered by the API.
 */
export function registerTileRoutes(app: FastifyInstance, tiles: TileCache): void {
  const sendTile = (reply: FastifyReply, r: TileResult): unknown => {
    if (r.status !== 200) return reply.code(r.status).send({ error: r.error });
    reply.header("Cache-Control", r.noStore ? "no-cache" : CACHE_CONTROL);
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
  // Always 200 {confirmed:true} on success (idempotent); never a write
  // channel: the sole possible byte is the sentinel (source/date validated).
  app.get("/tiles/confirm/:source/:date", async (req, reply) => {
    const p = req.params as { source: string; date: string };
    const r = await tiles.confirm(p.source, p.date);
    if (r.status !== 200) return reply.code(r.status).send({ error: r.error });
    return reply.code(200).send({ confirmed: true });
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
