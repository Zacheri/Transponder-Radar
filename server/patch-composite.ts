// Wave 27-B masked stitch compositor: composes the GIBS half of a patchwork
// tile from per-sensor daily composites masked by CMR granule polygons.
// planTile (patch-stitch) decides per pixel-block which sensor-day's
// composite paints; this file paints that plan: fetch the composites the plan
// names through the tile cache's own candidate pipeline (every guardrail
// rides tile()), decode them (WASM codecs), clip each winning strip's polygon
// into tile-local space, paint blocks low→high priority (later paints can
// only upgrade, never downgrade-overwrite), refine per pixel inside strip
// polygons, encode once, and emit the provenance sidecar (plan format v:1).
//
// Byte-identity (the wave's regression-safety promise): whenever a tile
// wholly resolves to ONE candidate — single granule covering everything,
// composite-level plan, uniform plan, or the degrade paths — the candidate
// body is mirrored UNTOUCHED, no codec ever runs, and the patch key stores
// those bytes. For a uniform plan the mirrored body is the PLAN WINNER's
// (per-block newest-strip law applies even when nothing stitches, spec
// carve-out "inside ONE scan's covering sensor" = the winner); the wave-24
// ladder walk remains, as the degrade when the winner's fetch fails — so
// whenever the wave-24 route would have won the same pair (the common
// case), the served bytes are byte-identical to pre-wave-27 routeTile.
// stitchTile never throws
// and never half-composes: its outcomes are mirror / stitched / none, and
// null answers "not applicable" (mosaic-only zoom) so the caller routes.
// A named composite that cannot paint THIS tile (placeholder refusal, dead
// fetch) re-plans without that day — bounded, coordinate-local use of the
// usable law — and only then degrades to the whole-tile mirror.
//
// The dateline sharp edge: planTile covers a straddler by unwrapping its
// polygon EAST (window [minLon, minLon + 360)) and unwrapping block centers
// into that window; paint applies stripToTileLocal — the SAME unwrap plus a
// whole-360° shift into the tile's own lon window — then clipPolygon in px
// space. Coverage and paint agree by construction (pinned by the dateline
// e2e in test/patch-composite.test.ts).
//
// No JS codec reference (patch-codecs rule): codecs() === null mirrors, and
// every codec failure lands on codecFail + the whole-tile mirror — never a
// 500, never a hole. Per call the codecs object resets before each use, so
// blocks never pile up and a mid-call trap stays transient (Task 6 R1).

import type { Granule, GranuleIndex, GranuleSensor } from "./gibs-granules.js";
import type { PatchCodecs, RgbaImage } from "./patch-codecs.js";
import {
  clipPolygon,
  DAY_MS,
  HR_SENSORS,
  planTile,
  stalePick,
  tileLonLat,
  type Paint,
  type SensorDay,
  type TilePlan,
} from "./patch-stitch.js";

/** GIBS composites exist only to z9 — above that stitchTile declines. */
export const GIBS_MAX_Z = 9;
/** Candidate fetches per tile, hard cap (the wave-24 router's cap). */
export const STITCH_FETCH_CAP = 6;
/** Bounded re-plan rounds when a named composite proves unpaintable at the
 * tile (see stitchTile); every round bans ≥1 day, the ladder is ≤4 days. */
export const PLAN_REPLAN_MAX = 3;
export const DEFAULT_STITCH_QUALITY = 80;
/** Provenance sidecar hard cap: cells drop first, polys last; v:1 survives. */
export const SIDECAR_MAX_BYTES = 16_384;
/** Tile pixel edge (GIBS composites are 256 px). */
const TILE_PX = 256;

/**
 * Per-cell publication truth (2026-12-26): granule metadata certifies
 * COVERAGE, not published BYTES — a young composite's pixels inside a
 * certified granule polygon can still be flat black (TODAY's composite fills
 * through the UTC day; morning granules acquired in darkness; yesterday's
 * composite measured still mid-fill at 07:00Z). The whole-tile pixel law
 * (server/tilecache.ts DARK_*) cannot see this at sub-tile scale: a
 * half-published tile is under the knife edge by definition. The stitch
 * therefore re-measures WHAT IT IS ABOUT TO PAINT, per strip region, with
 * the SAME rule — ≥ 90 % black px (luma < 8) AND ≤ 256 distinct colors.
 * Keep in lockstep with tilecache's DARK_BLACK_FRAC/DARK_DISTINCT and the
 * client's DARK_TILE_* (src/map/basemap.ts): one law, three scales.
 * A placeholder-dark painted region does not paint; its cells fall through
 * to the base and the tile ships stale (provisional, no-store).
 */
export const CELL_DARK_BLACK_FRAC = 0.9; // mirrored from DARK_BLACK_FRAC
export const CELL_DARK_DISTINCT = 256; // mirrored from DARK_DISTINCT
/** Below this many painted px a region is too small to convict (a real dark
 * ocean sliver must not flip a whole tile stale). */
export const CELL_MIN_PX = 24;

/** Region identity shared by rasterize and stitchTile: composite key +
 * granule id ("" = composite-level paint). */
const pKey = (p: Paint): string => compKey(p.source, p.date) + "|" + (p.granuleId ?? "");

export interface TileLonLat {
  west: number;
  east: number;
  north: number;
  south: number;
}

/** Slippy tile id (the paint math needs z/y for the mercator y axis). */
export interface SlippyTile {
  z: number;
  x: number;
  y: number;
}

/**
 * Where the stitch stood for this tile:
 * - mirror: a candidate body, untouched (the uniform plan's winner, or a
 *   degrade) — stored and served exactly like the wave-24 route's win;
 *   a stale uniform plan (all cells on the fallback) mirrors that day and
 *   carries `stale`/`staleDate` like a stale stitch;
 * - stitched: freshly composed jpeg; `stale` = the fallback painted a region
 *   (feeds status().patch.staleDate);
 * - none: nothing answerable (the caller 502s like an exhausted ladder).
 * (null from stitchTile: NOT APPLICABLE — mosaic-only zoom, caller routes.)
 */
export type StitchResult =
  | {
      kind: "mirror" | "stitched";
      body: Uint8Array;
      stale?: boolean;
      /** Stitched tiles only: the patchmap sidecar JSON (plan format v:1). */
      sidecar?: string;
      /** stale stitched tiles only: the fallback's date (status().patch). */
      staleDate?: string | null;
    }
  | { kind: "none" };

/** The shared status().routes tally object (wave 24's three + wave 27's). */
export interface RouteTally {
  attempts: number;
  hits: number;
  misses: number;
  stitched: number;
  mirrored: number;
  codecFail: number;
}

/**
 * Everything the compositor needs from the outside — all injectable, all
 * owned by the tile cache. fetchCandidate MUST be the cache's own per-source
 * pipeline call (validation/placeholder refusal/traffic/store included),
 * answering the body ONLY when the result is a real storable 200 (noStore
 * placeholder pass-through = null); date undefined = undated (mosaic) source.
 * It may reject — treated as null.
 */
export interface StitchDeps {
  /** GIBS candidate ladder for the MIRROR walk: date-newest first, within a
   * day in the cache's route order (confirmed-first). The mirror walk
   * consumes it in this exact order; today/prev/stale roles derive from each
   * entry's date. `usable` carries the confirmation truth (finding 6): a
   * placeholder-refused pair still rides the walk (the wave-24 order is
   * untouched) but planTile never paints it (SensorDay's usable law). */
  gibsLadder(): { sensor: GranuleSensor; date: string; usable: boolean }[];
  /** The stale fallback set: PROVEN pairs only — probe-CONFIRMED (source,
   * date) pairs, freshest-first, bounded walk (≤7 d). Deliberately SEPARATE
   * from the mirror ladder: the mirror ladder stays the byte-identical
   * wave-24 d0..d3 shape, while the stale set needs the longer reach a
   * settled confirmed day deserves. Stale picks are day-level, so no
   * granule index is consulted here. */
  staleLadder(): { sensor: GranuleSensor; date: string }[];
  /** patch-best's mosaic probes (esri, usgs, cloudless where z allows):
   * answered first wins whole-tile, mirroring wave-24 priorities. */
  mosaicLadder(z: number): string[];
  fetchCandidate(
    source: string,
    date: string | undefined,
    tile: { z: number; x: number; y: number },
  ): Promise<Uint8Array | null>;
  granules: GranuleIndex;
  /** Null = no codecs → mirror, never throw. */
  codecs(): PatchCodecs | null;
  /** JPEG quality for stitched output (default 80). */
  quality?: number;
  stats: RouteTally;
  now(): number;
  log(msg: string): void;
}

const compKey = (source: string, date: string): string => `${source}:${date}`;

/** The UTC day `ms` falls in ("2026-12-20"). */
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// SensorDay array order IS patch-stitch's documented tie order (finding 2):
// publication priority gibs-aqua, gibs (HR tier first), gibs-noaa20 within
// one date — planTile breaks exact startMs ties by array order. Only the
// PLAN arrays are re-ordered (the mirror walk keeps the raw ladder order,
// wave-24 byte-identity); the sort is (date newest, this priority), so tie
// sets carry the documented order however the producer ordered the ladder.
const PLAN_SENSOR_ORDER: Record<GranuleSensor, number> = { "gibs-aqua": 0, gibs: 1, "gibs-noaa20": 2 };
const byPlanOrder = <T extends { source: GranuleSensor; date: string }>(days: T[]): T[] =>
  days.sort((a, b) =>
    a.date === b.date ? PLAN_SENSOR_ORDER[a.source] - PLAN_SENSOR_ORDER[b.source] : a.date < b.date ? 1 : -1,
  );

/**
 * Strip polygon → this tile's pixel space, BEFORE clipping: unwrap the
 * straddler east exactly like planTile's coverage rule (raw lon span > 180
 * ⇒ negatives +360; real swaths are ≤ ~20°, so only ±180 crossings qualify),
 * then shift whole 360° turns to the window nearest the tile's own lon span
 * (the z2 x0 tile sees the [170,185] straddler as [-190,-175]), then map
 * lon/lat → px. Longitude is linear across a tile, but the y axis is
 * MERCATOR — the plan decides coverage with true mercator latitudes
 * (planTile's latOf), so paint inverts the SAME function (latToPy), or
 * block centers and painted pixels disagree on every non-equatorial row
 * (that divergence is the sharp edge this file exists to pin). Output may
 * sit partly off-tile — clipPolygon cuts it. null = unusable geometry (the
 * stitch degrades to the whole-tile mirror — never a hole).
 */
export function stripToTileLocal(poly: number[], tile: SlippyTile): number[] | null {
  if (poly.length < 6 || poly.length % 2 !== 0) return null;
  const lonSpan = (ring: number[]): { min: number; max: number } => {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < ring.length; i += 2) {
      if (ring[i] < min) min = ring[i];
      if (ring[i] > max) max = ring[i];
    }
    return { min, max };
  };
  const ring = poly.slice();
  let { min, max } = lonSpan(ring);
  if (max - min > 180) {
    for (let i = 0; i < ring.length; i += 2) if (ring[i] < 0) ring[i] += 360;
    ({ min, max } = lonSpan(ring));
    if (max - min > 180) return null; // pathological after unwrap — degrade
  }
  for (let i = 0; i < ring.length; i += 2) {
    if (!Number.isFinite(ring[i]) || !Number.isFinite(ring[i + 1])) return null;
  }
  const geo = tileLonLat(tile.z, tile.x, tile.y);
  const spanX = geo.east - geo.west;
  if (!(spanX > 0)) return null;
  const turns = Math.round((geo.west + spanX / 2 - (min + max) / 2) / 360);
  const n = 2 ** tile.z;
  const latToPy = (lat: number): number => {
    // Inverse of tileLonLat's lat(t): t = (1 − asinh(tan φ)/π)/2; the pole
    // clamp keeps tan finite (polar-orbit rings may reach ±90).
    const c = Math.max(-89.99, Math.min(89.99, lat));
    const t = (1 - Math.asinh(Math.tan((c * Math.PI) / 180)) / Math.PI) / 2;
    return (t * n - tile.y) * TILE_PX;
  };
  const out = new Array<number>(ring.length);
  for (let i = 0; i < ring.length; i += 2) {
    out[i] = ((ring[i] + turns * 360 - geo.west) / spanX) * TILE_PX;
    out[i + 1] = latToPy(ring[i + 1]);
  }
  return out;
}

/** Convex fill by scanline (clip output is convex); src sampled at px coords.
 * mark (when given) records which px this fill painted (per-region verdict). */
function fillConvex(img: RgbaImage, poly: number[], src: RgbaImage, mark?: Uint8Array | null): void {
  const n = poly.length / 2;
  if (n < 3) return;
  let yTop = Infinity;
  let yBot = -Infinity;
  for (let i = 1; i < poly.length; i += 2) {
    if (poly[i] < yTop) yTop = poly[i];
    if (poly[i] > yBot) yBot = poly[i];
  }
  const y0 = Math.max(0, Math.ceil(yTop));
  const y1 = Math.min(img.h - 1, Math.floor(yBot));
  const xs: number[] = [];
  for (let y = y0; y <= y1; y++) {
    const yc = y + 0.5;
    xs.length = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ya = poly[2 * i + 1];
      const yb = poly[2 * j + 1];
      if (ya === yb) continue;
      if (yc >= Math.min(ya, yb) && yc < Math.max(ya, yb)) {
        const t = (yc - ya) / (yb - ya);
        xs.push(poly[2 * i] + t * (poly[2 * j] - poly[2 * i]));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const x0 = Math.max(0, Math.ceil(xs[0] - 0.5));
    const x1 = Math.min(img.w - 1, Math.floor(xs[xs.length - 1] - 0.5));
    for (let x = x0; x <= x1; x++) {
      const d = (y * img.w + x) * 4;
      const s = (y * src.w + x) * 4;
      img.rgba[d] = src.rgba[s];
      img.rgba[d + 1] = src.rgba[s + 1];
      img.rgba[d + 2] = src.rgba[s + 2];
      img.rgba[d + 3] = 255;
      if (mark) mark[y * img.w + x] = 1;
    }
  }
}

/** Whole-block copy of [x0,y0]..[x1,y1] (clamped; composites share dims). */
function copyBlock(
  img: RgbaImage,
  src: RgbaImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  mark?: Uint8Array | null,
): void {
  for (let y = Math.max(0, y0); y <= Math.min(img.h - 1, y1); y++) {
    for (let x = Math.max(0, x0); x <= Math.min(img.w - 1, x1); x++) {
      const d = (y * img.w + x) * 4;
      const s = (y * src.w + x) * 4;
      img.rgba[d] = src.rgba[s];
      img.rgba[d + 1] = src.rgba[s + 1];
      img.rgba[d + 2] = src.rgba[s + 2];
      img.rgba[d + 3] = 255;
      if (mark) mark[y * img.w + x] = 1;
    }
  }
}

/** Per-region publication verdict from a rasterize pass (see the
 * CELL_DARK_* law): px/blackFrac/colors over the pixels that region painted,
 * key = pKey, day = "source:date" (the re-plan ban unit), dark = convicted. */
export interface CellVerdict {
  key: string;
  day: string;
  px: number;
  blackFrac: number;
  colors: number;
  dark: boolean;
}

export interface RasterizeArgs {
  plan: TilePlan;
  /** Decoded composites by "<source>:<date>"; must cover every paint. */
  composites: Map<string, RgbaImage>;
  /** Granule polygons by id, in raw CMR lon/lat form. */
  granulePolys: Map<string, number[]>;
  tile: SlippyTile;
  encode(img: RgbaImage, q: number): Uint8Array | null;
  quality: number;
  /** Optional out-param: one publication verdict per painted region (see the
   * CELL_DARK_* law). The paint itself is unchanged by the verdict — the
   * CALLER decides what a conviction means (stitchTile falls the cells
   * through to the base). */
  verdicts?: CellVerdict[];
}

/**
 * Paint the plan at pixel level: blocks low→high priority (each paint fills
 * its winning blocks), then per-pixel refinement inside each strip's clipped
 * polygon, still low→high — a fresher strip never lets an older one repaint
 * its pixels, and pixels outside every claim keep the block winner's
 * composite (that IS the day's best data at full quality). null = the plan
 * has holes with no fallback (a gap must never ship), an input failed, or
 * the encode died; null sends the caller to the whole-tile mirror.
 */
export function rasterize(a: RasterizeArgs): Uint8Array | null {
  const { plan, tile } = a;
  if (plan.cells.some((c) => c === null) && plan.fallback === null) return null;
  // Region identity is (source, date, granuleId) — a composite may carry
  // MANY winning strips; composites themselves are keyed source:date.
  const regionKey = pKey;
  const compOf = (p: Paint): string => compKey(p.source, p.date);
  for (const c of plan.cells) {
    if (c !== null && !a.composites.has(compOf(c))) return null;
  }
  if (plan.fallback !== null && !a.composites.has(compOf(plan.fallback))) return null;

  const img: RgbaImage = { w: TILE_PX, h: TILE_PX, rgba: new Uint8Array(TILE_PX * TILE_PX * 4) };

  // Paint order: startMs asc, ties by first-appearance (ladder) order — the
  // plan's tie law. Later paints win, and every later paint is ≥ priority.
  const order = new Map<string, Paint>();
  for (const c of plan.cells) if (c !== null && !order.has(regionKey(c))) order.set(regionKey(c), c);
  if (plan.fallback !== null && !order.has(regionKey(plan.fallback))) order.set(regionKey(plan.fallback), plan.fallback);
  const paints = [...order.entries()].sort(([, p], [, q]) => p.startMs - q.startMs);

  // Fallback base first (holes and all) so no px ever ships transparent.
  if (plan.fallback !== null) {
    copyBlock(img, a.composites.get(compOf(plan.fallback))!, 0, 0, TILE_PX - 1, TILE_PX - 1);
  }

  const cellPx = TILE_PX / plan.SUBGRID;
  for (const [, p] of paints) {
    const src = a.composites.get(compOf(p))!;
    const mark = a.verdicts ? new Uint8Array(TILE_PX * TILE_PX) : null;
    // Pass 1: whole blocks this paint won (the fallback's blocks count as
    // its own; cells null fall through only when there is no fallback).
    for (let r = 0; r < plan.SUBGRID; r++) {
      for (let c = 0; c < plan.SUBGRID; c++) {
        const cell = plan.cells[r * plan.SUBGRID + c] ?? plan.fallback!;
        if (cell === null) continue;
        if (regionKey(cell) !== regionKey(p)) continue;
        copyBlock(
          img,
          src,
          Math.floor(c * cellPx),
          Math.floor(r * cellPx),
          Math.ceil((c + 1) * cellPx) - 1,
          Math.ceil((r + 1) * cellPx) - 1,
          mark,
        );
      }
    }
    // Pass 2: pixel-level refine inside the strip (composite-level paints
    // already cover the whole tile — their pixels ARE the day's best).
    if (p.granuleId !== undefined) {
      const raw = a.granulePolys.get(p.granuleId);
      if (raw === undefined) return null; // a claim we cannot paint → mirror
      const local = stripToTileLocal(raw, tile);
      if (local === null) return null;
      fillConvex(img, clipPolygon(local, 0, 0, TILE_PX, TILE_PX), src, mark);
    }
    // Per-cell publication truth: measure the pixels THIS region painted
    // (blocks ∪ polygon) against the DARK law — the same rule tilecache and
    // the client probe apply to whole tiles, run at cell scale.
    if (mark) {
      let black = 0;
      let px = 0;
      const colors = new Set<number>();
      for (let i = 0; i < mark.length; i++) {
        if (!mark[i]) continue;
        px++;
        const o = i * 4;
        if (0.299 * img.rgba[o] + 0.587 * img.rgba[o + 1] + 0.114 * img.rgba[o + 2] < 8) black++;
        // Cap one PAST the limit — the tilecache darkFromBytes idiom.
        if (colors.size <= CELL_DARK_DISTINCT + 1)
          colors.add((img.rgba[o] << 16) | (img.rgba[o + 1] << 8) | img.rgba[o + 2]);
      }
      const blackFrac = px > 0 ? black / px : 0;
      a.verdicts!.push({
        key: regionKey(p),
        day: compOf(p),
        px,
        blackFrac,
        colors: colors.size,
        dark: px >= CELL_MIN_PX && blackFrac >= CELL_DARK_BLACK_FRAC && colors.size <= CELL_DARK_DISTINCT,
      });
    }
  }

  if (paints.length === 0) return null;
  return a.encode(img, a.quality);
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

/** Plan-format sidecar (task 4's consumers: task 8's label, task 9's
 * browser case, W27-D's hover legend): regions = distinct paints, cellOf =
 * region index per 16×16 planning block (holes -1, or the fallback's region
 * when one painted them), polys = region polygons normalized tile-local
 * (0..1, north-west origin). */
export interface SidecarDoc {
  v: 1;
  view: "patch-latest" | "patch-best";
  tile: [number, number, number];
  stale: boolean;
  cells: { source: GranuleSensor; date: string; granuleId?: string; startMs: number }[] | null;
  polys: number[][];
  cellOf: number[] | null;
}

export interface SidecarArgs {
  view: "patch-latest" | "patch-best";
  z: number;
  x: number;
  y: number;
  plan: TilePlan;
  /** Distinct paints, first-appearance order (== region index). */
  regions: Paint[];
  /** Granule polygons by id, raw lon/lat; composite-level regions get the
   * whole tile. */
  granulePolys: Map<string, number[]>;
  tile: SlippyTile;
  /** Hard cap (default 16 kB): polys drop first, then cells/cellOf. */
  maxBytes?: number;
}

/** Region polygon normalized to tile-local 0..1; null = unpaintable strip
 * (the region keeps its cell entries but loses geometry — sidecar honesty:
 * geometry is decoration, provenance is the point). */
function normPoly(p: Paint, a: SidecarArgs): number[] | null {
  if (p.granuleId === undefined) return [0, 0, 1, 0, 1, 1, 0, 1];
  const raw = a.granulePolys.get(p.granuleId);
  if (raw === undefined) return null;
  const px = stripToTileLocal(raw, { z: a.z, x: a.x, y: a.y });
  if (px === null) return null;
  const out = new Array<number>(px.length);
  for (let i = 0; i < px.length; i += 2) {
    out[i] = round3(px[i] / TILE_PX);
    out[i + 1] = round3(px[i + 1] / TILE_PX);
  }
  return out;
}

/**
 * Build the patchmap sidecar JSON for a stitched tile. Compact (few hundred
 * bytes typical), never throws, hard-capped: over the cap the polys go,
 * then cells/cellOf — `v`, `tile` and `stale` always survive.
 */
export function buildSidecar(a: SidecarArgs): string {
  const maxBytes = a.maxBytes ?? SIDECAR_MAX_BYTES;
  const idx = new Map<string, number>();
  a.regions.forEach((p, i) => idx.set(compKey(p.source, p.date) + "|" + (p.granuleId ?? ""), i));
  const fallbackIdx =
    a.plan.fallback !== null
      ? idx.get(compKey(a.plan.fallback.source, a.plan.fallback.date) + "|" + (a.plan.fallback.granuleId ?? "")) ?? -1
      : -1;
  const cellOf = a.plan.cells.map((c) =>
    c === null ? fallbackIdx : idx.get(compKey(c.source, c.date) + "|" + (c.granuleId ?? "")) ?? -1,
  );
  const doc: SidecarDoc = {
    v: 1,
    view: a.view,
    tile: [a.z, a.x, a.y],
    stale: a.plan.stale,
    cells: a.regions.map((p) => ({
      source: p.source,
      date: p.date,
      ...(p.granuleId !== undefined ? { granuleId: p.granuleId } : {}),
      startMs: p.startMs,
    })),
    polys: a.regions.map((p) => normPoly(p, a) ?? []),
    cellOf,
  };
  const fit = (): string => {
    const s = JSON.stringify(doc);
    if (s.length <= maxBytes) return s;
    doc.polys = [];
    const t = JSON.stringify(doc);
    if (t.length <= maxBytes) return t;
    doc.cells = null;
    doc.cellOf = null;
    const u = JSON.stringify(doc);
    if (u.length <= maxBytes) return u;
    return JSON.stringify({ v: 1, view: doc.view, tile: doc.tile, stale: doc.stale });
  };
  return fit();
}

/**
 * Compose one GIBS-masked patchwork tile. Never throws; outcomes are mirror /
 * stitched / none (see StitchResult); null = not applicable (caller routes).
 * Every internal failure lands on the whole-tile mirror — the exact body the
 * wave-24 route would have served — counting through deps.stats.
 */
export async function stitchTile(
  view: "patch-latest" | "patch-best",
  z: number,
  x: number,
  y: number,
  deps: StitchDeps,
): Promise<StitchResult | null> {
  if (z > GIBS_MAX_Z) return null; // mosaic-only zoom: the router knows better
  // The deps reads run INSIDE the try below (a throwing ladder/clock must
  // land on the catch's log + degrade posture, never on the caller); these
  // starters only keep the closures below valid before assignment.
  let ladder: { sensor: GranuleSensor; date: string; usable: boolean }[] = [];
  let now = 0;
  let fetched = 0;
  const held = new Map<string, Uint8Array>();
  // A candidate that failed this tile is dead for this tile too (mirrorFrom
  // re-walks the same keys after a failed stitch — re-fetching a 502 would
  // double every degrade's WAN cost).
  const dead = new Set<string>();
  // One fetch beyond STITCH_FETCH_CAP is RESERVED for the plan's stale
  // fallback (set once the plan exists). The cap is the wave-24 cost law for
  // the BLIND walk, but the fallback is not a blind rung: it is probe-
  // CONFIRMED and the one candidate that answers when the young days are all
  // dead at this coord. With the cap shared, the d0/d1 rungs can spend every
  // slot before the walk ever reaches it — every such tile then answered 502
  // where its neighbor painted (the 2026-12-25 black-column class: confirmed
  // 12-23 never asked behind six dead young fetches). 27-B's own stale law
  // already grants settled days reach beyond the young-day walk; the cap
  // must not silently revoke it.
  let fallbackReserveUsed = false;
  let fallback: Paint | null = null;
  // Hoisted for the walk tail: the stale set and this tile's ban list, so a
  // fallback that died mid-tile can be re-picked (stalePick over the day
  // list minus the bans) instead of lost with the plan that named it.
  let staleDays: SensorDay[] = [];
  const banned = new Set<string>();
  let hitCounted = false;
  const quality = deps.quality ?? DEFAULT_STITCH_QUALITY;

  const fetchInto = async (source: string, date: string | undefined, reserve = false): Promise<Uint8Array | null> => {
    const key = date === undefined ? source : compKey(source, date);
    const prior = held.get(key);
    if (prior !== undefined) return prior;
    if (dead.has(key)) return null;
    if (fetched >= STITCH_FETCH_CAP) {
      if (!reserve || fallbackReserveUsed) return null;
      fallbackReserveUsed = true; // exactly one overshoot, for the proven day
    }
    deps.stats.attempts++;
    fetched++;
    let body: Uint8Array | null = null;
    try {
      body = await deps.fetchCandidate(source, date, { z, x, y });
    } catch (e) {
      deps.log(`patch: ${view} fetch ${key} failed — ${e instanceof Error ? e.message : String(e)}`);
      body = null;
    }
    if (body === null) {
      deps.stats.misses++;
      dead.add(key);
      return null;
    }
    held.set(key, body);
    return body;
  };
  // Wave-24 semantics: first candidate that answers wins whole-tile.
  const mirrorFrom = async (): Promise<StitchResult> => {
    for (const e of ladder) {
      const body = await fetchInto(e.sensor, e.date);
      if (body !== null) {
        if (!hitCounted) {
          deps.stats.hits++;
          hitCounted = true;
        }
        deps.stats.mirrored++;
        return { kind: "mirror", body };
      }
    }
    // The reserve rung (see fallbackReserveUsed): the plan's confirmed stale
    // day, reached even when the blind walk's cap is spent. An honest stale
    // tile beats a 502 hole; without this the cap silently revoked 27-B's
    // stale reach for exactly the tiles that need it most. A remembered
    // fallback that died mid-tile re-picks from the (banned-filtered) stale
    // set — the day list, not the last plan, is the truth.
    const tail =
      fallback !== null && !banned.has(compKey(fallback.source, fallback.date))
        ? fallback
        : stalePick(staleDays.map((d) => (banned.has(compKey(d.source, d.date)) ? { ...d, usable: false } : d)));
    if (tail !== null) {
      const body = await fetchInto(tail.source, tail.date, true);
      if (body !== null) {
        if (!hitCounted) {
          deps.stats.hits++;
          hitCounted = true;
        }
        deps.stats.mirrored++;
        return { kind: "mirror", body, stale: true, staleDate: tail.date };
      }
    }
    return { kind: "none" };
  };

  try {
    ladder = deps.gibsLadder();
    now = deps.now();
    // patch-best: mosaics first, exactly today's priorities — an answered
    // mosaic is the best detail there is and mirrors untouched.
    if (view === "patch-best") {
      for (const m of deps.mosaicLadder(z)) {
        const body = await fetchInto(m, undefined);
        if (body !== null) {
          if (!hitCounted) {
            deps.stats.hits++;
            hitCounted = true;
          }
          deps.stats.mirrored++;
          return { kind: "mirror", body };
        }
      }
    }
    if (ladder.length === 0) return { kind: "none" };

    // Granule lists (index failure per day = composite-level candidate).
    const dayLists = await Promise.all(
      ladder.map(async (e): Promise<SensorDay> => {
        let granules: Granule[] | null = null;
        try {
          granules = await deps.granules.day(e.sensor, e.date);
        } catch {
          granules = null;
        }
        return {
          source: e.sensor,
          date: e.date,
          tier: HR_SENSORS.includes(e.sensor) ? "hr" : "lr",
          // The ladder entry's confirmation truth (finding 6): a refused
          // pair stays in the mirror walk but can never win a cell.
          usable: e.usable,
          granules,
        };
      }),
    );

    // Day-role split (planTile contract): window membership, not calendar
    // date — today's array carries today AND yesterday strips still inside
    // the rolling 24 h (yesterday belongs to both arrays; the plan's window
    // cut is time-based, its prevDay pass is calendar-based).
    const today = utcDay(now);
    const prev = utcDay(now - DAY_MS);
    const todays: SensorDay[] = [];
    const prevDay: SensorDay[] = [];
    for (const d of dayLists) {
      if (d.date === today || d.date === prev) todays.push(d);
      if (d.date === prev) prevDay.push(d);
    }
    byPlanOrder(todays);
    byPlanOrder(prevDay);
    // The stale set (finding 3): its OWN confirmed-only ≤7 d walk (the
    // producer's staleLadder), deliberately SEPARATE from the mirror ladder
    // — the mirror ladder keeps the byte-identical wave-24 d0..d3 shape,
    // while stale reach follows proof, not a 3-day cap. Window days are not
    // stale by law (planTile excludes them): a confirmed yesterday is a
    // window day first. Stale picks are day-level (stalePick ignores
    // granules), so granules: null here is the day-level semantics, not
    // the "index down" case.
    const staleDays2: SensorDay[] = [];
    const staleSeen = new Set<string>();
    for (const e of deps.staleLadder()) {
      if (e.date === today || e.date === prev) continue;
      if (staleSeen.has(`${e.sensor}:${e.date}`)) continue;
      staleSeen.add(`${e.sensor}:${e.date}`);
      staleDays2.push({
        source: e.sensor,
        date: e.date,
        tier: HR_SENSORS.includes(e.sensor) ? "hr" : "lr",
        usable: true,
        granules: null,
      });
    }
    byPlanOrder(staleDays2);
    staleDays = staleDays2;

    // A composite the plan NAMES but cannot paint AT THIS TILE (placeholder
    // refusal, dead fetch) is the usable law applied at coordinate level —
    // and it is exactly the condition the granule-mask stitch exists to
    // mask. (Reproduced 2026-12-24: with a placeholder-refused young day at
    // z1/1/0 the old abort mirrored a raw 2507 B half-published composite —
    // the patch views showed the same holes as the raw gibs view.) Drop the
    // failing day and re-plan, bounded; only if a re-plan still names a dead
    // composite does the tile degrade to the wave-24 ladder walk.
    const stitchOnce = async (
      todays: SensorDay[],
      prevDay: SensorDay[],
      staleDays: SensorDay[],
    ): Promise<StitchResult | { kind: "replan"; ban: string[] }> => {
      const plan = planTile({ view, now, tile: { z, x, y }, todays, prevDay, stale: staleDays });
      // Sticky: a plan whose cells are fully covered has no fallback, but a
      // LATER re-plan round may name one — and the walk tail must still know
      // the proven day when every young rung is dead (the black-column law).
      if (plan.fallback !== null) fallback = plan.fallback;
      const isFb = (p: Paint): boolean =>
        plan.fallback !== null && p.source === plan.fallback.source && p.date === plan.fallback.date;

      // Distinct paints, first-appearance order (== sidecar region order).
      const regions: Paint[] = [];
      const regionIdx = new Map<string, number>();
      const addRegion = (p: Paint): void => {
        const key = compKey(p.source, p.date) + "|" + (p.granuleId ?? "");
        if (!regionIdx.has(key)) {
          regionIdx.set(key, regions.length);
          regions.push(p);
        }
      };
      for (const c of plan.cells) if (c !== null) addRegion(c);
      if (plan.fallback !== null) addRegion(plan.fallback);
      // Uniform plan — one winner owns every cell (incl. the all-null +
      // stale-fallback case, whose single region IS the fallback): the PLAN
      // is the truth, so mirror the WINNER's composite body untouched. The
      // spec's per-block newest-strip policy applies inside one scan's
      // covering sensor — the winner — even when nothing actually stitches;
      // the wave-24 ladder walk survives as the DEGRADE only (winner dead or
      // no winner at all).
      if (regions.length <= 1) {
        const winner = regions[0];
        if (winner !== undefined) {
          const body = await fetchInto(winner.source, winner.date, isFb(winner));
          if (body !== null) {
            if (!hitCounted) {
              deps.stats.hits++;
              hitCounted = true;
            }
            deps.stats.mirrored++;
            return plan.stale
              ? { kind: "mirror", body, stale: true, staleDate: plan.fallback?.date ?? null }
              : { kind: "mirror", body };
          }
          // A named winner that cannot paint AT THIS TILE is the same
          // coordinate-local usable-law violation as a dead multi-region
          // candidate: ban it and re-plan (R2). Straight-to-walk contradicted
          // R2's own law and starved the stale fallback — the blind walk's
          // cap rarely reaches the confirmed day behind six dead young
          // fetches (the 2026-12-25 black-column class). With no fallback the
          // re-plan leaves an empty plan and lands on mirrorFrom below: the
          // exact wave-24 degrade, unchanged (dead keys are never re-fetched,
          // so the walk answers with the same bytes).
          return { kind: "replan", ban: [compKey(winner.source, winner.date)] };
        }
        return await mirrorFrom(); // degrade: the exact wave-24 walk
      }

      const codecs = deps.codecs();
      if (codecs === null) {
        deps.stats.codecFail++;
        return await mirrorFrom(); // no JS codec reference: the degrade IS the fallback
      }

      // Fetch the composites the plan names (ladder order honors the cap).
      const wanted = new Map<string, string>(); // "<src>:<date>" → fetch source/date
      for (const p of regions) {
        const key = compKey(p.source, p.date);
        if (!wanted.has(key)) wanted.set(key, `${p.source}|${p.date}`);
      }
      const wantedAll = [...wanted.values()].map((s) => {
        const [source, date] = s.split("|");
        return { source, date };
      });
      for (const { source, date } of wantedAll) {
        if (held.has(compKey(source, date))) continue;
        const fb = plan.fallback !== null && compKey(source, date) === compKey(plan.fallback.source, plan.fallback.date);
        await fetchInto(source, date, fb);
      }
      const missing = wantedAll.filter(({ source, date }) => !held.has(compKey(source, date)));
      if (missing.length > 0) {
        return { kind: "replan", ban: missing.map((m) => compKey(m.source, m.date)) };
      }

      // Decode; any failure counts codecFail and mirrors (never half-compose).
      const composites = new Map<string, RgbaImage>();
      for (const { source, date } of wantedAll) {
        const key = compKey(source, date);
        if (composites.has(key)) continue;
        const img = codecs.decode(held.get(key)!);
        if (img === null) {
          deps.stats.codecFail++;
          return await mirrorFrom();
        }
        composites.set(key, img);
      }

      const granulePolys = new Map<string, number[]>();
      for (const d of dayLists) {
        if (d.granules === null) continue;
        for (const gr of d.granules) if (!granulePolys.has(gr.id)) granulePolys.set(gr.id, gr.polygon);
      }

      const verdicts: CellVerdict[] = [];
      let body = rasterize({
        plan,
        composites,
        granulePolys,
        tile: { z, x, y },
        encode: (img, q) => codecs.encodeRgba(img, q),
        quality,
        verdicts,
      });
      if (body === null) return await mirrorFrom();

      // Per-cell publication truth (2026-12-26): a region whose painted
      // pixels read placeholder-dark is metadata coverage over UNPUBLISHED
      // bytes — it must not ship as a black wedge. Its cells fall through to
      // the base (the plan's fallback, else the proven stale day fetched on
      // the reserve); with no base anywhere the day is banned and the plan
      // re-runs (bounded — same R2 round machinery, no extra round budget).
      // The day itself is NOT day-locked: its other strips still paint.
      let effPlan = plan;
      let effRegions = regions;
      const convictions = verdicts.filter((v) => v.dark);
      if (convictions.length > 0) {
        const vetoKeys = new Set(convictions.map((v) => v.key));
        const base = plan.fallback ?? stalePick(staleDays);
        if (base === null) {
          return { kind: "replan", ban: [...new Set(convictions.map((v) => v.day))] };
        }
        const baseKey = compKey(base.source, base.date);
        if (!held.has(baseKey)) await fetchInto(base.source, base.date, true);
        if (!composites.has(baseKey)) {
          const bb = held.get(baseKey);
          if (bb === undefined) return await mirrorFrom(); // base unreachable → degrade
          const bi = codecs.decode(bb);
          if (bi === null) {
            deps.stats.codecFail++;
            return await mirrorFrom();
          }
          composites.set(baseKey, bi);
        }
        effPlan = {
          SUBGRID: plan.SUBGRID,
          cells: plan.cells.map((c) => (c === null || !vetoKeys.has(pKey(c)) ? c : null)),
          fallback: base,
          stale: true,
        };
        // The base's own verdict is measured but not convicted: the stale
        // day was chosen by the confirmation law, and shipping it painted-
        // under is the fallback law's standing answer for exactly these px.
        body = rasterize({
          plan: effPlan,
          composites,
          granulePolys,
          tile: { z, x, y },
          encode: (img, q) => codecs.encodeRgba(img, q),
          quality,
          verdicts: [],
        });
        if (body === null) return await mirrorFrom();
        // Sidecar honesty: cells[] lists ONLY what painted — the vetoed
        // region is gone and its planning blocks map to the fallback region.
        effRegions = [];
        const effSeen = new Set<string>();
        const addEff = (p: Paint): void => {
          const key = pKey(p);
          if (!effSeen.has(key)) {
            effSeen.add(key);
            effRegions.push(p);
          }
        };
        for (const c of effPlan.cells) if (c !== null) addEff(c);
        if (effPlan.fallback !== null) addEff(effPlan.fallback);
        deps.log(
          `patch: ${view} ${z}/${x}/${y}: ${convictions.length} region(s) unpublishable (dark inside polygons) — fell through to ${base.date}`,
        );
      }

      if (!hitCounted) {
        deps.stats.hits++;
        hitCounted = true;
      }
      deps.stats.stitched++;
      const sidecar = buildSidecar({
        view,
        z,
        x,
        y,
        plan: effPlan,
        regions: effRegions,
        granulePolys,
        tile: { z, x, y },
      });
      return effPlan.stale
        ? { kind: "stitched", body, stale: true, sidecar, staleDate: effPlan.fallback?.date ?? null }
        : { kind: "stitched", body, sidecar };
    };

    for (let replan = 0; ; replan++) {
      const withBans = (list: SensorDay[]): SensorDay[] =>
        list.map((d) => (banned.has(compKey(d.source, d.date)) ? { ...d, usable: false } : d));
      const outcome = await stitchOnce(withBans(todays), withBans(prevDay), withBans(staleDays));
      if (outcome.kind !== "replan") return outcome;
      for (const key of outcome.ban) banned.add(key);
      if (replan >= PLAN_REPLAN_MAX) return await mirrorFrom();
      deps.log(`patch: ${view} ${z}/${x}/${y}: ${outcome.ban.length} composite(s) unusable at tile — re-planned`);
    }
  } catch (e) {
    deps.log(`patch: ${view} stitch ${z}/${x}/${y} failed — ${e instanceof Error ? e.message : String(e)}`);
    try {
      return await mirrorFrom();
    } catch {
      return { kind: "none" };
    }
  }
}
