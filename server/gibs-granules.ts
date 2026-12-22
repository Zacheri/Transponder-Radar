import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TrafficCounter } from "./traffic.js";

// Wave 27-B — GIBS granule index. The masked patchwork compositor (task 5/7)
// needs, per sensor and UTC day, the per-orbit strip metadata CMR carries for
// the source science collections behind the GIBS layers: acquisition window +
// coverage polygon. One full-day query per (sensor, date) — ~150 granules,
// one page (measured 2026-12-21: 146 VJ109_NRT / 161 MYD09 per day; CMR caps
// page_size at 2000, so no pagination). Disk-cached under data/granules/,
// day-rolled: young days refresh, mature days are immutable; failures serve
// stale, total failure answers null and the caller falls back to today's
// whole-tile routers. The parse is defensive per item — one malformed granule
// skips THAT granule, never the day.

export interface Granule {
  id: string;
  startMs: number;
  stopMs: number;
  /** Flat [lon,lat,…], closed ring (first point repeated last). */
  polygon: number[];
}

export type GranuleSensor = "gibs" | "gibs-aqua" | "gibs-noaa20";

export interface GranuleIndex {
  /** Disk-cached; null when nothing usable is available. Young days refresh every refreshMs. */
  day(sensor: GranuleSensor, date: string): Promise<Granule[] | null>;
  /** Rides /tiles/refresh of any gibs product: drops that date for ALL sensors. Never throws. */
  invalidate(date: string): void;
  stats(): { days: number; lastError: string | null };
}

export interface GranuleIndexOpts {
  dir: string;
  /** Young-day refetch interval. Default 600_000. */
  refreshMs?: number;
  fetchImpl?: typeof fetch;
  traffic?: TrafficCounter;
  journal?: { write(source: string, raw: string): void };
  now?: () => number;
  log?: (msg: string) => void;
}

// Collection identity per-granule-gibs-feasibility.md §A0: the GIBS layer
// names are NOT CMR collections — these are the source science products.
// version (not version_id): CMR answers "Parameter [version_id] was not
// recognized."
const COLLECTIONS: Record<GranuleSensor, { shortName: string; version: string }> = {
  gibs: { shortName: "MOD09", version: "6.1NRT" },
  "gibs-aqua": { shortName: "MYD09", version: "6.1NRT" },
  "gibs-noaa20": { shortName: "VJ109_NRT", version: "2" },
};

/** The gibs tile sources whose cache a /tiles/refresh drops in lockstep
 * (index.ts seam): exactly the sensor keys. Exposed so the seam and this map
 * cannot drift. */
export const GIBS_SENSORS: ReadonlySet<string> = new Set(Object.keys(COLLECTIONS));

const DEFAULT_REFRESH_MS = 600_000;
// A UTC day counts as finished 36 h after its end (NRT granules keep landing
// for hours; the measured LANCE latency is ~1–3.5 h). Then the day is
// immutable: one read, never refetched.
const DAY_MATURE_MS = 36 * 3_600_000;
const PAGE_SIZE = 2000; // CMR cap — a busy day (~160) fits one page
const FETCH_TIMEOUT_MS = 30_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface Entry {
  at: number;
  granules: Granule[];
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function realDate(s: string): boolean {
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

type Rec = Record<string, unknown>;

const asRec = (v: unknown): Rec | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : null;

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

// One granule, or null = skip THIS granule (missing/garbage id, times, or
// geometry). Geometry: first GPolygon (flat [lon,lat,…], closed), else the
// first BoundingRectangle → closed ring (CMR's real UMM names: West/East are
// *BoundingCoordinate longitudes, South/North latitudes — no swap); the
// recorded 2026-12-20 pages carry only GPolygons, the rectangle form is
// schema-pinned.
function granuleFrom(item: unknown): Granule | null {
  const umm = asRec(asRec(item)?.umm);
  const id = umm?.GranuleUR;
  if (!umm || typeof id !== "string" || id.length === 0) return null;
  const rd = asRec(asRec(umm.TemporalExtent)?.RangeDateTime);
  const startMs = typeof rd?.BeginningDateTime === "string" ? Date.parse(rd.BeginningDateTime) : NaN;
  const stopMs = typeof rd?.EndingDateTime === "string" ? Date.parse(rd.EndingDateTime) : NaN;
  if (!Number.isFinite(startMs) || !Number.isFinite(stopMs) || stopMs < startMs) return null;
  const polygon = polygonFrom(umm.SpatialExtent);
  if (!polygon) return null;
  return { id, startMs, stopMs, polygon };
}

function polygonFrom(spatial: unknown): number[] | null {
  const geo = asRec(asRec(asRec(spatial)?.HorizontalSpatialDomain)?.Geometry);
  const first = Array.isArray(geo?.GPolygons) ? asRec(geo.GPolygons[0]) : null;
  const pts = asRec(asRec(first)?.Boundary)?.Points;
  if (Array.isArray(pts) && pts.length >= 3) {
    const flat: number[] = [];
    for (const p of pts) {
      const r = asRec(p);
      const lon = num(r?.Longitude);
      const lat = num(r?.Latitude);
      if (lon === null || lat === null) return null;
      flat.push(lon, lat);
    }
    if (flat[0] !== flat[flat.length - 2] || flat[1] !== flat[flat.length - 1]) {
      flat.push(flat[0], flat[1]); // closed ring
    }
    return flat;
  }
  const br = Array.isArray(geo?.BoundingRectangles) ? asRec(geo.BoundingRectangles[0]) : null;
  if (!br) return null;
  const w = num(br.WestBoundingCoordinate);
  const s = num(br.SouthBoundingCoordinate);
  const e = num(br.EastBoundingCoordinate);
  const n = num(br.NorthBoundingCoordinate);
  if (s === null || n === null || w === null || e === null) return null;
  return [w, s, e, s, e, n, w, n, w, s]; // SW,SE,NE,NW,SW as [lon,lat,…]
}

// Throws only when the WHOLE payload is unusable (bad JSON, no items array) —
// per-item garbage is skipped by granuleFrom. `truncated` = CMR reported more
// hits than we received (should not happen at page_size 2000; the trimmed
// fixtures carry a real example).
function parseCmr(text: string): { granules: Granule[]; truncated: boolean } {
  const root = asRec(JSON.parse(text));
  if (!root) throw new Error("CMR response is not an object");
  const items = root.items;
  if (!Array.isArray(items)) throw new Error("CMR response has no items array");
  const granules: Granule[] = [];
  for (const item of items) {
    const g = granuleFrom(item);
    if (g) granules.push(g);
  }
  const hits = num(root.hits);
  return { granules, truncated: hits !== null && hits > items.length };
}

export function createGranuleIndex(opts: GranuleIndexOpts): GranuleIndex {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const refreshMs = opts.refreshMs ?? DEFAULT_REFRESH_MS;
  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? (() => {});

  const mem = new Map<string, Entry>();
  const inflight = new Map<string, Promise<Granule[] | null>>();
  // Generation per key: an invalidate landing mid-fetch makes that fetch's
  // write-back stale — it may answer the waiting caller but never re-parks
  // the day the user just invalidated.
  const gen = new Map<string, number>();
  let lastError: string | null = null;

  const fileName = (sensor: GranuleSensor, date: string): string =>
    join(opts.dir, sensor, `${date}.json`);

  const isSensor = (s: GranuleSensor): boolean =>
    Object.prototype.hasOwnProperty.call(COLLECTIONS, s);

  // A mature day is immutable, so any cache entry answers forever; a young
  // day revalidates once its entry is older than refreshMs.
  const fresh = (entry: Entry, date: string): boolean => {
    const dayEnd = Date.parse(`${date}T00:00:00Z`) + 86_400_000;
    if (now() - dayEnd >= DAY_MATURE_MS) return true;
    return now() - entry.at < refreshMs;
  };

  async function readDisk(sensor: GranuleSensor, date: string): Promise<Entry | null> {
    try {
      const raw = JSON.parse(await readFile(fileName(sensor, date), "utf8")) as Rec;
      if (typeof raw.at !== "number" || !Number.isFinite(raw.at) || !Array.isArray(raw.granules)) return null;
      return { at: raw.at, granules: raw.granules as Granule[] };
    } catch {
      return null; // miss or corrupt file — a miss is the posture for both
    }
  }

  function cmrUrl(sensor: GranuleSensor, date: string): string {
    const c = COLLECTIONS[sensor];
    const dayAfter = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    return (
      "https://cmr.earthdata.nasa.gov/search/granules.umm_json" +
      `?short_name=${c.shortName}&version=${encodeURIComponent(c.version)}` +
      `&temporal=${date}T00:00:00Z,${dayAfter}T00:00:00Z` +
      `&page_size=${PAGE_SIZE}&sort_key%5B%5D=-start_date`
    );
  }

  async function fetchDay(sensor: GranuleSensor, date: string, stale: Entry | null): Promise<Granule[] | null> {
    const key = `${sensor}/${date}`;
    const myGen = gen.get(key) ?? 0;
    try {
      const res = await fetchImpl(cmrUrl(sensor, date), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`CMR HTTP ${res.status}`);
      const text = await res.text();
      opts.traffic?.count("in", Buffer.byteLength(text));
      opts.journal?.write("cmr", text);
      const { granules, truncated } = parseCmr(text);
      if (truncated) log(`granules: ${sensor} ${date}: CMR hits exceed page — kept first page`);
      if ((gen.get(key) ?? 0) === myGen) {
        const entry: Entry = { at: now(), granules };
        mem.set(key, entry);
        // Unique-tmp + rename (the keys.ts atomic-write idiom); a failed
        // cache write never fails the day — the data already answers the
        // caller.
        const file = fileName(sensor, date);
        try {
          await mkdir(dirname(file), { recursive: true });
          const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
          await writeFile(tmp, JSON.stringify(entry));
          await rename(tmp, file);
        } catch (e) {
          log(`granules: cache write failed: ${errText(e)}`);
        }
      }
      lastError = null;
      return granules;
    } catch (e) {
      lastError = errText(e);
      log(`granules: ${sensor} ${date}: ${lastError}${stale ? " — serving stale" : ""}`);
      return stale ? stale.granules : null;
    }
  }

  return {
    async day(sensor, date) {
      if (!isSensor(sensor) || !DATE_RE.test(date) || !realDate(date)) return null;
      const key = `${sensor}/${date}`;
      let entry = mem.get(key) ?? (await readDisk(sensor, date)) ?? null;
      if (entry) mem.set(key, entry);
      if (entry && fresh(entry, date)) return entry.granules;
      let run = inflight.get(key);
      if (!run) {
        run = fetchDay(sensor, date, entry).finally(() => inflight.delete(key));
        inflight.set(key, run);
      }
      return run;
    },
    invalidate(date) {
      if (!DATE_RE.test(date) || !realDate(date)) return;
      for (const sensor of Object.keys(COLLECTIONS) as GranuleSensor[]) {
        const key = `${sensor}/${date}`;
        gen.set(key, (gen.get(key) ?? 0) + 1);
        mem.delete(key);
        try {
          rmSync(fileName(sensor, date), { force: true }); // force: ENOENT is success
        } catch {
          /* an unreadable cache file is already as gone as it needs to be */
        }
      }
    },
    stats() {
      return { days: mem.size, lastError };
    },
  };
}
