// Wave 27-B — patchwork policy engine (pure).
//
// Decides, per 16×16 block of a tile, WHICH sensor-day's composite paints —
// from the granule metadata the CMR index (gibs-granules.ts) provides. The
// stitch compositor (task 7) feeds this, paints the winning granule polygon
// clipped to the tile, and stores the plan as the patchmap sidecar. No
// network, no fs, no deps beyond Task 4's types.
//
// Policy rulings (pinned by test/patch-stitch.test.ts):
//
// - Window: a granule is a window candidate iff
//   `now − DAY_MS <= startMs <= now`. Both ends inclusive; the ceiling is the
//   clock-skew ruling — an acquisition time in the future is not trustworthy,
//   so a skewed candidate never wins (in prevDay or anywhere).
// - Whole-composite proxy: a usable sensor-day whose `granules` is null (the
//   index is down) is ONE candidate covering everything at `startMs` = the
//   date's 23:59 UTC. That timestamp is a nominal planning value, not an
//   acquisition claim, so the skew ceiling does NOT apply to it — a today
//   proxy must still win while today is young (graceful index failure; today's
//   dayStart ≤ now always). A day that starts after `now` never proxies, and
//   the window floor still applies. Empty `granules` ([]) is not a proxy — it
//   is "known to have nothing usable", so it never covers.
// - Phases are the comparator, evaluated in order, first phase with a
//   covering candidate wins: patch-best = window-HR → window-LR → prevDay-HR
//   → prevDay-LR (tier beats time; the 24h cut only inside the window set);
//   patch-latest = window(any tier) → prevDay(any tier) (newest wins, no
//   tier preference). Ties break by array order — the caller passes
//   publication priority (gibs-aqua, gibs, gibs-noaa20) and the earliest
//   listed candidate wins equal startMs.
// - Stale: day-level candidates from the `stale` set (usable only), best by
//   (tier desc, latest day, array order) — the same rule for both views. It
//   NEVER enters cells: when the window/prevDay passes leave any cell empty,
//   `fallback` carries that whole-tile stale pick and `stale` is true; the
//   compositor paints `fallback` under/into the empty cells (whole-tile
//   case: cells all null). An empty or absent stale set leaves honest nulls —
//   the caller degrades to the whole-tile router.
// - Dateline ruling: per plan, no tile ≤ z9 contains a dateline crossing
//   (the router rejects x ≥ 2^z; tileLonLat leaves x unwrapped so a wrapped
//   tile simply carries lon beyond 180). A granule swath stored on both
//   sides of ±180 (raw lon span > 180 — real swaths are ≤ ~20°, so > 180°
//   can only be a straddler) is unwrapped EAST over the dateline; block
//   centers are then unwrapped into the polygon's longitude window
//   [minLon, minLon + 360). pointInPolygon itself stays purely planar.

import type { Granule, GranuleSensor } from "./gibs-granules.js";

/** High-resolution products (patch-best's first tier); LR is the remainder. */
export const HR_SENSORS: readonly GranuleSensor[] = ["gibs", "gibs-aqua"];
export const DAY_MS = 86_400_000;
/** Planning grid: SUBGRID × SUBGRID blocks, row-major (row 0 = north). */
export const SUBGRID = 16;

export interface SensorDay {
  source: GranuleSensor;
  date: string; // UTC day, YYYY-MM-DD
  /** Caller-supplied: HR_SENSORS is advisory and a lying tier flips patch-
   * best's phases — task 7 derives this from HR_SENSORS.includes(source). */
  tier: "hr" | "lr";
  /** Composite published (confirmed or probe-real). */
  usable: boolean;
  /** null = index unavailable → whole-composite candidate; [] = nothing usable. */
  granules: Granule[] | null;
}

export interface Paint {
  source: GranuleSensor;
  date: string;
  /** Absent on whole-composite/stale picks (no single granule). */
  granuleId?: string;
  startMs: number;
}

export interface TilePlan {
  SUBGRID: 16;
  /** per pixel-block winner; blocks = SUBGRID × SUBGRID row-major over the tile */
  cells: (Paint | null)[];
  /** whole-tile stale pick (cells all null); paints the empty cells */
  fallback: Paint | null;
  /** any region came from beyond the window/day set → paint `fallback` there */
  stale: boolean;
}

export interface PlanTileArgs {
  view: "patch-latest" | "patch-best";
  now: number;
  tile: { z: number; x: number; y: number };
  /** Newest window candidates. Window membership, not calendar date, decides
   * the array: a yesterday-23:00 strip inside the rolling 24 h belongs here,
   * and misfiling it into `prevDay` silently violates HR-24h→LR-24h for that
   * strip. Ties break by array order — pass publication priority (gibs-aqua,
   * gibs, gibs-noaa20); first-listed wins equal startMs. */
  todays: SensorDay[];
  /** The previous calendar UTC day, same shape; no 24 h cut inside it. Same
   * tie rule as `todays`: first-listed publication priority wins. */
  prevDay: SensorDay[];
  /** newest-confirmed fallback set (may be empty) */
  stale?: SensorDay[];
}

const mod360 = (v: number): number => ((v % 360) + 360) % 360;

/** Mercator tile geometry, standard slippy XYZ. x/y are NOT wrapped — a
 * wrapped tile (x ≥ 2^z) carries lon beyond 180 (see the dateline ruling). */
export function tileLonLat(z: number, x: number, y: number): {
  west: number;
  east: number;
  north: number;
  south: number;
} {
  const n = 2 ** z;
  const lat = (t: number): number => (Math.atan(Math.sinh(Math.PI * (1 - 2 * t))) * 180) / Math.PI;
  return {
    west: (x / n) * 360 - 180,
    east: ((x + 1) / n) * 360 - 180,
    north: lat(y / n),
    south: lat((y + 1) / n),
  };
}

/** Ray-cast point-in-polygon on flat [lon,lat,…] (closed or open ring),
 * inclusive on edges and vertices (epsilon boundary test first). Purely
 * planar: dateline normalization belongs to the coverage path, not here. */
export function pointInPolygon(lon: number, lat: number, flat: number[]): boolean {
  const n = flat.length;
  if (n < 6 || n % 2 !== 0) return false;
  const EPS = 1e-9;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = flat[i], yi = flat[i + 1], xj = flat[j], yj = flat[j + 1];
    const cross = (xj - xi) * (lat - yi) - (yj - yi) * (lon - xi);
    if (
      Math.abs(cross) <= EPS &&
      lon >= Math.min(xi, xj) - EPS &&
      lon <= Math.max(xi, xj) + EPS &&
      lat >= Math.min(yi, yj) - EPS &&
      lat <= Math.max(yi, yj) + EPS
    ) {
      return true; // on an edge or vertex
    }
  }
  let inside = false;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const yi = flat[i + 1], yj = flat[j + 1];
    if (yi > lat !== yj > lat) {
      const xAt = ((flat[j] - flat[i]) * (lat - yi)) / (yj - yi) + flat[i];
      if (lon < xAt) inside = !inside;
    }
  }
  return inside;
}

// Polygon in a dateline-safe longitude window: unwrap a straddler (raw lon
// span > 180 ⇒ stored across ±180) east over the line, per the ruling above.
// null = unusable geometry (same posture as the granule index: skip it).
function unwrapLonSpan(flat: number[]): { ring: number[]; minLon: number } | null {
  if (flat.length < 6 || flat.length % 2 !== 0) return null;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < flat.length; i += 2) {
    const v = flat[i];
    if (!Number.isFinite(v) || !Number.isFinite(flat[i + 1])) return null;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (max - min <= 180) return { ring: flat, minLon: min };
  const ring = flat.slice();
  for (let i = 0; i < ring.length; i += 2) if (ring[i] < 0) ring[i] += 360;
  let min2 = Infinity;
  let max2 = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    if (ring[i] < min2) min2 = ring[i];
    if (ring[i] > max2) max2 = ring[i];
  }
  if (max2 - min2 > 180) return { ring: flat, minLon: min }; // pathological — best effort
  return { ring, minLon: min2 };
}

// (lon, lat) → coverage test: centers unwrap into the polygon's window.
function coverage(flat: number[]): ((lon: number, lat: number) => boolean) | null {
  const poly = unwrapLonSpan(flat);
  if (!poly) return null;
  return (lon, lat) => pointInPolygon(poly.minLon + mod360(lon - poly.minLon), lat, poly.ring);
}

interface Candidate {
  paint: Paint;
  startMs: number;
  hr: boolean;
  covers: (lon: number, lat: number) => boolean;
}

// Candidate list in array order (tie order). `windowed` applies the rolling
// 24 h floor; the skew ceiling applies to real granules in every phase.
function candidates(days: SensorDay[], now: number, windowed: boolean): Candidate[] {
  const out: Candidate[] = [];
  for (const d of days) {
    if (!d.usable) continue;
    const dayStart = Date.parse(`${d.date}T00:00:00Z`);
    if (!Number.isFinite(dayStart)) continue;
    if (d.granules === null) {
      if (dayStart > now) continue; // future-dated day: no proxy, any pass
      const startMs = dayStart + DAY_MS - 60_000; // the date's 23:59 UTC
      if (windowed && startMs < now - DAY_MS) continue;
      out.push({
        paint: { source: d.source, date: d.date, startMs },
        startMs,
        hr: d.tier === "hr",
        covers: () => true,
      });
      continue;
    }
    for (const gr of d.granules) {
      if (!(gr.startMs <= now)) continue; // skew ceiling (NaN-safe: garbage never wins)
      if (windowed && gr.startMs < now - DAY_MS) continue;
      const covers = coverage(gr.polygon);
      if (!covers) continue;
      out.push({
        paint: { source: d.source, date: d.date, granuleId: gr.id, startMs: gr.startMs },
        startMs: gr.startMs,
        hr: d.tier === "hr",
        covers,
      });
    }
  }
  return out;
}

// Best day-level pick from the stale set: (tier desc, latest day, array
// order). Granule detail is irrelevant — a stale pick paints the whole
// (proven) composite for its day.
export function stalePick(days: SensorDay[]): Paint | null {
  let best: Paint | null = null;
  let bestDay = -Infinity;
  let bestHr = false;
  for (const d of days) {
    if (!d.usable) continue;
    const dayStart = Date.parse(`${d.date}T00:00:00Z`);
    if (!Number.isFinite(dayStart)) continue;
    const hr = d.tier === "hr";
    if (best && !((hr && !bestHr) || (hr === bestHr && dayStart > bestDay))) continue;
    best = { source: d.source, date: d.date, startMs: dayStart + DAY_MS - 60_000 };
    bestDay = dayStart;
    bestHr = hr;
  }
  return best;
}

export function planTile(a: PlanTileArgs): TilePlan {
  const { z, x, y } = a.tile;
  const n = 2 ** z;
  const latOf = (t: number): number => (Math.atan(Math.sinh(Math.PI * (1 - 2 * t))) * 180) / Math.PI;
  const lons: number[] = [];
  const lats: number[] = [];
  for (let c = 0; c < SUBGRID; c++) lons.push(((x + (c + 0.5) / SUBGRID) / n) * 360 - 180);
  for (let r = 0; r < SUBGRID; r++) lats.push(latOf((y + (r + 0.5) / SUBGRID) / n));

  const win = candidates(a.todays, a.now, true);
  const prior = candidates(a.prevDay, a.now, false);
  const phases: Candidate[][] =
    a.view === "patch-best"
      ? [win.filter((c) => c.hr), win.filter((c) => !c.hr), prior.filter((c) => c.hr), prior.filter((c) => !c.hr)]
      : [win, prior];

  const cells: (Paint | null)[] = [];
  let holes = 0;
  for (let r = 0; r < SUBGRID; r++) {
    for (let c = 0; c < SUBGRID; c++) {
      const lon = lons[c];
      const lat = lats[r];
      let winner: Candidate | null = null;
      for (const phase of phases) {
        for (const cand of phase) {
          if (winner !== null && cand.startMs <= winner.startMs) continue; // strict > → ties keep the earlier (array order)
          if (cand.covers(lon, lat)) winner = cand;
        }
        if (winner !== null) break;
      }
      cells.push(winner === null ? null : winner.paint);
      if (winner === null) holes++;
    }
  }

  const fallback = holes > 0 ? stalePick(a.stale ?? []) : null;
  return { SUBGRID, cells, fallback, stale: fallback !== null };
}

// Sutherland–Hodgman clip of a flat [x,y,…] ring (closed or open) against
// the axis-aligned rect. The clip region is convex, so the simple algorithm
// is exact for the convex swath/tile-local shapes this ships. Output is a
// flat UNCLOSED ring with no duplicate-adjacent vertices; [] for an empty
// intersection or a sub-polygon input (< 3 points).
export function clipPolygon(poly: number[], minX: number, minY: number, maxX: number, maxY: number): number[] {
  if (poly.length < 6 || poly.length % 2 !== 0) return [];
  if (!(minX <= maxX && minY <= maxY)) return [];
  let pts: number[][] = [];
  for (let i = 0; i + 1 < poly.length; i += 2) pts.push([poly[i], poly[i + 1]]);
  const m = pts.length;
  if (m > 1 && pts[0][0] === pts[m - 1][0] && pts[0][1] === pts[m - 1][1]) pts.pop();
  if (pts.length < 3) return [];

  type Half = { inside: (p: number[]) => boolean; at: (a: number[], b: number[]) => number[] };
  const vEdge = (k: number, up: boolean): Half => ({
    inside: (p) => (up ? p[0] >= k : p[0] <= k),
    at: (a, b) => {
      const t = (k - a[0]) / (b[0] - a[0]);
      return [k, a[1] + t * (b[1] - a[1])];
    },
  });
  const hEdge = (k: number, up: boolean): Half => ({
    inside: (p) => (up ? p[1] >= k : p[1] <= k),
    at: (a, b) => {
      const t = (k - a[1]) / (b[1] - a[1]);
      return [a[0] + t * (b[0] - a[0]), k];
    },
  });

  for (const half of [vEdge(minX, true), vEdge(maxX, false), hEdge(minY, true), hEdge(maxY, false)]) {
    if (pts.length === 0) break;
    const out: number[][] = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const q = pts[(i + 1) % pts.length];
      const pIn = half.inside(p);
      const qIn = half.inside(q);
      if (pIn) out.push(p);
      if (pIn !== qIn) out.push(half.at(p, q));
    }
    pts = out;
  }

  const dedup: number[][] = [];
  for (const p of pts) {
    const last = dedup[dedup.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) dedup.push(p);
  }
  while (dedup.length > 1) {
    const first = dedup[0];
    const last = dedup[dedup.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) break;
    dedup.pop();
  }
  const flat: number[] = [];
  for (const p of dedup) flat.push(p[0], p[1]);
  return flat;
}
