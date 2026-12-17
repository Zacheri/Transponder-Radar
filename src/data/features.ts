import { KIND_FALLBACK_ICON, afIconName, airframeKeyFromIcon, colorKey, type AirKind, type Craft, type CraftKind } from "../../shared/craft.js";
import { effectivePosition } from "../map/motion.js";

export interface FeatureBuildOpts {
  iconRegistered?: ReadonlySet<string>;
  colorFor?: (kind: CraftKind) => string;
  /** Live frames only: coordinates dead-reckoned to one shared nowMs (R2: position only). */
  motion?: { nowMs: number };
  /**
   * Visible-area culling for the globe worker (it indexes every point).
   * Craft outside the padded box are skipped; padding must cover the worst
   * motion drift (~0.4°). Spans ≥ 350° skip longitude culling, and a
   * south-clamped full-height box skips latitude — whole-globe views bake
   * everything, exactly as before.
   */
  viewport?: { west: number; south: number; east: number; north: number };
}

export interface PointGeometry {
  type: "Point";
  coordinates: [number, number];
}

export interface CraftFeature {
  type: "Feature";
  id: string;
  geometry: PointGeometry;
  properties: {
    id: string;
    domain: "air" | "sea";
    kind: string;
    icon: string;
    stale: boolean;
    label: string;
    sublabel: string;
    speed: number | null;
    altitude: number | null;
    heading: number | null;
    /** ft/min — attitude source for the 3D layer (orientation wave). */
    verticalRate: number | null;
  };
}

export interface FeatureCollection {
  type: "FeatureCollection";
  features: CraftFeature[];
}

/** The air raster base name a craft maps to: `af:` + the airframe key from
 *  any icon spelling the wire carries (af:, legacy pw:/rk:/pd:, bare
 *  family) or the kind's family fallback. Loader-ensure and iconFor share
 *  this so both sides of the registered check agree on the name. */
export function airframeIconBase(c: Craft): string {
  return afIconName(airframeKeyFromIcon(c.icon ?? KIND_FALLBACK_ICON[c.kind as AirKind]));
}

/**
 * MapLibre image name for a craft. Air craft render the procedural airframe
 * raster: every icon spelling on the wire (`af:` namespaced, legacy
 * pw:/rk:/pd: pack names from pre-wave history snapshots, bare family
 * names, or absent) normalizes to an `af:` key. A key the rasterizer has
 * not registered falls back to the kind's family raster — never a blank
 * craft (Review Focus #1). `iconRegistered` undefined (opt omitted) keeps
 * the pass-through for back-compat. Sea craft never carry air icons; their
 * kind name passes through unchanged.
 *
 * Colors are baked into the rasterized registration, so the emitted name is
 * color-keyed (`base@hex`) via `colorFor` when given — the loader registers
 * one image per (base, color) pair. The registered check is on the keyed
 * name, so a not-yet-registered raster at the CURRENT color falls back to
 * the (always registered) keyed family silhouette.
 */
function iconFor(c: Craft, registered: ReadonlySet<string> | undefined, colorFor: ((kind: CraftKind) => string) | undefined): string {
  const color = colorFor ? colorFor(c.kind) : undefined;
  const key = (n: string): string => (color !== undefined ? colorKey(n, color) : n);
  if (c.domain !== "air") return key(c.icon ?? c.kind);
  const base = airframeIconBase(c);
  if (registered !== undefined && !registered.has(key(base))) {
    return key(afIconName(KIND_FALLBACK_ICON[c.kind as AirKind]));
  }
  return key(base);
}

function toFeature(c: Craft, registered: ReadonlySet<string> | undefined, colorFor: ((kind: CraftKind) => string) | undefined, motion: { nowMs: number } | undefined): CraftFeature {
  const label = c.domain === "air" ? c.callsign ?? c.id : c.shipName ?? c.id;
  const parts: string[] = [];
  if (c.speed != null) parts.push(`${Math.round(c.speed)}kn`);
  if (c.domain === "air" && c.altitude != null) parts.push(`${Math.round(c.altitude)}ft`);
  if (c.heading != null) parts.push(`${Math.round(c.heading)}°`);
  const pos = motion !== undefined ? effectivePosition(c, motion.nowMs) : undefined;
  return {
    type: "Feature",
    id: c.id,
    geometry: { type: "Point", coordinates: pos ? [pos.lon, pos.lat] : [c.lon, c.lat] },
    properties: {
      id: c.id,
      domain: c.domain,
      kind: c.kind,
      icon: iconFor(c, registered, colorFor),
      stale: c.stale,
      label,
      sublabel: parts.join(" "),
      speed: c.speed,
      altitude: c.altitude ?? null,
      heading: c.heading,
      verticalRate: c.verticalRate ?? null,
    },
  };
}

export function buildFeatureCollection(crafts: Craft[], opts?: FeatureBuildOpts): FeatureCollection {
  const vp = opts?.viewport;
  // Full-span tests use the wrapped span; a west > east box is the
  // antimeridian wrap, not a whole-world view.
  const spanLon = vp === undefined ? 0 : ((vp.east - vp.west) % 360 + 360) % 360;
  const fullLon = vp !== undefined && (vp.east - vp.west >= 350 || spanLon >= 350);
  const fullLat = vp !== undefined && vp.south <= -89 && vp.north >= 89;
  const keep =
    vp === undefined || (fullLon && fullLat)
      ? crafts
      : crafts.filter((c) => inViewport(c.lat, c.lon, vp, fullLon, fullLat));
  return { type: "FeatureCollection", features: keep.map((c) => toFeature(c, opts?.iconRegistered, opts?.colorFor, opts?.motion)) };
}

// Hot path: no allocation, hoisted by the caller's booleans.
function inViewport(
  lat: number,
  lon: number,
  vp: { west: number; south: number; east: number; north: number },
  fullLon: boolean,
  fullLat: boolean,
): boolean {
  if (!fullLat && (lat < vp.south || lat > vp.north)) return false;
  if (fullLon) return true;
  // Wraps the antimeridian when west > east (the box straddles ±180).
  return vp.west <= vp.east ? lon >= vp.west && lon <= vp.east : lon >= vp.west || lon <= vp.east;
}

const wrapLon = (x: number): number => ((x + 180) % 360 + 360) % 360 - 180;

/**
 * Quantized, padded culling box from raw view bounds (wave 23). Quantizing
 * outward to a quarter of the span makes the box change only when the view
 * meaningfully moves (hysteresis), so panning inside a cell never re-bakes;
 * the padding is the pop-in cover (must exceed motion drift, ~0.4°).
 * Returns null when the view is whole-globe (bake everything), and a stable
 * `key` so callers can cheaply detect "same box as last bake".
 */
export function cullingBox(
  west: number,
  south: number,
  east: number,
  north: number,
): { box: { west: number; south: number; east: number; north: number }; key: string } | null {
  if (![west, south, east, north].every(Number.isFinite)) return null;
  const raw = east - west;
  let wrapped = raw % 360;
  if (wrapped < 0) wrapped += 360;
  // A padded local box covers ≥ 360° of longitude once the span reaches
  // 240° (pad = 25%), and raw ≥ 350 is the whole-world case whose wrapped
  // span degenerates to ~0 (the globe-overview bounds trap: [-180,180]).
  const lonFull = raw >= 350 || wrapped >= 240;
  const latFull = north - south >= 170;
  if (lonFull && latFull) return null;
  const padLat = latFull ? 0 : Math.max((north - south) * 0.25, 5);
  const s = latFull ? -90 : Math.max(-90, Math.floor((south - padLat) / padLat) * padLat);
  const n = latFull ? 90 : Math.min(90, Math.ceil((north + padLat) / padLat) * padLat);
  // Full longitude stays EXACTLY ±180 (the canonical form bake reads).
  if (lonFull) return { box: { west: -180, south: s, east: 180, north: n }, key: `F,${s.toFixed(4)},${n.toFixed(4)}` };
  const padLon = Math.max(wrapped * 0.25, 5);
  const w = wrapLon(Math.floor((west - padLon) / padLon) * padLon);
  const e = wrapLon(Math.ceil((east + padLon) / padLon) * padLon);
  return {
    box: { west: w, south: s, east: e, north: n },
    key: `${w.toFixed(4)},${s.toFixed(4)},${e.toFixed(4)},${n.toFixed(4)}`,
  };
}
